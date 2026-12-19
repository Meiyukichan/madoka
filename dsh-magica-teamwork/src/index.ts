/** Package entry (SDK): pure library, no apply/inject/dsh.bundle */
export { CredentialStore, CredentialError, defaultHome } from './sdk/credentials.js'

// ── New SDK (`dsh-teamwork/1` protocol surface + castboard compatibility surface, 24 composite methods + E1) ──
export * from './sdk/index.js'

// ── Server (programmatic startup; also the bin entry) ──
export { startServer, main } from './server/main.js'
export type { StartServerOptions } from './server/main.js'
export { buildApp } from './server/app.js'
export { createContext, ENDPOINTS, SERVICE_VERSION } from './server/context.js'
export type { AppContext } from './server/context.js'
export { openDatabase } from './server/db/database.js'
export type { DatabaseHandle } from './server/db/database.js'
export { migrate, loadMigrations, currentVersion } from './server/db/migrate.js'
export { resolveConfig, HELP } from './server/config.js'
export type { Config } from './server/config.js'
export { BusinessError, errors } from './server/errors.js'
