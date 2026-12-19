/**
 * Built-in skill: register this package's `resources/<name>/SKILL.md` as a **global skill**.
 *
 * Why use `ctx.skills.registerProvider` (rather than `ctx.skills.register`):
 * - `register` puts a skill into a **layer's runtime slot**, so the body string must be a
 *   constant at registration time;
 * - `registerProvider` is a "source": `list()` returns only catalog rows and `get()` reads from
 *   disk ⇒ edits to `SKILL.md` take effect immediately (zero cache), and adding a second built-in
 *   skill later comes naturally (a directory is a skill);
 * - the provider registers on the **plugin root ctx** (global layer), so every agent's
 *   `snapshot({scope})` sees it — equivalent to "global registration", the same level as dsh's
 *   bundled skills (rank 600).
 *
 * Counter-example reference: this repo's `sandore/packages/workflow/skill-provider.ts` uses the
 * same pattern, with the interface shape aligned to DSH's `SkillRegistry.registerProvider`
 * (`skill/src/index.ts:390-431`).
 *
 * **Never throws**: an absent `skills` service, a duplicate provider name, or one broken
 * SKILL.md only warns and degrades — a failed skill registration must not drag the whole plugin
 * into FAILED.
 * @module dsh-magica-rune/builtin-skill
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DshContext, DshSkills } from './shared/dsh.ts'

/** Provider name: `SkillCandidate.provider` must always equal it (DSH uses it for dedup counting and diagnostics). */
export const BUILTIN_SKILL_PROVIDER = 'dsh-magica-rune'

/**
 * Catalog rank: 600 = the bundled layer (**same value as DSH's exported `BUNDLED_SKILL_RANK`**,
 * `packages/skill/skill/src/index.ts:28`; a test compares it against the real value to prevent drift).
 *
 * Rank semantics are "**smaller wins**": project-dsh/project-agents 100/200 < runtime 250 < bundled 600.
 * So a skill shipped with the package does not take over a same-named skill the user wrote into
 * their project, and cannot be taken over by an ordinary plugin.
 */
export const BUILTIN_SKILL_RANK = 600

/**
 * Self-truncation limit for the catalog-facing description (480 < `tool-skill`'s
 * `catalogDescriptionMaxLength` 500).
 * The catalog is a **per-round** prompt cost, so truncating here with an ellipsis is better than
 * letting DSH truncate again (it adds no ellipsis). The description returned by `get()` is not
 * truncated.
 */
export const SKILL_CATALOG_DESCRIPTION_MAX_LENGTH = 480

/** DSH catalog discovery only recognizes `<name>.md` at the root or `<dir>/SKILL.md` at the root. */
const SKILL_FILE_NAME = 'SKILL.md'

const FRONTMATTER_FENCE = '---'

/** Skill name syntax (the same regex as `SKILL_NAME` in DSH's `skill/src/index.ts`). */
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Skill directories allowed under `resources/` (one directory per skill). */
export const RESOURCES_DIR = 'resources'

// ── Minimal structural surface aligned with the DSH skill service ─────

export interface SkillInvocationLike {
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
}

export interface SkillResourceBaseLike {
  readonly kind: 'directory'
  readonly path: string
}

export interface SkillCandidateLike {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly invocation: SkillInvocationLike
  readonly source: string
  readonly provider: string
  readonly resourceBase?: SkillResourceBaseLike
  readonly rank: number
  readonly locator: unknown
  readonly path?: string
}

export interface SkillDefinitionLike extends SkillCandidateLike {
  readonly content: string
}

export interface SkillLookupOptionsLike {
  readonly cwd?: string | undefined
  readonly signal?: AbortSignal | undefined
}

export interface SkillProviderControlLike {
  readonly signal: AbortSignal
  readonly invalidate: () => void
}

export interface SkillProviderLike {
  readonly name: string
  readonly list: (options: SkillLookupOptionsLike) => Promise<readonly SkillCandidateLike[]>
  readonly get: (
    candidate: SkillCandidateLike, options: SkillLookupOptionsLike,
  ) => Promise<SkillDefinitionLike | undefined>
}

// ── Frontmatter parsing (pure functions, unit-testable) ───────────────

export interface ParsedSkillSource {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
  /** Body after removing frontmatter (not trimmed). */
  readonly body: string
}

/**
 * Parse a `SKILL.md`.
 *
 * Contract (any violation **throws**; `list()` skips that skill):
 * - The file must start with a `---` fence and have a closing fence;
 * - `name` is required, kebab-case, and **must equal the containing directory name** (the
 *   directory is the identity, so file and directory cannot disagree);
 * - `description` is required and non-empty;
 * - `whenToUse?` counts only when it is a non-empty string;
 * - Invocation control: `modelInvocable = disable-model-invocation !== true`;
 *   `userInvocable` prefers `disable-user-invocation`, then the DSH canonical key
 *   `user-invocable` (default true).
 *
 * Only **single-line scalars** are recognized: this repo's built-in skill frontmatter is three
 * lines, and pulling in a YAML dependency for that is not worth it.
 * @param raw - Raw file text (tolerates UTF-8 BOM and CRLF).
 * @param directoryName - Name of the directory containing the file (= skill directory name).
 * @returns Parse result.
 */
export function parseSkillSource(raw: string, directoryName: string): ParsedSkillSource {
  const { yamlText, body } = splitFrontmatter(raw)

  const name = readScalar(yamlText, 'name')
  if (name === undefined) throw new Error('frontmatter field "name" must be a non-empty string')
  if (!SKILL_NAME_PATTERN.test(name)) {
    throw new Error(`frontmatter field "name" ('${name}') must be kebab-case (${String(SKILL_NAME_PATTERN)})`)
  }
  if (name !== directoryName) {
    throw new Error(`frontmatter field "name" ('${name}') must match its directory name ('${directoryName}')`)
  }
  const description = readScalar(yamlText, 'description')
  if (description === undefined) throw new Error('frontmatter field "description" must be a non-empty string')

  const whenToUse = readScalar(yamlText, 'whenToUse')
  const disableUserInvocation = readBoolean(yamlText, 'disable-user-invocation')
  const canonicalUserInvocable = readBoolean(yamlText, 'user-invocable')

  return {
    name,
    description,
    ...(whenToUse === undefined ? {} : { whenToUse }),
    modelInvocable: readBoolean(yamlText, 'disable-model-invocation') !== true,
    userInvocable: disableUserInvocation === undefined
      ? canonicalUserInvocable !== false
      : disableUserInvocation !== true,
    body,
  }
}

/** Split frontmatter and body; throws when a fence is missing. */
function splitFrontmatter(raw: string): { yamlText: string; body: string } {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  const firstLineEnd = text.indexOf('\n')
  if (firstLineEnd < 0 || text.slice(0, firstLineEnd).replace(/\r$/, '') !== FRONTMATTER_FENCE) {
    throw new Error(`missing YAML frontmatter (the file must start with a '${FRONTMATTER_FENCE}' fence)`)
  }
  let lineStart = firstLineEnd + 1
  while (lineStart <= text.length) {
    const newline = text.indexOf('\n', lineStart)
    const lineEnd = newline < 0 ? text.length : newline
    if (text.slice(lineStart, lineEnd).replace(/\r$/, '') === FRONTMATTER_FENCE) {
      return {
        yamlText: text.slice(firstLineEnd + 1, lineStart),
        body: text.slice(newline < 0 ? text.length : newline + 1),
      }
    }
    if (newline < 0) break
    lineStart = newline + 1
  }
  throw new Error(`missing closing '${FRONTMATTER_FENCE}' fence for the YAML frontmatter`)
}

/** Read a single-line scalar (unquoted; empty string counts as missing). */
function readScalar(yamlText: string, key: string): string | undefined {
  const matched = new RegExp(`^${key}\\s*:\\s*(.+)$`, 'm').exec(yamlText)?.[1]
  if (matched === undefined) return undefined
  const value = matched.trim().replace(/^['"]|['"]$/g, '').trim()
  return value === '' ? undefined : value
}

/** Read a boolean scalar (`true`/`false`; any other value counts as missing). */
function readBoolean(yamlText: string, key: string): boolean | undefined {
  const value = readScalar(yamlText, key)?.toLowerCase()
  if (value === 'true') return true
  if (value === 'false') return false
  return undefined
}

/** Self-truncate the catalog-facing description. */
function catalogDescription(description: string): string {
  if (description.length <= SKILL_CATALOG_DESCRIPTION_MAX_LENGTH) return description
  return `${description.slice(0, SKILL_CATALOG_DESCRIPTION_MAX_LENGTH - 1)}…`
}

// ── Resource location and provider ─────────────────────────────────────

/**
 * Absolute path of `resources/` (relative to the **bundle location** `lib/index.js`, also works
 * from the source tree `src/`).
 *
 * Both linked and published package layouts work: `lib/index.js` and `resources/` are siblings.
 * This is also why `package.json.files` must include `resources`.
 */
export function resourcesDirUrl(): URL {
  return new URL(`../${RESOURCES_DIR}/`, import.meta.url)
}



/**
 * Directory-discovery provider: every subdirectory of `resources/` containing a `SKILL.md` is a
 * skill. One broken directory is skipped without blocking the rest of the batch.
 *
 * **Catalog row caching** (SKILL §2.1: hot path + light I/O prefers caching): `list()` is called
 * on every skill snapshot, and running `readdirSync` + `readFileSync` each time is "hot path +
 * light I/O". Only the **candidate list** (name/description) is cached; the **body is not
 * cached** — `get()` still reads from disk every time, so what the model loads is always the
 * current file content. Directory changes trigger a rescan via `control.invalidate` (or provider
 * re-registration).
 */
export function builtinSkillProvider(
  ctx: DshContext,
  rootUrl: URL = resourcesDirUrl(),
  control?: SkillProviderControlLike,
): SkillProviderLike {
  const root = fileURLToPath(rootUrl)
  let cached: SkillCandidateLike[] | undefined
  const reset = (): void => { cached = undefined }
  control?.signal.addEventListener('abort', reset, { once: true })

  const provider: SkillProviderLike = {
    name: BUILTIN_SKILL_PROVIDER,
    list: async () => {
      if (cached !== undefined) return cached
      if (!existsSync(root)) {
        // Directory not present yet: don't cache, retry on the next call
        ctx.logger.warn(`[rune] bundled skill root missing: ${root}`)
        return []
      }
      const candidates: SkillCandidateLike[] = []
      let directoryNames: string[] = []
      try {
        directoryNames = readdirSync(root, { withFileTypes: true })
          .filter(entry => entry.isDirectory())
          .map(entry => entry.name)
      } catch (error) {
        ctx.logger.warn(`[rune] bundled skill discovery failed under ${root}: ${String(error)}`)
        return []
      }
      for (const directoryName of directoryNames) {
        const dir = join(root, directoryName)
        const skillFile = join(dir, SKILL_FILE_NAME)
        try {
          const parsed = parseSkillSource(readFileSync(skillFile, 'utf8'), directoryName)
          candidates.push({
            name: parsed.name,
            description: catalogDescription(parsed.description),
            ...(parsed.whenToUse === undefined ? {} : { whenToUse: parsed.whenToUse }),
            invocation: { modelInvocable: parsed.modelInvocable, userInvocable: parsed.userInvocable },
            source: 'bundled',
            provider: BUILTIN_SKILL_PROVIDER,
            resourceBase: { kind: 'directory', path: dir },
            rank: BUILTIN_SKILL_RANK,
            // locator = absolute path of SKILL.md (same shape as DSH's official bundled skills).
            locator: skillFile,
            path: skillFile,
          })
        } catch (error) {
          ctx.logger.warn(`[rune] bundled skill "${directoryName}" skipped: ${String(error)}`)
        }
      }
      cached = candidates
      return candidates
    },
    /** Read body: **disk on every call, zero cache** (`SKILL.md` is small; "edits take effect immediately" is worth this read). */
    get: async (candidate: SkillCandidateLike) => {
      const skillFile = typeof candidate.locator === 'string' ? candidate.locator : undefined
      if (skillFile === undefined) {
        ctx.logger.warn(`[rune] skill "${candidate.name}" has no skill file locator`)
        return undefined
      }
      try {
        const parsed = parseSkillSource(readFileSync(skillFile, 'utf8'), basename(dirname(skillFile)))
        return {
          ...candidate,
          // The body-facing description is **untruncated**.
          description: parsed.description,
          content: parsed.body.trim(),
        }
      } catch (error) {
        ctx.logger.warn(`[rune] skill "${candidate.name}" body unreadable: ${String(error)}`)
        return undefined
      }
    },
  }
  return provider
}

/**
 * Register the built-in skill (called once when the plugin loads).
 *
 * Registered on the **plugin root ctx** → global layer → visible to all agents. Never throws.
 * @param ctx - Plugin context.
 * @param options - Override the resource root (for tests).
 * @returns Disposer that unregisters the provider (no-op when unavailable).
 */
export function registerBuiltinSkill(
  ctx: DshContext, options: { rootUrl?: URL } = {},
): () => void {
  const skills = ctx.get<DshSkills & {
    registerProvider(create: (control: SkillProviderControlLike) => SkillProviderLike): () => void
  }>('skills')
  if (skills === undefined) {
    ctx.logger.warn('[rune] skills service absent; bundled skill is not registered')
    return () => {}
  }
  try {
    return skills.registerProvider(control => builtinSkillProvider(ctx, options.rootUrl, control))
  } catch (error) {
    ctx.logger.warn(`[rune] bundled skill provider registration failed: ${String(error)}`)
    return () => {}
  }
}
