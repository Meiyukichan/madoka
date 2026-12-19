/**
 * Client bundle entry. The build output is a `window.__ModuleLoader__.load({ id, factory })`
 * closure factory whose factory returns `module.exports` — so this must export `apply` and `inject`.
 * @module dsh-magica-rune/client-entry
 */

export { apply, inject } from './client/index.ts'
