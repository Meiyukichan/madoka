/**
 * Smoke script entry: run migration assertions first, then verify the single-file artifact can bootstrap itself.
 *
 *   pnpm smoke
 */
import '../src/server/db/smoke.js'
