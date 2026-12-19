/**
 * lark's "My assistants" panel (client half): registered into imp's tab list.
 *
 * Contains two levels of view:
 * - List: connected assistants + a ··· menu (edit / disconnect / reconnect / allowlist / delete)
 * - Creation wizard: name + persona + skill library (multi-select skills showing name → description) + QR code generation
 *
 * All UI and actions under the Feishu tab are provided by the lark plugin; data comes from the lark host's `/lark-api`.
 *
 * @module @meiyukichan/dsh-magica-imp-lark/client
 */
import * as React from 'react'

export const name = 'dsh-magica-imp-lark-client'
export const inject: readonly string[] = []

const STYLE_ID = 'dsh-magica-imp-lark-settings'
const REGISTER = '__IMP_REGISTER_ASSISTANT__'
const API = '/lark-api'
const VERSION = 'v0.2.0-alpha.8'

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
  allowlistPrompt: '白名单 union_id（逗号分隔，留空表示不限制）',
  bindPrompt: '要绑定的 chat_id（oc_…）',
  failed: '操作失败：',
  accessLabel: '谁可以使用',
  accessOpen: '所有人可用',
  accessOpenHint: '把助手拉进内部群后，群员发的消息它都能看到；把它移出群后就不再监听。',
  accessRestricted: '仅白名单',
  accessRestrictedHint: '只响应白名单里的人；创建后到「白名单设置」填 union_id，未填之前不接收消息。',
  openWarning: '白名单为空：在填好名单之前，这个助手不接收任何消息。也可以改为对所有飞书用户开放。',
  openWarningAck: '我已了解，开放给所有飞书用户',
  openAcknowledged: '已开放：任意飞书用户都能给它发消息',
  wizardIntro: '为新助手应用命名，然后在飞书中扫码创建：',
  editIntro: '修改助手名称、人格与技能库，确定后立即生效。',
  nameLabel: '助手名称',
  namePlaceholder: '例如：我的助手',
  personaLabel: '人格设定（可选）',
  personaPlaceholder: '这个助手应该是什么样的人 — 例如「你是一位严谨的后端工程师」。留空则不注入。',
  skillsLabel: '技能库（可选）',
  skillsHint: '选择要授予该助手的技能；名称与描述会写入助手上下文。',
  skillsEmpty: '暂无可用技能',
  back: '返回',
  backToList: '回到列表',
  qrIntro: '请用飞书扫描下方二维码完成创建：',
  qrGenerating: '正在生成二维码…',
  qrOpen: '在飞书中打开二维码链接',
  qrWaiting: '等待扫码确认…',
  qr: '生成二维码',
  confirm: '确定',
  saved: '已保存',
  created: '助手已创建',
  noApp: '还没有创建助手应用，点击下方「创建助手」扫码创建。',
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
  allowlistPrompt: 'Allowlisted open_id (comma separated, empty = open to everyone)',
  bindPrompt: 'chat_id to bind (oc_…)',
  failed: 'Failed: ',
  accessLabel: 'Who can use it',
  accessOpen: 'Everyone',
  accessOpenHint: 'Add the assistant to an internal group and it sees every message the members send; remove it from the group and it stops listening.',
  accessRestricted: 'Allowlist only',
  accessRestrictedHint: 'Answers only allowlisted people. Fill in union_ids under Allowlist after creating; until then it receives nothing.',
  openWarning: 'The allowlist is empty: until you fill it in, this assistant receives nothing. You can also open it to every Lark user.',
  openWarningAck: 'I understand — open it to every Lark user',
  openAcknowledged: 'Open: any Lark user can message it',
  wizardIntro: 'Name the new assistant app, then scan the QR code in Lark:',
  editIntro: 'Edit the assistant name, persona and skill library. Saved immediately.',
  nameLabel: 'Assistant name',
  namePlaceholder: 'e.g. My assistant',
  personaLabel: 'Persona (optional)',
  personaPlaceholder: 'What kind of assistant should it be — e.g. "You are a rigorous backend engineer". Empty means no persona.',
  skillsLabel: 'Skill library (optional)',
  skillsHint: 'Pick skills to grant this assistant; names and descriptions are written into its context.',
  skillsEmpty: 'No skills available',
  back: 'Back',
  backToList: 'Back to list',
  qrIntro: 'Scan the QR code below in Lark to finish creating the assistant:',
  qrGenerating: 'Generating QR code…',
  qrOpen: 'Open the QR link in Lark',
  qrWaiting: 'Waiting for confirmation…',
  qr: 'Generate QR code',
  confirm: 'Confirm',
  saved: 'Saved',
  created: 'Assistant created',
  noApp: 'No assistant app yet — use "Create assistant" below to scan and create one.',
}

interface AssistantState {
  readonly appId: string
  readonly label: string
  readonly connected: boolean
  readonly error?: string
  readonly allowlist: readonly string[]
  /** Whether the user acknowledged that "an empty allowlist = any Feishu user can drive the local Agent"; until then all inbound messages are rejected. */
  readonly allowlistAcknowledged?: boolean
  readonly persona?: string
  readonly skills?: readonly string[]
  readonly sessions: number
}

interface ApiState {
  readonly assistants: readonly AssistantState[]
  readonly activeAppId?: string
}

interface SkillInfo {
  readonly name: string
  readonly description: string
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
/* Assistant list: spacing between cards, plus a little gap at the bottom and around the action buttons. */
.imp-lark-list { display: flex; flex-direction: column; gap: 10px; }
.imp-lark-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 14px; }
.imp-lark-btn { display: inline-flex; align-items: center; justify-content: center; min-width: 112px; padding: 6px 14px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; font: inherit; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); cursor: pointer; white-space: nowrap; }
.imp-lark-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }
.imp-lark-btn.primary { border-color: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground, #fff); background: var(--dsw-alias-button-primary-fill); font-weight: 600; }
.imp-lark-btn.primary:hover { background: var(--dsw-alias-button-primary-hover); }
.imp-lark-btn:disabled { opacity: .5; cursor: default; }
.imp-lark-online { margin-left: 4px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.imp-lark-notice { margin-top: 10px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; }
.imp-lark-warning { margin-top: 10px; padding: 10px 12px; border: 1px solid var(--dsw-alias-state-warn, var(--dsw-alias-border-l2)); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); display: flex; flex-direction: column; gap: 8px; }
.imp-lark-warningText { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.imp-lark-warningAction { align-self: flex-start; padding: 5px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; font: inherit; font-size: 12px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-bg-layer-2)); cursor: pointer; }
.imp-lark-warningAction:hover { background: var(--dsw-alias-interactive-bg-hover); }
.imp-lark-openNote { margin-top: 8px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.imp-lark-accessRow { display: flex; align-items: flex-start; gap: 8px; padding: 6px 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); cursor: pointer; }
.imp-lark-accessName { display: block; font-weight: 600; }
.imp-lark-accessHint { display: block; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.imp-lark-wizard { display: flex; flex-direction: column; gap: 14px; }
.imp-lark-wizardIntro { margin: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.imp-lark-field { display: flex; flex-direction: column; gap: 6px; }
.imp-lark-fieldLabel { font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.imp-lark-input, .imp-lark-textarea { box-sizing: border-box; width: 100%; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; font: inherit; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); }
.imp-lark-textarea { min-height: 96px; resize: vertical; }
.imp-lark-input::placeholder, .imp-lark-textarea::placeholder { color: var(--dsw-alias-label-tertiary); }
.imp-lark-skillPicker { position: relative; }
.imp-lark-skillToggle { display: flex; align-items: center; justify-content: space-between; box-sizing: border-box; width: 100%; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; font: inherit; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); cursor: pointer; text-align: left; }
.imp-lark-skillPanel { margin-top: 6px; max-height: 260px; overflow: auto; padding: 4px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); box-shadow: var(--dsw-elevation-soft, 0 6px 18px rgb(0 0 0 / 12%)); }
.imp-lark-skillRow { display: flex; align-items: center; gap: 10px; padding: 7px 8px; border-radius: 7px; cursor: pointer; }
.imp-lark-skillRow:hover { background: var(--dsw-alias-interactive-bg-hover); }
.imp-lark-skillRowName { flex: none; width: 210px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; line-height: 18px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.imp-lark-skillRowDesc { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.imp-lark-skillEmpty { padding: 8px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.imp-lark-kv { display: flex; flex-direction: column; gap: 6px; }
.imp-lark-kvRow { display: flex; gap: 10px; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; font-size: 12px; line-height: 18px; }
.imp-lark-kvKey { min-width: 120px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.imp-lark-kvValue { flex: 1; color: var(--dsw-alias-label-secondary); }
.imp-lark-qr { display: flex; flex-direction: column; align-items: center; gap: 8px; margin-top: 14px; }
.imp-lark-qrImage { border-radius: 10px; background: #fff; padding: 8px; }
.imp-lark-empty { padding: 20px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: 12px; text-align: center; font-size: 13px; color: var(--dsw-alias-label-tertiary); }
.imp-lark-qrHint, .imp-lark-qrState { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.imp-lark-qrLink { font-size: 13px; line-height: 20px; color: var(--dsw-alias-link); text-decoration: underline; word-break: break-all; text-align: center; }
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
  const [menuFor, setMenuFor] = React.useState<string | undefined>(undefined)
  const [notice, setNotice] = React.useState<string | undefined>(undefined)
  const [view, setView] = React.useState<'list' | 'create' | 'qr'>('list')
  const [mode, setMode] = React.useState<'create' | 'edit'>('create')
  const [editTarget, setEditTarget] = React.useState<string | undefined>(undefined)
  const [name, setName] = React.useState('')
  const [persona, setPersona] = React.useState('')
  // Visibility is chosen once at creation: default "open to everyone" (the original design of free member speech); clicking "Generate QR code"
  // is the explicit acknowledgment. Choosing "allowlist only" means waiting for union_ids before receiving messages.
  const [openToEveryone, setOpenToEveryone] = React.useState(true)
  const [skills, setSkills] = React.useState<readonly SkillInfo[]>([])
  const [picked, setPicked] = React.useState<readonly string[]>([])
  const [skillOpen, setSkillOpen] = React.useState(false)
  const menuRef = React.useRef<HTMLDivElement | null>(null)
  const skillRef = React.useRef<HTMLDivElement | null>(null)

  React.useEffect(() => {
    if (menuFor === undefined) return undefined
    const onDown = (event: Event): void => {
      const target = event.target
      if (menuRef.current !== null && target instanceof Node && !menuRef.current.contains(target)) setMenuFor(undefined)
    }
    document.addEventListener('pointerdown', onDown)
    return () => { document.removeEventListener('pointerdown', onDown) }
  }, [menuFor])

  React.useEffect(() => {
    if (!skillOpen) return undefined
    const onDown = (event: Event): void => {
      const target = event.target
      if (skillRef.current !== null && target instanceof Node && !skillRef.current.contains(target)) setSkillOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    return () => { document.removeEventListener('pointerdown', onDown) }
  }, [skillOpen])

  const refresh = React.useCallback(async () => {
    try {
      const next = await call('/state') as unknown as ApiState
      setState(next)
    } catch (error) {
      setNotice(`${copy.failed}${error instanceof Error ? error.message : String(error)}`)
    }
  }, [copy])

  React.useEffect(() => { void refresh() }, [refresh])

  const loadSkills = React.useCallback(async () => {
    try {
      const result = await call('/skills')
      const list = Array.isArray(result['skills']) ? result['skills'] as SkillInfo[] : []
      setSkills(list)
    } catch {
      setSkills([])
    }
  }, [])

  const openCreate = (): void => {
    setNotice(undefined)
    setMode('create')
    setName('')
    setPersona('')
    setPicked([])
    setRegistration(undefined)
    setView('create')
    void loadSkills()
  }

  const openEdit = (appId: string): void => {
    const target = (state?.assistants ?? []).find(item => item.appId === appId)
    setNotice(undefined)
    setMenuFor(undefined)
    setEditTarget(appId)
    setMode('edit')
    setName(target?.label ?? '')
    setPersona(target?.persona ?? '')
    setPicked(target?.skills ?? [])
    setRegistration(undefined)
    setView('create')
    void loadSkills()
  }

  const run = async (label: string, path: string, body?: unknown): Promise<void> => {
    setMenuFor(undefined)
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

  const allowlist = (appId: string): void => {
    const target = (state?.assistants ?? []).find(item => item.appId === appId)
    const next = globalThis.prompt?.(copy.allowlistPrompt, (target?.allowlist ?? []).join(','))
    if (next === null || next === undefined) return
    void run(copy.menu[3] ?? '', '/allowlist', { appId, ids: next.split(',').map(item => item.trim()).filter(item => item !== '') })
  }
  const remove = (appId: string): void => {
    if (globalThis.confirm?.('删除飞书应用与全部会话绑定？') !== true) return
    void run(copy.menu[4] ?? '', '/delete', { appId })
  }
  const bind = (): void => {
    const chatId = globalThis.prompt?.(copy.bindPrompt, '')
    if (chatId === null || chatId === undefined || chatId.trim() === '') return
    void run(copy.bind, '/assistant', { action: 'bind', chatId: chatId.trim() })
  }

  const toggleSkill = (skillName: string): void => {
    setPicked(picked.includes(skillName) ? picked.filter(item => item !== skillName) : [...picked, skillName])
  }

  const [registration, setRegistration] = React.useState<{ id: string; qr?: string; qrUrl?: string; state: string } | undefined>(undefined)

  const pollCreate = async (id: string): Promise<void> => {
    for (let attempt = 0; attempt < 90; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 2_000))
      try {
        const status = await call(`/assistant/create-status?id=${encodeURIComponent(id)}`)
        const state = String(status['state'] ?? 'pending')
        setRegistration(previous => (previous === undefined ? previous : { ...previous, state }))
        if (state === 'success') {
          setNotice(`${copy.created} ✓`)
          setRegistration(undefined)
          setView('list')
          setName('')
          setPersona('')
          setPicked([])
          await refresh()
          return
        }
        if (state === 'failed' || state === 'expired') {
          setNotice(`${copy.failed}${String(status['error'] ?? state)}`)
          return
        }
      } catch (error) {
        setNotice(`${copy.failed}${error instanceof Error ? error.message : String(error)}`)
        return
      }
    }
  }

  /** On submit, fill in descriptions for the selected skills: `skills.json` needs `{ name, description }`. */
  const pickedSkills = (): SkillInfo[] => picked
    .map(name => skills.find(skill => skill.name === name))
    .filter((skill): skill is SkillInfo => skill !== undefined)

  const submitEdit = async (): Promise<void> => {
    try {
      const result = await call('/assistant/update', {
        appId: editTarget,
        name: name.trim() === '' ? undefined : name.trim(),
        persona,
        skills: pickedSkills(),
      })
      if (result['ok'] === false) {
        setNotice(`${copy.failed}${String(result['error'] ?? 'unknown')}`)
        return
      }
      setNotice(`${copy.saved} ✓`)
      setView('list')
      await refresh()
    } catch (error) {
      setNotice(`${copy.failed}${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const startCreate = async (): Promise<void> => {
    try {
      setNotice(undefined)
      const result = await call('/assistant/create-start', {
        name: name.trim() === '' ? undefined : name.trim(),
        persona,
        skills: pickedSkills(),
        openToEveryone,
      })
      if (result['ok'] === false) {
        setNotice(`${copy.failed}${String(result['error'] ?? 'unknown')}`)
        return
      }
      const id = String(result['id'] ?? '')
      const qr = typeof result['qrDataUrl'] === 'string' ? result['qrDataUrl'] : undefined
      const qrUrl = typeof result['qrUrl'] === 'string' ? result['qrUrl'] : undefined
      setRegistration({ id, state: 'pending', ...(qr === undefined ? {} : { qr }), ...(qrUrl === undefined ? {} : { qrUrl }) })
      setView('qr')
      void pollCreate(id)
    } catch (error) {
      setNotice(`${copy.failed}${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const head = React.createElement('div', { className: 'imp-lark-head' },
    React.createElement('h3', { className: 'imp-lark-title' }, copy.title),
    React.createElement('span', { className: 'imp-lark-version' }, VERSION))

  if (view === 'create') {
    return React.createElement('div', null,
      head,
      React.createElement('div', { className: 'imp-lark-wizard' },
        React.createElement('p', { className: 'imp-lark-wizardIntro' }, mode === 'edit' ? copy.editIntro : copy.wizardIntro),
        React.createElement('label', { className: 'imp-lark-field' },
          React.createElement('span', { className: 'imp-lark-fieldLabel' }, copy.nameLabel),
          React.createElement('input', {
            className: 'imp-lark-input',
            value: name,
            placeholder: copy.namePlaceholder,
            onChange: event => { setName(event.currentTarget.value) },
          })),
        React.createElement('label', { className: 'imp-lark-field' },
          React.createElement('span', { className: 'imp-lark-fieldLabel' }, copy.personaLabel),
          React.createElement('textarea', {
            className: 'imp-lark-textarea',
            value: persona,
            placeholder: copy.personaPlaceholder,
            onChange: event => { setPersona(event.currentTarget.value) },
          })),
        React.createElement('div', { className: 'imp-lark-field' },
          React.createElement('span', { className: 'imp-lark-fieldLabel' }, copy.skillsLabel),
          React.createElement('span', { className: 'imp-lark-meta' }, copy.skillsHint),
          React.createElement('div', { className: 'imp-lark-skillPicker', ref: skillRef },
            React.createElement('button', {
              type: 'button',
              className: 'imp-lark-skillToggle',
              'aria-expanded': skillOpen,
              onClick: () => { setSkillOpen(!skillOpen) },
            },
            React.createElement('span', null, picked.length === 0 ? copy.skillsLabel : `${copy.skillsLabel} · ${String(picked.length)}`),
            React.createElement('span', null, '▾')),
            skillOpen
              ? React.createElement('div', { className: 'imp-lark-skillPanel' },
                  skills.length === 0
                    ? React.createElement('div', { className: 'imp-lark-skillEmpty' }, copy.skillsEmpty)
                    : skills.map(skill => React.createElement('label', { className: 'imp-lark-skillRow', key: skill.name },
                        React.createElement('input', {
                          type: 'checkbox',
                          checked: picked.includes(skill.name),
                          onChange: () => { toggleSkill(skill.name) },
                        }),
                        React.createElement('span', { className: 'imp-lark-skillRowName', title: skill.name }, skill.name),
                        React.createElement('span', { className: 'imp-lark-skillRowDesc', title: skill.description }, skill.description))))
              : null)),
        mode === 'create'
          ? React.createElement('div', { className: 'imp-lark-field' },
              React.createElement('span', { className: 'imp-lark-fieldLabel' }, copy.accessLabel),
              React.createElement('label', { className: 'imp-lark-accessRow' },
                React.createElement('input', {
                  type: 'radio',
                  name: 'imp-lark-access',
                  checked: openToEveryone,
                  onChange: () => { setOpenToEveryone(true) },
                }),
                React.createElement('span', null,
                  React.createElement('span', { className: 'imp-lark-accessName' }, copy.accessOpen),
                  React.createElement('span', { className: 'imp-lark-accessHint' }, copy.accessOpenHint))),
              React.createElement('label', { className: 'imp-lark-accessRow' },
                React.createElement('input', {
                  type: 'radio',
                  name: 'imp-lark-access',
                  checked: !openToEveryone,
                  onChange: () => { setOpenToEveryone(false) },
                }),
                React.createElement('span', null,
                  React.createElement('span', { className: 'imp-lark-accessName' }, copy.accessRestricted),
                  React.createElement('span', { className: 'imp-lark-accessHint' }, copy.accessRestrictedHint))))
          : null,
        React.createElement('div', { className: 'imp-lark-actions' },
          React.createElement('button', {
            type: 'button',
            className: 'imp-lark-btn',
            onClick: () => { setView('list'); setNotice(undefined) },
          }, copy.back),
          React.createElement('button', {
            type: 'button',
            className: 'imp-lark-btn primary',
            onClick: () => { void (mode === 'edit' ? submitEdit() : startCreate()) },
          }, mode === 'edit' ? copy.confirm : copy.qr))),
      notice === undefined ? null : React.createElement('div', { className: 'imp-lark-notice' }, notice))
  }

  if (view === 'qr') {
    return React.createElement('div', null,
      head,
      React.createElement('div', { className: 'imp-lark-wizard' },
        React.createElement('p', { className: 'imp-lark-wizardIntro' }, copy.qrIntro),
        React.createElement('div', { className: 'imp-lark-qr' },
          registration?.qr === undefined
            ? React.createElement('div', { className: 'imp-lark-qrHint' }, copy.qrGenerating)
            : React.createElement('img', { className: 'imp-lark-qrImage', src: registration.qr, alt: 'QR', width: 240, height: 240 }),
          registration?.qrUrl === undefined
            ? null
            : React.createElement('a', {
                className: 'imp-lark-qrLink',
                href: registration.qrUrl,
                target: '_blank',
                rel: 'noreferrer noopener',
              }, copy.qrOpen),
          React.createElement('div', { className: 'imp-lark-qrState' },
            registration?.state === 'pending'
              ? copy.qrWaiting
              : registration?.state === 'success' ? copy.created : (registration?.state ?? ''))),
        React.createElement('div', { className: 'imp-lark-actions' },
          React.createElement('button', {
            type: 'button',
            className: 'imp-lark-btn',
            onClick: () => { setView('create'); setNotice(undefined) },
          }, copy.back),
          React.createElement('button', {
            type: 'button',
            className: 'imp-lark-btn',
            onClick: () => { setView('list'); setRegistration(undefined); setNotice(undefined) },
          }, copy.backToList))),
      notice === undefined ? null : React.createElement('div', { className: 'imp-lark-notice' }, notice))
  }

  const assistants = state?.assistants ?? []
  const online = assistants.filter(item => item.connected).length

  const renderCard = (assistant: AssistantState): React.ReactElement => React.createElement(
    'div',
    { className: 'imp-lark-card', key: assistant.appId },
    React.createElement('div', { className: 'imp-lark-body' },
      React.createElement('div', { className: 'imp-lark-row' },
        React.createElement('span', { className: 'imp-lark-name' }, assistant.label),
        React.createElement('span', { className: assistant.connected ? 'imp-lark-badge' : 'imp-lark-badge off' },
          React.createElement('span', { className: 'imp-lark-dot' }),
          assistant.connected ? copy.connected : copy.disconnected)),
      React.createElement('div', { className: 'imp-lark-meta' },
        `${copy.channel} · ${copy.online(assistant.sessions)}${assistant.error === undefined ? '' : ` · ${assistant.error}`}`),
      // An empty allowlist = open to all of Feishu. Until acknowledged, all inbound messages are rejected, so this must show a clear notice and a one-click acknowledgment,
      // rather than letting the user think "it works once installed" while receiving nothing.
      assistant.allowlist.length === 0 && assistant.allowlistAcknowledged !== true
        ? React.createElement('div', { className: 'imp-lark-warning' },
            React.createElement('div', { className: 'imp-lark-warningText' }, copy.openWarning),
            React.createElement('button', {
              type: 'button',
              className: 'imp-lark-warningAction',
              onClick: () => { void run(copy.openWarningAck, '/acknowledge', { appId: assistant.appId }) },
            }, copy.openWarningAck))
        : null,
      assistant.allowlist.length === 0 && assistant.allowlistAcknowledged === true
        ? React.createElement('div', { className: 'imp-lark-openNote' }, copy.openAcknowledged)
        : null),
    React.createElement('div', { className: 'imp-lark-menuWrap', ref: menuFor === assistant.appId ? menuRef : undefined },
      React.createElement('button', {
        type: 'button',
        className: 'imp-lark-more',
        'aria-label': 'more',
        'aria-expanded': menuFor === assistant.appId,
        onClick: () => { setMenuFor(menuFor === assistant.appId ? undefined : assistant.appId) },
      }, '···'),
      menuFor === assistant.appId
        ? React.createElement('div', { className: 'imp-lark-menu' },
            React.createElement('button', { type: 'button', className: 'imp-lark-menuItem', onClick: () => { openEdit(assistant.appId) } }, copy.menu[0]),
            React.createElement('button', {
              type: 'button',
              className: 'imp-lark-menuItem',
              onClick: () => { void run(copy.menu[1] ?? '', '/disconnect', { appId: assistant.appId }) },
            }, copy.menu[1]),
            React.createElement('button', {
              type: 'button',
              className: 'imp-lark-menuItem',
              onClick: () => { void run(copy.menu[2] ?? '', '/reconnect', { appId: assistant.appId }) },
            }, copy.menu[2]),
            React.createElement('button', { type: 'button', className: 'imp-lark-menuItem', onClick: () => { allowlist(assistant.appId) } }, copy.menu[3]),
            React.createElement('button', { type: 'button', className: 'imp-lark-menuItem danger', onClick: () => { remove(assistant.appId) } }, copy.menu[4]))
        : null))

  return React.createElement('div', null,
    head,
    assistants.length === 0
      ? React.createElement('div', { className: 'imp-lark-empty' }, copy.noApp)
      : React.createElement('div', { className: 'imp-lark-list' }, assistants.map(renderCard)),
    React.createElement('div', { className: 'imp-lark-actions' },
      React.createElement('button', { type: 'button', className: 'imp-lark-btn primary', onClick: openCreate }, copy.create),
      React.createElement('button', { type: 'button', className: 'imp-lark-btn', onClick: bind }, copy.bind),
      React.createElement('span', { className: 'imp-lark-online' }, `${String(online)} / ${String(assistants.length)} 在线`)),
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
