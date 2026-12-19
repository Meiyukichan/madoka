/**
 * Settings page copy namespace `dsh-magica-pwa` (zh / en must have identical key sets).
 * @module dsh-magica-pwa/client/locales
 */
import type {} from '@deepseek-ai/dsh-client-ui-slots'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Copy for the "Settings → PWA Desktop" page. */
    'dsh-magica-pwa': PwaLocaleKey
  }
}

/** Copy namespace. */
export const NS = 'dsh-magica-pwa'

export type PwaLocaleKey =
  | 'nav'
  | 'desc'
  | 'save'
  | 'desc'
  | 'save'
  | 'barHeight.title'
  | 'port.title'
  | 'logoLight.title'
  | 'logoDark.title'
  | 'launchCommand.title'
  | 'logo.default'
  | 'launchCommand.placeholder'
  | 'unit.px'
  | 'number.increase'
  | 'number.decrease'
  | 'status.loading'
  | 'status.saving'
  | 'status.saved'
  | 'status.loadFailed'
  | 'status.saveFailed'

export const zh: Record<PwaLocaleKey, string> = {
  nav: 'Pwa 桌面',
  desc: '桌面壳的标题栏与启动配置（修改后重启桌面壳生效）。',
  save: '保存',
  'barHeight.title': '标题栏高度',
  'port.title': '端口',
  'logoLight.title': 'Logo（浅色）',
  'logoDark.title': 'Logo（深色）',
  'launchCommand.title': '启动命令',
  'logo.default': 'default',
  'launchCommand.placeholder': 'dsh web --port 3080 --no-open',
  'unit.px': 'px',
  'number.increase': '增加',
  'number.decrease': '减少',
  'status.loading': '加载中…',
  'status.saving': '保存中…',
  'status.saved': '已保存',
  'status.loadFailed': '加载设置失败',
  'status.saveFailed': '保存失败',
}

export const en: Record<PwaLocaleKey, string> = {
  nav: 'PWA Desktop',
  desc: 'Title bar and launch settings for the desktop shell (restart the shell to apply).',
  save: 'Save',
  'barHeight.title': 'Title bar height',
  'port.title': 'Port',
  'logoLight.title': 'Logo (light)',
  'logoDark.title': 'Logo (dark)',
  'launchCommand.title': 'Launch command',
  'logo.default': 'default',
  'launchCommand.placeholder': 'dsh web --port 3080 --no-open',
  'unit.px': 'px',
  'number.increase': 'Increase',
  'number.decrease': 'Decrease',
  'status.loading': 'Loading…',
  'status.saving': 'Saving…',
  'status.saved': 'Saved',
  'status.loadFailed': 'Could not load settings',
  'status.saveFailed': 'Could not save settings',
}
