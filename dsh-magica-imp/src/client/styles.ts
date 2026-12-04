/**
 * 「我的助手」设置页样式：顶部 tab（每个 IM 插件一个）+ 下方插件自带面板。
 *
 * 类名统一 `imp-` 前缀；工厂执行期注入带 `data-plugin` 的 `<style>`，由模块系统回收。
 *
 * @module @meiyukichan/dsh-magica-imp/client/styles
 */

export const PLUGIN_ID = '@meiyukichan/dsh-magica-imp'
const STYLE_TAG_ID = `${PLUGIN_ID}/assistants.css`

export const cls = {
  section: 'imp-section',
  header: 'imp-header',
  title: 'imp-title',
  intro: 'imp-intro',
  tabs: 'imp-tabs',
  tab: 'imp-tab',
  tabActive: 'imp-tab-active',
  tabLogo: 'imp-tab-logo',
  body: 'imp-body',
  empty: 'imp-empty',
} as const

const CSS = `
.imp-section {
  box-sizing: border-box;
  max-width: 900px;
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 22px;
}
.imp-header { margin-bottom: 12px; }
.imp-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.imp-intro { margin: 4px 0 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-tertiary); }
.imp-tabs {
  display: flex; align-items: center; gap: 22px;
  margin: 0 0 16px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
  /* 标签很少时会溢出，但 Windows 仍会为可滚动容器画一条滚动条轨道（表现为一条竖线）；
     标签放不下时换行，而不是滚动。 */
  flex-wrap: wrap;
}
.imp-tab {
  position: relative; margin-bottom: -1px; padding: 6px 0 9px;
  border: 0; background: transparent; cursor: pointer; white-space: nowrap;
  font: inherit; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-tertiary);
}
.imp-tab:hover { color: var(--dsw-alias-label-primary); }
.imp-tab-active { color: var(--dsw-alias-label-primary); font-weight: 600; }
.imp-tab-active::after {
  content: ''; position: absolute; left: 0; right: 0; bottom: 0;
  height: 2px; border-radius: 1px; background: var(--dsw-alias-label-primary);
}
.imp-body { min-width: 0; }
.imp-empty {
  padding: 28px; border: 1px dashed var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-xl, 12px);
  text-align: center; font-size: 13px; color: var(--dsw-alias-label-tertiary);
}
`

/** 注入（或复用）本插件样式表；返回卸载函数。 */
export function installStyles(): () => void {
  const document_ = globalThis.document
  if (document_ === undefined) return () => undefined
  document_.getElementById(STYLE_TAG_ID)?.remove()
  const style = document_.createElement('style')
  style.id = STYLE_TAG_ID
  style.dataset['plugin'] = PLUGIN_ID
  style.textContent = CSS
  document_.head.appendChild(style)
  return () => {
    document_.getElementById(STYLE_TAG_ID)?.remove()
  }
}
