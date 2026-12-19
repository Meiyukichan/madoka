/**
 * There are **no** type declarations here anymore (the file name is kept only to avoid changing `tsconfig`
 * includes and historical references).
 *
 * Why:
 * - `@deepseek-ai/dsh-client-ui-primitives` is in `devDependencies` / `peerDependencies` since `0.2.0-rc.2`
 *   (the dsh shell's **module table** injects it at runtime, and it is still treated as external at build time),
 *   so `Button` / `Modal` / `MarkdownText` signatures come straight from the real package's
 *   `lib/types/*.d.ts`; a hand-written "minimal type surface" here is neither needed nor allowed.
 * - Earlier this file used `declare module '@deepseek-ai/dsh-client-ui-primitives'` to hand-write three
 *   components and a string of `Icon*` shapes; those were guessed from 0.1.6 names (`IconCheckOutline14` etc. do
 *   not exist at all) and would drift silently from the real signatures. All removed.
 *
 * Usage (unchanged):
 * ```ts
 * import { Button, MarkdownText, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
 * ```
 *
 * Icons are described in the header comment of `client/panel/icons.tsx` (upstream d.ts failed to publish
 * `icons/index.d.ts`; that is a local note in that one file, not a module declaration here).
 *
 * @module dsh-magica-spellbook/client/primitives
 */

export {}
