/**
 * lark 的「我的助手」面板（client 半侧）：注册到 imp 的 tab 列表。
 *
 * 飞书 tab 下的全部 UI 与动作都由 lark 插件提供；数据来自 lark host 的
 * `/plugins/@meiyukichan/dsh-magica-imp-lark/api`。
 *
 * @module @meiyukichan/dsh-magica-imp-lark/client
 */
import * as React from 'react'

export const name = 'dsh-magica-imp-lark-client'
export const inject: readonly string[] = []

const STYLE_ID = 'dsh-magica-imp-lark-settings'
const REGISTER = '__IMP_REGISTER_ASSISTANT__'
const API = '/lark-api'
const VERSION = 'v0.2.0-alpha.1'

const zh = {
  title: '飞书助手',
  connected: '已连接',
  disconnected: '未连接',
  channel: 'Channel: lark',
  create: '创建助手',
  bind: '绑定助手',
  menu: ['编辑', '断开', '重连', '白名单设置', '删除'],
  online: (n: number) => `${n} 个对话`,
  apps: (n: number) => `${n} / ${n} 在线`,
  editPrompt: '应用名称',
  allowlistPrompt: '白名单 open_id（逗号分隔，留空表示不限制）',
  bindPrompt: '要绑定的 chat_id（oc_…）',
  failed: '操作失败：',
}
const en = {
  title: 'Lark assistant',
  connected: 'Connected',
  disconnected: 'Disconnected',
  channel: 'Channel: lark',
  create: 'Create assistant',
  bind: 'Bind assistant',
  menu: ['Edit', 'Disconnect', 'Reconnect', 'Allowlist', 'Delete'],
  online: (n: number) => `${n} chat(s)`,
  apps: (n: number) => `${n} / ${n} online`,
  editPrompt: 'App label',
  allowlistPrompt: 'Allowlisted open_id (comma separated, empty = no restriction)',
  bindPrompt: 'chat_id to bind (oc_…)',
  failed: 'Failed: ',
}

interface ApiState {
  readonly appId: string
  readonly label: string
  readonly connected: boolean
  readonly error?: string
  readonly allowlist: readonly string[]
  readonly sessions: number
}

const CSS = `
.imp-lark-head { display: flex; align-items: center; gap: 8px; margin-bottom: 14px; }
.imp-lark-title { margin: 0; font-size: 15px; line-height: 24px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.imp-lark-version { padding: 1px 6px; border-radius: 5px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); background: var(--dsw-alias-bg-layer-2); }
.imp-lark-card { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border: 1px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2)); border-radius: var(--dsw-radius-xl, 12px); background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1)); }
.imp-lark-body { min-width: 0; flex: 1; }
.imp-lark-row { display: flex; align-items: center; gap: 8px; }
.imp-lark-name { font-size: 14px; line-height: 22px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.imp-lark-badge { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-success); }
.imp-lark-badge.off { color: var(--dsw-alias-label-tertiary); }
.imp-lark-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.imp-lark-meta { margin-top: 2px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.imp-lark-menuWrap { position: relative; flex: none; }
.imp-lark-more { border: 0; padding: 2px 6px; border-radius: 6px; font: inherit; font-size: 14px; line-height: 18px; color: var(--dsw-alias-label-tertiary); background: transparent; cursor: pointer; }
.imp-lark-more:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }
.imp-lark-menu { position: absolute; right: 0; top: calc(100% + 4px); z-index: 10; min-width: 132px; padding: 4px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-1)); box-shadow: 0 8px 24px rgb(0 0 0 / 18%); }
.imp-lark-menuItem { display: block; width: 100%; padding: 6px 10px; border: 0; border-radius: 6px; font: inherit; font-size: 13px; line-height: 20px; text-align: left; color: var(--dsw-alias-label-primary); background: transparent; cursor: pointer; }
.imp-lark-menuItem:hover { background: var(--dsw-alias-interactive-bg-hover); }
.imp-lark-menuItem.danger { color: var(--dsw-alias-state-error); }
.imp-lark-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 14px; }
.imp-lark-btn { display: inline-flex; align-items: center; justify-content: center; min-width: 112px; padding: 6px 14px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; font: inherit; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); cursor: pointer; white-space: nowrap; }
.imp-lark-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }
.imp-lark-btn.primary { border-color: var(--dsw-alias-button-primary-fill); color: #fff; background: var(--dsw-alias-button-primary-fill); }
.imp-lark-online { margin-left: 4px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.imp-lark-notice { margin-top: 10px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; }
`

function installStyles(): void {
  const document_ = globalThis.document
  if (document_ === undefined) return
  document_.getElementById(STYLE_ID)?.remove()
  const style = document_.createElement('style')
  style.id = STYLE_ID
  style.dataset['plugin'] = '@meiyukichan/dsh-magica-imp-lark'
  style.textContent = CSS
  document_.head.appendChild(style)
}

async function call(path: string, body?: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${API}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
  return await response.json() as Record<string, unknown>
}

function LarkPanel(): React.ReactElement {
  const lang = (globalThis.document?.documentElement?.lang ?? globalThis.navigator?.language ?? 'zh').toLowerCase()
  const copy = lang.startsWith('zh') ? zh : en
  const [state, setState] = React.useState<ApiState | undefined>(undefined)
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [notice, setNotice] = React.useState<string | undefined>(undefined)

  const refresh = React.useCallback(async () => {
    try {
      const next = await call('/state') as unknown as ApiState
      setState(next)
    } catch (error) {
      setNotice(`${copy.failed}${error instanceof Error ? error.message : String(error)}`)
    }
  }, [copy])

  React.useEffect(() => { void refresh() }, [refresh])

  const run = async (label: string, path: string, body?: unknown): Promise<void> => {
    setMenuOpen(false)
    try {
      const result = await call(path, body)
      if (result['ok'] === false) {
        setNotice(`${copy.failed}${String(result['error'] ?? 'unknown')}`)
        return
      }
      setNotice(`${label} ✓`)
      await refresh()
    } catch (error) {
      setNotice(`${copy.failed}${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const edit = (): void => {
    const next = globalThis.prompt?.(copy.editPrompt, state?.label ?? '')
    if (next !== null && next !== undefined && next.trim() !== '') void run(copy.menu[0] ?? '', '/edit', { label: next.trim() })
  }
  const allowlist = (): void => {
    const next = globalThis.prompt?.(copy.allowlistPrompt, (state?.allowlist ?? []).join(','))
    if (next === null || next === undefined) return
    void run(copy.menu[3] ?? '', '/allowlist', { ids: next.split(',').map(item => item.trim()).filter(item => item !== '') })
  }
  const remove = (): void => {
    if (globalThis.confirm?.('删除飞书应用与全部会话绑定？') !== true) return
    void run(copy.menu[4] ?? '', '/delete')
  }
  const bind = (): void => {
    const chatId = globalThis.prompt?.(copy.bindPrompt, '')
    if (chatId === null || chatId === undefined || chatId.trim() === '') return
    void run(copy.bind, '/assistant', { action: 'bind', chatId: chatId.trim() })
  }

  const connected = state?.connected === true
  return React.createElement('div', null,
    React.createElement('div', { className: 'imp-lark-head' },
      React.createElement('h3', { className: 'imp-lark-title' }, copy.title),
      React.createElement('span', { className: 'imp-lark-version' }, VERSION)),
    React.createElement('div', { className: 'imp-lark-card' },
      React.createElement('div', { className: 'imp-lark-body' },
        React.createElement('div', { className: 'imp-lark-row' },
          React.createElement('span', { className: 'imp-lark-name' }, state?.label ?? copy.title),
          React.createElement('span', { className: connected ? 'imp-lark-badge' : 'imp-lark-badge off' },
            React.createElement('span', { className: 'imp-lark-dot' }),
            connected ? copy.connected : copy.disconnected)),
        React.createElement('div', { className: 'imp-lark-meta' },
          `${copy.channel} · ${copy.online(state?.sessions ?? 0)}${state?.error === undefined ? '' : ` · ${state.error}`}`)),
      React.createElement('div', { className: 'imp-lark-menuWrap' },
        React.createElement('button', {
          type: 'button',
          className: 'imp-lark-more',
          'aria-label': 'more',
          'aria-expanded': menuOpen,
          onClick: () => { setMenuOpen(!menuOpen) },
        }, '···'),
        menuOpen
          ? React.createElement('div', { className: 'imp-lark-menu' },
              React.createElement('button', { type: 'button', className: 'imp-lark-menuItem', onClick: edit }, copy.menu[0]),
              React.createElement('button', {
                type: 'button',
                className: 'imp-lark-menuItem',
                onClick: () => { void run(copy.menu[1] ?? '', '/disconnect') },
              }, copy.menu[1]),
              React.createElement('button', {
                type: 'button',
                className: 'imp-lark-menuItem',
                onClick: () => { void run(copy.menu[2] ?? '', '/reconnect') },
              }, copy.menu[2]),
              React.createElement('button', { type: 'button', className: 'imp-lark-menuItem', onClick: allowlist }, copy.menu[3]),
              React.createElement('button', { type: 'button', className: 'imp-lark-menuItem danger', onClick: remove }, copy.menu[4]))
          : null)),
    React.createElement('div', { className: 'imp-lark-actions' },
      React.createElement('button', {
        type: 'button',
        className: 'imp-lark-btn primary',
        onClick: () => { void run(copy.create, '/assistant', { action: 'create' }) },
      }, copy.create),
      React.createElement('button', { type: 'button', className: 'imp-lark-btn', onClick: bind }, copy.bind),
      React.createElement('span', { className: 'imp-lark-online' }, copy.apps(connected ? 1 : 0))),
    notice === undefined ? null : React.createElement('div', { className: 'imp-lark-notice' }, notice))
}

export function apply(): void {
  installStyles()
  const register = (globalThis as Record<string, unknown>)[REGISTER] as
    | ((id: string, meta: { title: string; subtitle?: string; avatar?: string }, component: unknown) => () => void)
    | undefined
  const meta = { title: '飞书', subtitle: zh.title, avatar: '飞' }
  if (register !== undefined) {
    register('lark', meta, LarkPanel)
    return
  }
  const scope = globalThis as Record<string, unknown>
  const pending = (scope['__IMP_ASSISTANT_PENDING__'] ??= []) as Array<unknown[]>
  pending.push(['lark', meta, LarkPanel])
}
