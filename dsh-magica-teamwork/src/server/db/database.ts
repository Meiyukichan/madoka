import { DatabaseSync } from 'node:sqlite'
import { dirname } from 'node:path'
import { mkdirSync } from 'node:fs'
import { currentVersion, loadMigrations, migrate, type Migration } from './migrate.js'

export interface DatabaseHandle {
  db: DatabaseSync
  path: string
  userVersion: number
  journalMode: string
  close(): void
}

export interface OpenDatabaseOptions {
  /** SQLite file path; `':memory:'` means an in-memory database (for tests). */
  path: string
  /** Migration directory override (defaults to `migrations/` next to migrate.js). */
  migrationsDir?: string
  /** Preloaded migrations (for test injection). */
  migrations?: Migration[]
  log?: (msg: string) => void
}

/**
 * Open (creating if needed) the database and migrate the schema to the latest version.
 *
 * ## Why users never need to create the database/tables manually
 *
 * 1. `node:sqlite` is a built-in Node module — no `npm i better-sqlite3`, no system sqlite3 install;
 * 2. `new DatabaseSync(path)` **automatically creates** an empty DB when the file does not exist;
 * 3. This function guarantees the directory exists via `mkdirSync(recursive)`;
 * 4. The schema is applied automatically by `migrate()` from embedded `migrations/*.sql`,
 *    with the version stored in `PRAGMA user_version` (no extra `_migrations` table);
 *    restarting is idempotent.
 *
 * The only thing users need to do: start the service.
 */
export function openDatabase(options: OpenDatabaseOptions): DatabaseHandle {
  const log = options.log ?? (() => {})
  const path = options.path
  const inMemory = path === ':memory:'

  if (!inMemory) mkdirSync(dirname(path), { recursive: true })

  const db = new DatabaseSync(path)

  // WAL: reads and writes do not block each other (stable even with multiple connections in one process); this is a persistent property set only when a new DB is first created
  const journalMode = String((db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode?: string })?.journal_mode ?? 'unknown')
  // Foreign keys must be enabled [per connection] — SQLite defaults to off
  db.exec('PRAGMA foreign_keys = ON')
  // Wait up to 5s on a write conflict before reporting SQLITE_BUSY, instead of failing immediately
  db.exec('PRAGMA busy_timeout = 5000')
  // Under WAL, NORMAL is safe enough (a crash loses at most the last transaction, never corrupts the DB) and faster than FULL
  db.exec('PRAGMA synchronous = NORMAL')

  const before = currentVersion(db)
  if (options.migrations) {
    // Injected migrations (for tests): run directly
    for (const m of options.migrations.filter((x) => x.version > before)) {
      db.exec('BEGIN IMMEDIATE')
      try {
        db.exec(m.sql)
        db.exec(`PRAGMA user_version = ${m.version}`)
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    }
  } else {
    migrate(db, { dir: options.migrationsDir, log })
  }

  const userVersion = currentVersion(db)
  if (userVersion === 0) {
    // Still 0 after migration means the migration directory was empty — refuse to start rather than serve with an empty DB
    db.close()
    throw new Error('迁移后 user_version 仍为 0：没有可用的迁移文件，拒绝启动')
  }

  // Startup self-check: a bad DB should surface immediately, not on the first query
  const integrity = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string }
  if (integrity.integrity_check !== 'ok') {
    db.close()
    throw new Error(`数据库完整性检查失败：${integrity.integrity_check}`)
  }

  const tables = (db.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name LIKE 'dsh_teamwork_%'").get() as { c: number }).c
  if (tables !== 9) {
    db.close()
    throw new Error(`期望 9 张 dsh_teamwork_* 表，实际 ${tables} 张`)
  }

  log(`数据库就绪：${inMemory ? ':memory:' : path}（user_version=${userVersion}, journal=${journalMode}, tables=${tables}）`)

  return {
    db,
    path,
    userVersion,
    journalMode,
    close: () => db.close(),
  }
}

/** Report migration state read-only (`doctor` uses this; no writes). */
export function inspectSchema(db: DatabaseSync, migrationsDir?: string): { version: number; latest: number; pending: string[] } {
  const version = currentVersion(db)
  const migrations = loadMigrations(migrationsDir)
  const latest = migrations[migrations.length - 1]!.version
  return {
    version,
    latest,
    pending: migrations.filter((m) => m.version > version).map((m) => m.name),
  }
}
