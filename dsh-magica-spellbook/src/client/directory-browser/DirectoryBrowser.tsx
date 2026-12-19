/**
 * Embedded directory picker (controlled component, occupies no slot).
 *
 * Forked from dsh's official `ui-directory-picker-browse` component and hardened:
 * ① all inputs come via props (no ui-workspace service dependency); ② landing memory and host platform inference;
 * ③ quick drive switching.
 *
 * Invariants (see `docs/design/04-client.zh.md` §1.3):
 * - Only one scan is valid at a time (a new scan aborts the old one; `requestSeq` guards all setState calls);
 * - Navigation does not flash an intermediate frame (target leg + parent leg compose one two-column view; if the
 *   parent leg has not returned in 200 ms, land the single column first and upgrade when it arrives);
 * - All side effects are reversible (abort + clear timers on unmount / close).
 *
 * @module dsh-magica-spellbook/client/directory-browser
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { filterEntries, prefixWithin } from './filter.ts'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
// All icons come from real primitives components; this directory is self-contained (only src/client/directory-browser is published)
import {
  IconCheckOutlineRegular,
  IconChevronRightOutlineRegular,
  IconEditOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconPlusOutlineRegular,
} from './icons.ts'
import css from './DirectoryBrowser.module.css'

/** One directory row / one breadcrumb. */
export interface DirectoryEntry {
  name: string
  path: string
  hidden: boolean
}

/** One directory level + its ancestor chain. */
export interface DirectoryListing {
  path: string
  home: string
  crumbs: DirectoryEntry[]
  entries: DirectoryEntry[]
  truncated: boolean
}

/** Translate function shape. */
export type Translate = (key: string, params?: Record<string, unknown>) => string

/** Component props (all controlled). */
export interface DirectoryBrowserProps {
  open: boolean
  listDirectory: (path?: string, signal?: AbortSignal) => Promise<DirectoryListing>
  createDirectory: (path: string, name: string) => Promise<string>
  onOpen: (path: string) => void
  onClose: () => void
  busy: boolean
  t: Translate
  onCommit?: (path: string) => Promise<void> | void
  footerExtra?: React.ReactElement
  onPathChange?: (path: string | null) => void
}

/** Parent-leg fallback wait (beyond this, land the single column first). */
const PARENT_LEG_WAIT_MS = 200
/** Delay before showing the slow-scan hint. */
const SLOW_SCAN_DELAY_MS = 300
/** Drive-list request timeout. */
const DRIVES_TIMEOUT_MS = 5_000
/** How long a failed drive lookup is cached (avoids hitting 404 again on every open). */
const DRIVES_FAIL_TTL_MS = 60_000

interface DrivesResult {
  at: number
  drives: string[]
  failed: boolean
}

const lastNavigatedPath: { value: string | null } = { value: null }
const drivesCache: { value: DrivesResult | null } = { value: null }
const hostHomeCache: { value: string | null } = { value: null }
/** Cache for `defaultTopLevel()` (`undefined` = not computed yet, `null` = "cannot be determined"). */
const topLevelCache: { value: string | null | undefined } = { value: undefined }

function hostIsWindows(): boolean {
  const home = hostHomeCache.value
  if (home === null) return false
  return /^[A-Za-z]:[\\/]/.test(home)
}

function rootOf(path: string): string | undefined {
  if (/^[A-Za-z]:[\\/]/.test(path)) return `${path.slice(0, 2)}\\`
  return path.startsWith('/') ? '/' : undefined
}

/**
 * Initial landing path.
 *
 * **Return `undefined` when it cannot be determined** (rather than forcing `C:\` / `/`): landing at the root would
 * list an entire disk or filesystem, which is slow and error-prone; `undefined` lets the caller show an empty state
 * with a prompt to choose. The result is cached (`A-050/A-210`).
 */
function defaultTopLevel(): string | undefined {
  if (topLevelCache.value !== undefined) return topLevelCache.value ?? undefined
  const home = hostHomeCache.value
  // When home is not known yet, **do not** cache null: otherwise the platform root can never be resolved on this page
  // (b.md:592 requires "from the second time on it can land at C:\ or /")
  if (home === null) return undefined
  topLevelCache.value = rootOf(home) ?? null
  return topLevelCache.value ?? undefined
}

/**
 * Error text (D8): prefer the Host's **business error** ({ rpcError: { message } }),
 * which is the message users can understand; a bare Error.message is often something like HTTP 500.
 */
function failureText(cause: unknown): string {
  if (typeof cause === 'object' && cause !== null) {
    const rpc = (cause as { rpcError?: { message?: unknown } }).rpcError
    if (typeof rpc?.message === 'string' && rpc.message !== '') return rpc.message
  }
  return cause instanceof Error ? cause.message : String(cause)
}

function parentPathOf(path: string): string | null {
  const normalized = path.replace(/[\\/]+$/, '')
  if (normalized === '') return null
  const index = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  if (index < 0) return null
  const head = normalized.slice(0, index)
  if (/^[A-Za-z]:$/.test(head)) return `${head}\\`
  return head === '' ? '/' : head
}

function joinPath(base: string, name: string): string {
  if (base.endsWith('/') || base.endsWith('\\')) return `${base}${name}`
  const separator = /^[A-Za-z]:[\\/]/.test(base) ? '\\' : '/'
  return `${base}${separator}${name}`
}

/**
 * Embedded directory picker.
 * @param props - See `DirectoryBrowserProps`.
 */
export function DirectoryBrowser(props: DirectoryBrowserProps): React.ReactElement | null {
  const { open, busy, t } = props
  const [listing, setListing] = useState<DirectoryListing | null>(null)
  const [parent, setParent] = useState<DirectoryListing | null>(null)
  const [selected, setSelected] = useState<DirectoryEntry | null>(null)
  const [loading, setLoading] = useState(false)
  const [showSlowHint, setShowSlowHint] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)
  const [folderDraft, setFolderDraft] = useState<string | null>(null)
  const [createError, setCreateError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [drives, setDrives] = useState<string[]>([])

  const requestSeq = useRef(0)
  /** Open generation: async replies must not setState after close (D7, old implementation `openGeneration`). */
  const openGeneration = useRef(0)
  /** While onCommit is running, freeze the view (D10, old implementation `committing`). */
  const [committing, setCommitting] = useState(false)
  /** Content area (when restoring focus, find the row by `aria-current`; A-084/A-215). */
  const contentRef = useRef<HTMLDivElement | null>(null)
  /** Path input (initial focus). */
  const pathInputRef = useRef<HTMLInputElement | null>(null)
  /** Whether focus should return to a row after landing. */
  const rowFocusWant = useRef(false)
  const scanAbort = useRef<AbortController | null>(null)
  const parentTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const slowTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const listDirectoryRef = useRef(props.listDirectory)
  listDirectoryRef.current = props.listDirectory
  /** Latest props (`navigate` has empty deps and reads external input here, avoiding identity churn and request storms). */
  const propsRef = useRef(props)
  propsRef.current = props

  const clearTimers = useCallback(() => {
    if (parentTimer.current !== null) {
      clearTimeout(parentTimer.current)
      parentTimer.current = null
    }
    if (slowTimer.current !== null) {
      clearTimeout(slowTimer.current)
      slowTimer.current = null
    }
  }, [])

  const navigate = useCallback(
    (target: string | undefined) => {
      const seq = requestSeq.current + 1
      requestSeq.current = seq
      scanAbort.current?.abort()
      const controller = new AbortController()
      scanAbort.current = controller

      setLoading(true)
      setShowSlowHint(false)
      setError(null)
      if (slowTimer.current !== null) clearTimeout(slowTimer.current)
      slowTimer.current = setTimeout(() => setShowSlowHint(true), SLOW_SCAN_DELAY_MS)

      // `undefined` does not mean "don't scan", it means "**let the host use its own homedir**" (A-210):
      // `listDirectory` takes `path?: string` and the host resolves the default.
      // Earlier, undefined was treated as an empty state and returned immediately, leaving a blank panel on first open.
      const targetLeg = listDirectoryRef.current(target, controller.signal)
      const parentTarget = target === undefined ? null : parentPathOf(target)
      const parentLeg =
        parentTarget === null
          ? Promise.resolve(null)
          : // The parent leg must attach a catch **immediately**: if the target leg fails or seq is stale nobody awaits it,
            // which otherwise becomes an Uncaught (in promise) (reported as a plugin crash in production)
            listDirectoryRef.current(parentTarget, controller.signal).catch(() => null)

      void targetLeg
        .then(async (next) => {
          if (requestSeq.current !== seq) return
          hostHomeCache.value = next.home
          lastNavigatedPath.value = next.path
          propsRef.current.onPathChange?.(next.path)

          let landedParent: DirectoryListing | null = null
          let landed = false
          // Wait 200 ms at most for the parent leg: on timeout land the single column first, then upgrade in place when it arrives
          parentTimer.current = setTimeout(() => {
            if (requestSeq.current !== seq || landed) return
            landed = true
            setListing(next)
            setParent(null)
            setSelected(null)
            setLoading(false)
            setShowSlowHint(false)
          }, PARENT_LEG_WAIT_MS)

          try {
            landedParent = await parentLeg
          } catch {
            landedParent = null
          }
          if (parentTimer.current !== null) {
            clearTimeout(parentTimer.current)
            parentTimer.current = null
          }
          if (requestSeq.current !== seq) return
          landed = true
          setListing(next)
          setParent(landedParent)
          setSelected(null)
          setLoading(false)
          setShowSlowHint(false)
        })
        .catch((cause: unknown) => {
          if (requestSeq.current !== seq) return
          setLoading(false)
          setShowSlowHint(false)
          setError(failureText(cause))
        })
    },
    // Dependencies are always empty: all external input goes through propsRef. Earlier `[props]` changed the
    // navigate identity on every consumer re-render → the initial effect re-ran → double-request storm (G1 checklist P0-2).
    [],
  )

  useEffect(() => {
    if (!open) return
    navigate(lastNavigatedPath.value ?? defaultTopLevel())
  }, [open, navigate])

  // After landing, return focus to "something actionable" (A-084/A-215):
  // if a path is being edited, stay in the input; otherwise go to the selected row (`aria-current` is the anchor).
  useEffect(() => {
    if (!open || listing === null) return
    if (draft !== null) return
    const row = contentRef.current?.querySelector<HTMLButtonElement>('button[aria-current="true"]')
    if (rowFocusWant.current) {
      rowFocusWant.current = false
      if (row !== null && row !== undefined) {
        row.focus()
        return
      }
    }
    // A scan reply should not steal focus from a user working elsewhere:
    // only restore it when focus is still on body (= nobody has taken over)
    if (typeof document !== 'undefined' && document.activeElement === document.body) {
      row?.focus()
    }
  }, [open, listing, draft])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const cached = drivesCache.value
    if (cached !== null && (!cached.failed || Date.now() - cached.at < DRIVES_FAIL_TTL_MS)) {
      setDrives(cached.drives)
      return () => controller.abort()
    }
    const timer = setTimeout(() => controller.abort(), DRIVES_TIMEOUT_MS)
    void fetch('/cac/drives', { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`drives ${response.status}`)
        const payload = (await response.json()) as { drives?: unknown }
        const list = Array.isArray(payload.drives)
          ? payload.drives.filter((item): item is string => typeof item === 'string')
          : []
        drivesCache.value = { at: Date.now(), drives: list, failed: false }
        setDrives(list)
      })
      .catch(() => {
        drivesCache.value = { at: Date.now(), drives: [], failed: true }
        setDrives([])
      })
      .finally(() => clearTimeout(timer))
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [open])

  useEffect(() => {
    if (open) return
    scanAbort.current?.abort()
    clearTimers()
    setDraft(null)
    setFolderDraft(null)
    setCreateError(null)
  }, [open, clearTimers])

  useEffect(() => () => {
    scanAbort.current?.abort()
    clearTimers()
  }, [clearTimers])

  if (!open) return null

  // The path draft only filters the **current column**: no network requests (the preview leg is explicitly out of scope for 0.2)
  const visibleEntries = filterEntries(
    listing?.entries ?? [],
    draft === null ? '' : prefixWithin(listing?.path, draft),
    showHidden,
    selected?.path,
  )
  // Landing priority: **the selected entry wins** (diff C14 / old implementation `:506`). Earlier the draft won —
  // a path that never had Enter pressed could still be submitted via "open", skipping the host's directory validation.
  // A typed path can still be submitted: press Enter first (which navigates), then open.
  const targetPath = selected?.path ?? listing?.path ?? draft ?? null
  const emptyHint = !loading && error === null && listing === null
  // Drive-bar aria-label: omit it when not translated (prevents screen readers from reading the raw key, D10)
  const drivesLabel = t('browser.drives')
  const driveBarLabel = drivesLabel === 'browser.drives' ? null : drivesLabel
  const windowsHost = /^[A-Za-z]:[\\\\/]/.test(listing?.home ?? hostHomeCache.value ?? '')

  async function pick(): Promise<void> {
    if (targetPath === null) return
    if (props.onCommit !== undefined) {
      try {
        await props.onCommit(targetPath)
      } catch (cause) {
        setError(failureText(cause))
        return
      }
    }
    props.onOpen(targetPath)
  }

  async function confirmCreate(): Promise<void> {
    const base = listing?.path
    const name = folderDraft?.trim() ?? ''
    if (base === undefined || name === '') return
    setCreating(true)
    setCreateError(null)
    try {
      const created = await props.createDirectory(base, name)
      setFolderDraft(null)
      navigate(created)
    } catch (cause) {
      setCreateError(failureText(cause))
    } finally {
      setCreating(false)
    }
  }

  /** Refuse to close while busy / a draft exists: clicking the overlay or pressing Esc should not discard work in progress (A-253 / B-006). */
  const requestClose = (): void => {
    if (props.busy || creating || committing || draft !== null || folderDraft !== null) return
    props.onClose()
  }

  return (
    <Modal open={open} onClose={requestClose} title={t('browser.title')} className={css.dialog} headless>
      <div className={css.header}>
        <h2 className={css.title}>{t('browser.title')}</h2>
        <button
          type="button"
          className={css.iconButton}
          title={t('browser.editPath')}
          onClick={() => setDraft(listing?.path ?? '')}
        >
          <IconEditOutlineRegular size={14} />
        </button>
      </div>

      <div className={css.crumbBar}>
        {draft === null ? (
          (listing?.crumbs ?? []).map((crumb, index) => (
            <span key={crumb.path} className={css.crumbSeat}>
              {index > 0 ? <IconChevronRightOutlineRegular size={12} className={css.crumbChevron} /> : null}
              <button type="button" className={css.crumb} onClick={() => navigate(crumb.path)}>
                {crumb.name}
              </button>
            </span>
          ))
        ) : (
          <input
            className={css.pathInput}
            ref={pathInputRef}
            value={draft}
            autoFocus
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setDraft(null)
                return
              }
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) navigate(draft)
            }}
          />
        )}
      </div>

      {/* Drive bar (D10): with no drives and not Windows, provide `/` as the POSIX fallback;
          attach aria-label only when actually translated (otherwise screen readers read the raw key) */}
      <div className={css.driveBar} {...(driveBarLabel === null ? {} : { 'aria-label': driveBarLabel })}>
        {(drives.length === 0 && !windowsHost ? ['/'] : drives).map((drive) => (
          <button
            key={drive}
            type="button"
            className={listing?.path.startsWith(drive) === true ? `${css.driveBtn} ${css.driveBtnActive}` : css.driveBtn}
            onClick={() => navigate(drive)}
          >
            {drive}
          </button>
        ))}
      </div>

      <div className={css.content} ref={contentRef}>
        {listing?.truncated === true ? (
          <div className={css.status} role="status">{t('browser.truncated')}</div>
        ) : null}
        {/* Show a hint line when the initial scan fails / the host has not replied yet, instead of a blank panel (T9) */}
        {emptyHint ? (
          <div className={css.status} role="status">{t('browser.empty')}</div>
        ) : null}
        {parent === null ? null : (
          <>
            <div className={css.column} role="list" aria-label={t('browser.title')}>
              {(parent.entries ?? [])
                .filter((entry) => showHidden || !entry.hidden)
                .map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    role="listitem"
                    aria-current={entry.path === listing?.path ? 'true' : undefined}
                    className={entry.path === listing?.path ? `${css.row} ${css.rowSelected}` : css.row}
                    onClick={() => {
                      rowFocusWant.current = true
                      navigate(entry.path)
                    }}
                  >
                    {entry.path === listing?.path ? (
                      <IconFolderOpenRegular size={16} className={css.rowIconSelected} />
                    ) : (
                      <IconFolderCloseRegular size={16} className={css.rowIcon} />
                    )}
                    <span className={css.rowName}>{entry.name}</span>
                    <IconChevronRightOutlineRegular size={12} className={css.rowChevron} />
                  </button>
                ))}
            </div>
            <div className={css.divider} />
          </>
        )}
        <div className={css.column} role="list" aria-label={t('browser.title')}>
          {visibleEntries.map((entry) => (
            <button
              key={entry.path}
              type="button"
              role="listitem"
              aria-current={selected?.path === entry.path ? 'true' : undefined}
              className={selected?.path === entry.path ? `${css.row} ${css.rowSelected}` : css.row}
              disabled={committing}
              onClick={() => setSelected(entry)}
              onDoubleClick={() => navigate(entry.path)}
            >
              {selected?.path === entry.path ? (
                <IconFolderOpenRegular size={16} className={css.rowIconSelected} />
              ) : (
                <IconFolderCloseRegular size={16} className={css.rowIcon} />
              )}
              <span className={css.rowName}>{entry.name}</span>
            </button>
          ))}
          {loading && !showSlowHint ? null : loading ? <div className={css.loadingFloat}>{t('browser.loading')}</div> : null}
        </div>
      </div>

      <div className={css.footerBar}>
        <button
          type="button"
          className={showHidden ? `${css.showHiddenToggle} ${css.showHiddenToggleActive}` : css.showHiddenToggle}
          onClick={() => setShowHidden((value) => !value)}
        >
          <IconCheckOutlineRegular size={14} /> {t('browser.showHidden')}
        </button>
        <Button
          variant="outline"
          icon={<IconPlusOutlineRegular size={14} />}
          disabled={listing === null || loading || busy}
          onClick={() => setFolderDraft('')}
        >
          {t('browser.newFolder')}
        </Button>
        <span className={css.footerGap} />
        {props.footerExtra}
        <Button variant="outline" className={css.footerAction} disabled={busy} onClick={props.onClose}>
          {t('browser.cancel')}
        </Button>
        <Button
          variant="primary"
          className={css.footerAction}
          disabled={targetPath === null || loading || busy}
          onClick={() => void pick()}
        >
          {t('browser.open')}
        </Button>
      </div>
      {error === null ? null : <div className={css.error} role="alert">{error}</div>}

      <Modal
        open={folderDraft !== null}
        onClose={() => {
          if (!creating) setFolderDraft(null)
        }}
        title={t('browser.newFolder')}
        className={css.createDialog}
        headless
      >
        <div className={css.createBody}>
          <p className={css.createTitle}>{t('browser.newFolder')}</p>
          <input
            className={css.createInput}
            value={folderDraft ?? ''}
            autoFocus
            placeholder={t('browser.folderName')}
            onChange={(event) => setFolderDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) void confirmCreate()
            }}
          />
          {createError === null ? null : <div className={css.error} role="alert">{createError}</div>}
          <div className={css.createActions}>
            <Button variant="outline" disabled={creating} onClick={() => setFolderDraft(null)}>
              {t('browser.cancel')}
            </Button>
            <Button
              variant="primary"
              disabled={creating || (folderDraft ?? '').trim() === ''}
              onClick={() => void confirmCreate()}
            >
              {t('browser.create')}
            </Button>
          </div>
        </div>
      </Modal>
    </Modal>
  )
}
