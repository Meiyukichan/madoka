/**
 * Pending-interaction cards: question flow + approval flow.
 *
 * Fully controlled: data and callbacks come in via props (`t` / `actions`); the component itself never touches `ctx`.
 *
 * The question card's structure, indicator seats (radio number / multi-select checkbox), auto-growing input area,
 * and footer align item by item with dsh `QuestionComposer` (`packages/client/ui-user-questions`).
 *
 * @module dsh-magica-spellbook/client/panel/Card
 */

import { useMemo, useState } from 'react'
import { Button, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
// All icons come from real primitives components (see the header comment in ./icons.tsx)
import {
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
} from './icons.tsx'
import { currentLang, pickDisplayText } from './display-text.ts'
import { parseRecommended } from './recommended.ts'
import type { InteractionActions } from './carrier.ts'
import type { InteractionTranslate } from './locales.ts'
import type {
  InteractionAnswerItem,
  InteractionQuestion,
  PendingInteractionRecord,
} from '../../shared/interaction.ts'

/** Card props. */
export interface InteractionCardProps {
  view: PendingInteractionRecord
  t: InteractionTranslate
  actions: InteractionActions
  variant?: 'takeover' | 'plain'
  onAnswered?: () => void
}

interface Draft {
  selected: string[]
  custom: string
  skipped: boolean
}

function emptyDraft(): Draft {
  return { selected: [], custom: '', skipped: false }
}

function hasAnswer(draft: Draft, question: InteractionQuestion): boolean {
  if (draft.skipped) return true
  if (draft.custom.trim() !== '') return true
  if (question.multiSelect === true) return draft.selected.length > 0
  return draft.selected.length > 0
}

function toAnswer(question: InteractionQuestion, draft: Draft): InteractionAnswerItem {
  if (draft.skipped) return { id: question.id, selected: [] }
  const answer: InteractionAnswerItem = { id: question.id, selected: draft.selected }
  const custom = draft.custom.trim()
  if (custom !== '') {
    answer.custom = custom
    // Single-select with free text filled in: clear the options (same rule as dsh's submitDrafts)
    if (question.multiSelect !== true) answer.selected = []
  }
  return answer
}

/**
 * Auto-growing answer input (same as dsh `AnswerField`).
 *
 * The mirror layer determines the row height (soft wraps included) and shares one cell with the textarea; the
 * mirror and the textarea must match exactly in font, line-height, padding, and wrapping rules, or the heights diverge.
 */
function AnswerField({ block, value, placeholder, disabled, onChange, onKeyDown }: {
  block: boolean
  value: string
  placeholder: string
  disabled: boolean
  onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => void
  onKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void
}): React.ReactElement {
  return (
    <div className={block ? 'magica-ix-field magica-ix-fieldBlock' : 'magica-ix-field magica-ix-fieldInline'}>
      <div aria-hidden className="magica-ix-fieldMirror">{`${value}\n`}</div>
      <textarea
        className="magica-ix-fieldInput"
        value={value}
        rows={1}
        placeholder={placeholder}
        disabled={disabled}
        onChange={onChange}
        onKeyDown={onKeyDown}
      />
    </div>
  )
}

interface QuestionFlowProps {
  view: PendingInteractionRecord
  questions: InteractionQuestion[]
  t: InteractionTranslate
  actions: InteractionActions
  onAnswered?: () => void
}

function QuestionFlow({ view, questions, t, actions, onAnswered, takeover = true }: QuestionFlowProps & { takeover?: boolean }): React.ReactElement {
  const [index, setIndex] = useState(0)
  const [drafts, setDrafts] = useState<Draft[]>(() => questions.map(() => emptyDraft()))
  // Three-state busy (D4): only the answer state shows "submitting…"; the cancel state must not
  const [busy, setBusy] = useState<'answer' | 'cancel' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [minimized, setMinimized] = useState(false)

  const question = questions[index]
  const draft = drafts[index] ?? emptyDraft()
  const total = questions.length
  const isLast = index >= total - 1

  function patch(next: Partial<Draft>): void {
    setDrafts((current) => current.map((item, at) => (at === index ? { ...item, ...next } : item)))
    setError(null)
  }

  function toggle(option: string): void {
    if (question === undefined) return
    if (question.multiSelect === true) {
      const selected = draft.selected.includes(option)
        ? draft.selected.filter((item) => item !== option)
        : [...draft.selected, option]
      patch({ selected, skipped: false })
      return
    }
    patch({ selected: [option], custom: '' })
    // Single-select advances automatically after choosing (diff D1, same as old `Card.tsx:192`): not on the last
    // question, and multi-select never auto-advances (the user is still checking). Use "previous" to go back.
    if (!isLast) setIndex((at) => Math.min(total - 1, at + 1))
  }

  function skip(): void {
    // Skipping the last question must submit the **whole group** of drafts (D3): earlier it submitted only the
    // current question, discarding earlier answers in multi-question flows — a regression, not a design choice.
    patch({ skipped: true, selected: [], custom: '' })
    if (!isLast) {
      setIndex((at) => Math.min(total - 1, at + 1))
      return
    }
    const next = drafts.map((item, at) =>
      at === index ? { ...item, skipped: true, selected: [], custom: '' } : item,
    )
    void submit(questions.map((item, at) => toAnswer(item, next[at] ?? emptyDraft())))
  }

  async function advance(): Promise<void> {
    if (question === undefined) return
    // Submitting on the last question validates the **whole group** and jumps to the first missing answer (D2; `ix.error.incomplete` is no longer a dead key)
    if (isLast) {
      const missing = questions.findIndex((item, at) => !hasAnswer(drafts[at] ?? emptyDraft(), item))
      if (missing >= 0) {
        setIndex(missing)
        setError(t('ix.error.incomplete'))
        return
      }
      await submit(questions.map((item, at) => toAnswer(item, drafts[at] ?? emptyDraft())))
      return
    }
    if (!hasAnswer(draft, question)) {
      setError(t('ix.error.unanswered'))
      return
    }
    setIndex((at) => Math.min(total - 1, at + 1))
  }

  async function submit(answers: InteractionAnswerItem[]): Promise<void> {
    setBusy('answer')
    try {
      const result = await actions.answerQuestion(view, answers)
      if (!result.ok) {
        setError(result.error)
        return
      }
      onAnswered?.()
    } catch (error) {
      // An actions rejection (network/wiring failure) must never become an unhandled rejection + permanently stuck busy (D4)
      setError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(null)
    }
  }

  async function cancel(): Promise<void> {
    setBusy('cancel')
    try {
      const result = await actions.cancelQuestion(view)
      if (!result.ok) {
        setError(result.error)
        return
      }
      onAnswered?.()
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(null)
    }
  }

  if (question === undefined) return <div className="magica-ix-frame" />

  // The reference must be stable: dsh's `MarkdownText` compares labels **by reference**,
  // so a new object each render makes it re-parse the whole markdown on every keystroke (A-264)
  const labels = useMemo(
    () => ({ code: { copyLabel: t('ix.copy'), copiedLabel: t('ix.copied') }, footnotes: t('ix.footnotes') }),
    [t],
  )

  const hasOptions = (question.options ?? []).length > 0
  const planReview = question.intent?.kind === 'plan-review'
  const showEyebrow = (question.header !== undefined && question.header !== '') || planReview
  const card = (
      <section className="magica-ix-card">
        <header className="magica-ix-header">
          <div className="magica-ix-headingBlock">
            {showEyebrow ? (
              <div className="magica-ix-eyebrow">
                {question.header === undefined || question.header === '' ? null : question.header}
                {/* New in 0.2: plan review uses the same card, but the semantics are "approve/reject the whole plan" */}
                {planReview ? <span className="magica-ix-badge">{t('ix.planReview')}</span> : null}
              </div>
            ) : null}
            <h3 className="magica-ix-title">{question.question}</h3>
          </div>
          <div className="magica-ix-headerActions">
            {/* The collapse button only makes sense in takeover form (D5): the host controls plain cards' visibility */}
            {takeover ? (
              <button
                type="button"
                className="magica-ix-icon"
                aria-label={minimized ? t('ix.expand') : t('ix.minimize')}
                title={minimized ? t('ix.expand') : t('ix.minimize')}
                onClick={() => setMinimized((value) => !value)}
              >
                {minimized ? <IconChevronUpOutlineRegular /> : <IconChevronDownOutlineRegular />}
              </button>
            ) : null}
            <button
              type="button"
              className="magica-ix-icon"
              aria-label={t('ix.cancel')}
              title={t('ix.cancel')}
              disabled={busy !== null}
              onClick={() => void cancel()}
            >
              <IconCloseOutlineRegular />
            </button>
          </div>
        </header>

        {minimized ? null : (
          <>
            <div className="magica-ix-body">
              {question.detail === undefined ? null : (
                <div className="magica-ix-detail">
                  <MarkdownText text={question.detail} labels={labels} />
                </div>
              )}
              <div
                className="magica-ix-options"
                // Screen-reader operable: multi-select is a group, single-select is a radiogroup (A-269)
                role={question.multiSelect === true ? 'group' : 'radiogroup'}
                aria-label={question.question}
              >
                {(question.options ?? []).map((option, at) => {
                  const on = draft.selected.includes(option.label)
                  // Plan review: `intent.approve` identifies which option is "approve" (matched by name, not inferred by order)
                  const approves = question.intent?.kind === 'plan-review' && question.intent.approve === option.label
                  // The recommended marker is written into the label (host convention): split it out for rendering, and still answer with the **clean label**
                  const parsed = parseRecommended(option.label)
                  const recommended = approves || parsed.recommended
                  return (
                    <button
                      key={option.label}
                      type="button"
                      role={question.multiSelect === true ? 'checkbox' : 'radio'}
                      aria-checked={on}
                      className={[
                        'magica-ix-option',
                        on && question.multiSelect !== true ? 'magica-ix-optionSelected' : '',
                      ].filter(Boolean).join(' ')}
                      disabled={busy !== null}
                      onClick={() => toggle(option.label)}
                    >
                      {question.multiSelect === true ? (
                        <span
                          className={on ? 'magica-ix-checkbox magica-ix-checkboxChecked' : 'magica-ix-checkbox'}
                          aria-hidden="true"
                        >
                          {on ? <IconCheckOutlineRegular size={12} /> : null}
                        </span>
                      ) : <span className="magica-ix-number">{at + 1}</span>}
                      <span className="magica-ix-optionCopy">
                        <span className="magica-ix-optionLine">
                          <span className="magica-ix-optionLabel">{parsed.clean}</span>
                          {recommended ? <span className="magica-ix-badge">{t('ix.recommended')}</span> : null}
                          {option.description === undefined ? null : (
                            <span className="magica-ix-description">{option.description}</span>
                          )}
                        </span>
                      </span>
                    </button>
                  )
                })}
                {hasOptions ? (
                  <div
                    className={[
                      'magica-ix-customrow',
                      draft.custom !== '' ? 'magica-ix-customrow-active' : '',
                      question.multiSelect !== true && draft.selected.length > 0 ? 'magica-ix-customrow-yielded' : '',
                    ].filter(Boolean).join(' ')}
                  >
                    {question.multiSelect === true ? (
                      <span
                        className={draft.custom !== '' ? 'magica-ix-checkbox magica-ix-checkboxChecked' : 'magica-ix-checkbox'}
                        aria-hidden="true"
                      >
                        {draft.custom === '' ? null : <IconCheckOutlineRegular size={12} />}
                      </span>
                    ) : (
                      <span className="magica-ix-number" aria-hidden="true">
                        <IconEditOutlineRegular size={12} />
                      </span>
                    )}
                    <AnswerField
                      block={false}
                      value={draft.custom}
                      placeholder={t('ix.custom')}
                      disabled={busy !== null}
                      onChange={(event) => {
                        patch({ custom: event.target.value, skipped: false })
                        if (question.multiSelect !== true) patch({ selected: [] })
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter' || event.shiftKey) return
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return
                        event.preventDefault()
                        void advance()
                      }}
                    />
                  </div>
                ) : (
                  <AnswerField
                    block
                    value={draft.custom}
                    placeholder={t('ix.custom')}
                    disabled={busy !== null}
                    onChange={(event) => {
                      patch({ custom: event.target.value, skipped: false })
                      if (question.multiSelect !== true) patch({ selected: [] })
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' || event.shiftKey) return
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return
                      event.preventDefault()
                      void advance()
                    }}
                  />
                )}
              </div>
            </div>

            <footer className="magica-ix-footer">
              <div className="magica-ix-pager">
                <button
                  type="button"
                  className="magica-ix-icon"
                  aria-label={t('ix.prev')}
                  disabled={index === 0 || busy !== null}
                  onClick={() => setIndex((at) => Math.max(0, at - 1))}
                >
                  <IconChevronLeftOutlineRegular />
                </button>
                <span className="magica-ix-progress">
                  {t('ix.progress', { current: String(index + 1), total: String(total) })}
                </span>
                <button
                  type="button"
                  className="magica-ix-icon"
                  aria-label={t('ix.next')}
                  disabled={isLast || busy !== null}
                  onClick={() => setIndex((at) => Math.min(total - 1, at + 1))}
                >
                  <IconChevronRightOutlineRegular />
                </button>
              </div>
              <div className="magica-ix-feedback" role="status">{error === null ? null : error}</div>
              <div className="magica-ix-footerActions">
                <Button variant="outline" disabled={busy !== null} onClick={skip}>
                  {t('ix.skip')}
                </Button>
                <Button
                  variant="primary"
                  // The last question (submit) **must not** be disabled just because "the current question is unanswered":
                  // the whole-group validation has to be clickable so it can jump to the missing question and show a hint (D2);
                  // intermediate questions still require an answer before proceeding.
                  disabled={busy !== null || (!isLast && !hasAnswer(draft, question))}
                  onClick={() => void advance()}
                >
                  {busy === 'answer' ? t('ix.submitting') : isLast ? t('ix.submit') : t('ix.next')}
                </Button>
              </div>
            </footer>
          </>
        )}
      </section>
  )
  // `plain`: render the bare card only; the overlay shell is left to the host (D5; official cards are embedded in the composer this way)
  return takeover ? <div className="magica-ix-frame">{card}</div> : card
}

interface ApprovalFlowProps {
  view: PendingInteractionRecord
  t: InteractionTranslate
  actions: InteractionActions
  onAnswered?: () => void
}

function ApprovalFlow({ view, t, actions, onAnswered, takeover = true }: ApprovalFlowProps & { takeover?: boolean }): React.ReactElement {
  // Three-state busy (D4): only the answer state shows "submitting…"; the cancel state must not
  const [busy, setBusy] = useState<'answer' | 'cancel' | null>(null)
  const [error, setError] = useState<string | null>(null)

  const toolName = view.kind === 'approval' ? view.toolName : ''
  const reason = view.kind === 'approval' ? view.reason : undefined
  const displayReason = view.kind === 'approval' ? view.displayReason : undefined
  const args = view.kind === 'approval' ? view.args : undefined

  const command = useMemo(() => {
    if (args === undefined) return ''
    try {
      const parsed = JSON.parse(args) as unknown
      return JSON.stringify(parsed, null, 2)
    } catch {
      // No longer valid JSON after truncation: show it as-is
      return args
    }
  }, [args])

  async function settle(decision: 'allowed-once' | 'rejected'): Promise<void> {
    // Same fallback as the question flow (D4): a rejection must neither become unhandled nor leave busy stuck
    setBusy('answer')
    try {
      const result = await actions.answerApproval(view, decision)
      if (!result.ok) {
        setError(result.error)
        return
      }
      onAnswered?.()
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(null)
    }
  }

  // Pick by the current UI language (a.md:788): the English UI should not show a Chinese title
  const heading = pickDisplayText(displayReason, currentLang(), reason ?? toolName)

  const card = (
      <section className="magica-ix-appr">
        <div className="magica-ix-strip">
          <span className="magica-ix-dot" />
          <span>{t('ix.approval.waiting')}</span>
          {args !== undefined && args.includes('sandbox_permissions') ? (
            <span>{t('ix.approval.escalation')}</span>
          ) : null}
        </div>
        <div className="magica-ix-apprbody" aria-label={t('ix.approval.detailAria')}>
          <h3 className="magica-ix-headline">{heading}</h3>
          {command === '' ? null : <pre className="magica-ix-command">{command}</pre>}
        </div>
        <div className="magica-ix-appractions">
          <Button variant="outline" className="magica-ix-reject" disabled={busy !== null} onClick={() => void settle('rejected')}>
            {t('ix.approval.reject')}
          </Button>
          <Button variant="primary" disabled={busy !== null} onClick={() => void settle('allowed-once')}>
            {t('ix.approval.allow')}
          </Button>
        </div>
        {error === null ? null : <div className="magica-ix-feedback" role="alert">{error}</div>}
      </section>
  )
  return takeover ? <div className="magica-ix-apprroot">{card}</div> : card
}

/**
 * The card for one pending interaction.
 *
 *  + 'variant' + @ is a real parameter (D5): + 'takeover' + @ (default) = takeover form, with its own overlay shell
 * and collapse button; + 'plain' + @ = bare card, left to the host to wrap (official cards are embedded in the
 * composer this way).
 */
export function InteractionCard({
  view,
  t,
  actions,
  variant = 'takeover',
  onAnswered,
}: InteractionCardProps): React.ReactElement {
  const takeover = variant !== 'plain'
  if (view.kind === 'approval') {
    return <ApprovalFlow view={view} t={t} actions={actions} onAnswered={onAnswered} takeover={takeover} />
  }
  return (
    <QuestionFlow
      view={view}
      questions={view.questions}
      t={t}
      actions={actions}
      onAnswered={onAnswered}
      takeover={takeover}
    />
  )
}
