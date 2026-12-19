/**
 * imp on-disk layout: the single source of truth.
 *
 * ```
 * <storages>/imp/
 * ├── imp-apps.json / imp-tracks.json / curator.json / imp.settings.json
 * ├── templates/<templateId>.json
 * ├── scaffold/                 # document templates shipped with the package, not copied into assistant dirs
 * └── partner/<appId>/          # one assistant per dir = main session cwd
 * ```
 *
 * `root` honors only `DSH_HOME` (`resolveDshHome`) and **never returns a relative path**.
 *
 * @module dsh-magica-castboard/host/imp/storage/paths
 */
import { join } from 'node:path'

import { resolveDshHome } from '@meiyukichan/dsh-magica-spellbook'

/** Global root: `<dsh home>/storages/imp`. */
export function impRoot(env: Record<string, string | undefined> = process.env): string {
  return join(resolveDshHome(env), 'storages', 'imp')
}

/** Assistant library root: `<root>/partner`. Also the curator session's cwd. */
export function partnerRoot(root: string): string {
  return join(root, 'partner')
}

/** One assistant's library directory: `<root>/partner/<appId>`. */
export function appDir(root: string, appId: string): string {
  return join(partnerRoot(root), appId)
}

/** Assistant template directory. */
export function templatesDir(root: string): string {
  return join(root, 'templates')
}

/** One template file. */
export function templateFile(root: string, templateId: string): string {
  return join(templatesDir(root), `${templateId}.json`)
}

/** Document template (scaffold) directory. */
export function scaffoldDir(root: string): string {
  return join(root, 'scaffold')
}

export function appsFile(root: string): string {
  return join(root, 'imp-apps.json')
}

export function tracksFile(root: string): string {
  return join(root, 'imp-tracks.json')
}

export function curatorFile(root: string): string {
  return join(root, 'curator.json')
}

export function settingsFile(root: string): string {
  return join(root, 'imp.settings.json')
}

/** remember directory under the assistant library root: a sibling of persona/, memory/, queue/. */
export function rememberedDir(libraryDir: string): string {
  return join(libraryDir, 'remember')
}

/** remember directory for one track (trackId never changes; issueId does not participate). */
export function rememberTrackDir(libraryDir: string, trackId: string): string {
  return join(rememberedDir(libraryDir), safeFilePart(trackId))
}

/** A track's path relative to the assistant library root (forward slashes, trailing slash; used for persona document paths). */
export function rememberTrackRelative(trackId: string): string {
  return `remember/${safeFilePart(trackId)}/`
}

/** File for the current compaction interval (not yet consumed by compaction). */
export function rememberNowFile(libraryDir: string, trackId: string): string {
  return join(rememberTrackDir(libraryDir, trackId), 'now.json')
}

/** Compaction history archive: `archive/YYYY-MM/DD.json` by the local date of compaction. */
export function rememberArchiveFile(libraryDir: string, trackId: string, at: number): string {
  const date = new Date(at)
  const month = `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, '0')}`
  const day = `${String(date.getDate()).padStart(2, '0')}.json`
  return join(rememberTrackDir(libraryDir, trackId), 'archive', month, day)
}

function safeFilePart(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, '_')
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? '_' : cleaned
}

/** An assistant's distillation queue directory. */
export function queueDir(root: string, appId: string): string {
  return join(appDir(root, appId), 'queue')
}

/** A channel's queue file: `queue/<channel>.jsonl`. */
export function queueFile(root: string, appId: string, channel: string): string {
  return join(queueDir(root, appId), `${channel}.jsonl`)
}

/** A channel's batch file (materialized from cursor → EOF). */
export function batchFile(root: string, appId: string, channel: string, at: number): string {
  return join(queueDir(root, appId), `${channel}.batch-${String(at)}.jsonl`)
}

/** castboard's relation table: `<dsh home>/storages/castboard/castboard-link.json`. */
export function castboardLinkFile(root: string): string {
  const home = join(root, '..', '..')
  return join(home, 'storages', 'castboard', 'castboard-link.json')
}
