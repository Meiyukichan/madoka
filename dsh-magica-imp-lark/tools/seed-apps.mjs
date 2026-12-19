/**
 * Seed the repo's .lark-app.json into ~/.dsh/storages/lark/lark-apps.json (secret encrypted).
 * For local development only.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { LarkAppsStore } from '../src/store/apps.ts'

const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const cred = JSON.parse(readFileSync(join(decodeURIComponent(here), '..', '.lark-app.json'), 'utf8'))
const root = process.env['DSH_LARK_ROOT'] ?? join(homedir(), '.dsh', 'storages', 'lark')
const apps = new LarkAppsStore(root)
apps.upsert({
  appId: cred.appId,
  secret: cred.appSecret,
  label: 'DSH 助手',
  domain: 'feishu',
})
console.log('seeded', cred.appId, '->', root)
