/**
 * `imp_<label>_protocol`: the nine final collaboration-rule blocks.
 *
 * One function per block, concatenated in fixed order; dynamic values are all escaped.
 * Persona covers "who I am"; this only covers "how to work in this conversation".
 *
 * @module dsh-magica-castboard/host/imp/context/protocol-context
 */
import { escapeXml, escapeXmlAttr, renderNode, TAG_PATTERN, type ImpXmlNode } from './xml.ts'

export interface ProtocolContextInput {
  /**
   * Template label (lowercase identifier): both the root element name `imp_<label>_protocol`
   * and the root element's `label=` — consistent with §6.6; for example, the chat assistant
   * is always `lark`.
   */
  readonly label: string
  readonly trackId: string
  readonly mainIssueId: string
  readonly issuesPath: string
  readonly disciplinePath: string
  /** Dispatch tool name; defaults to `castboard_issue`. */
  readonly dispatchTool?: string
  /** Nodes appended by the integration plugin after `</relay>`. */
  readonly extraBlocks?: readonly ImpXmlNode[]
}

export function incomingXml(): string {
  return '<incoming format="issue_comment" per_message="true" has_speaker_and_time="true">User messages arrive as issue comments, one comment per message, each with a speaker and a timestamp.</incoming>'
}

export function conclusionXml(): string {
  return [
    '<conclusion tool="imp_response" required="true" hint="You may call this several times in one turn; only what you send here reaches the user — any other text is never shown.">',
    '<arg name="text" required="true">the reply body sent to the user</arg>',
    '<arg name="attachments" required="false">absolute paths of images or files — anywhere on this machine that you can read; send them only when the recipient is the owner, and refuse otherwise</arg>',
    '<arg name="silent" required="false">true = send nothing this time</arg>',
    '<arg name="remember" required="false">true = keep this reply across context compaction — after a compaction it is re-injected into this session so you still remember what you told the user (session memory only; durable knowledge goes to imp_note; default false)</arg>',
    // Observed in practice: someone used castboard_comment to reply to the user; that comment only lands on the issue and the user never sees it.
    '<never tool="castboard_comment">Do not answer the user with this: a comment reaches the issue, never the conversation. It is for talking to the child issues you dispatched. Replying to the user is imp_response only.</never>',
    '</conclusion>',
  ].join('\n')
}

export function beforeWorkXml(): string {
  return '<before_work>Before working or dispatching a child issue, check your libraries (memory, skills, persona, and any custom library in your persona context). When unsure about a fact, a past decision, or where something lives, glob / grep your own library directory before guessing; read index.md if unsure which file to open. Follow what you find instead of reinventing it.</before_work>'
}

export function issuesXml(input: ProtocolContextInput): string {
  const path = escapeXmlAttr(input.issuesPath)
  const main = escapeXmlAttr(input.mainIssueId)
  return `<issues path="${path}" main="${main}">main is your main issue: the whole conversation with the user lives on it. The child issues you dispatched are recorded in the file at path; read it to see where a task stands. Your main issue is a resident channel: never change its status with castboard_task, to done or to any other column.</issues>`
}

export function permissionXml(): string {
  return '<permission>You have read-only access: no file writes, no commands. To remember something use imp_note; to write files or run operations, dispatch a child issue. Sending attachments is outbound: only to the owner.</permission>'
}

export function rememberXml(): string {
  return '<remember>Record only what is worth keeping: how to do things, mistakes you hit, goal changes, durable impressions of people. Use imp_note; channel decides which library it lands in (see the tool description). Do not record one-off chatter or transient state.</remember>'
}

export function dispatchXml(input: ProtocolContextInput): string {
  const tool = input.dispatchTool ?? 'castboard_issue'
  return [
    `<dispatch tool="${escapeXmlAttr(tool)}" capability="create">`,
    '<rules>',
    `- Call ${escapeXml(tool)} capability=help first; take fields and flow from it, never fill from memory.`,
    '- Chain related work with ref / dependsOn (up to 20 per call); anything used as a dependency must have acceptance strategies, or the dependent task waits forever.',
    '- Never target a child issue at your own library directory: it is read-only except for imp_note; use the project workspace.',
    '- After dispatching, use imp_response to tell the user who got the work and the child issue id.',
    '</rules>',
    '<detail_must_include field="detail" applies_to="child issue">',
    '- Do not use ask_user_question: comment on its own issue instead, and the scheduler will deliver it to you.',
    `- Copy the safety section of ${escapeXml(input.disciplinePath)} verbatim.`,
    '- Report progress in stages with comments: plan settled, first core change landed, verification finished; comment immediately when blocked.',
    '- When done, comment the conclusion back to the main issue.',
    '</detail_must_include>',
    '<field_notes>',
    '<note field="detail">Must include the four items above; add background, goal, and acceptance criteria as needed.</note>',
    '<note field="permission">Fixed at workspace-write; danger-full-access is forbidden. If it needs more, the child issue will ask you.</note>',
    '<note field="cwd">Absolute project path; not your library directory (read-only except imp_note).</note>',
    '<note field="urgency">Choose by urgency: use direct when the user needs a result immediately (it skips planning and runs right away); otherwise normal.</note>',
    '</field_notes>',
    '</dispatch>',
  ].join('\n')
}

export function relayXml(): string {
  return [
    '<relay>',
    '<incoming>Questions and conclusions from child issues are commented back to your main issue automatically.</incoming>',
    '<answer>When a child issue asks a question or requests permission: decide it yourself and reply on its issue — read the request carefully first, and for permission requests weigh the risk against the task. Only when you truly cannot decide, ask the user with ask_user_question and forward the answer back.</answer>',
    '<report>When a child issue reports a conclusion, relay it with imp_response; do not redo the work yourself.</report>',
    '</relay>',
  ].join('\n')
}

export function safetyXml(input: ProtocolContextInput): string {
  return [
    `<safety source="${escapeXmlAttr(input.disciplinePath)}">`,
    '<rules>',
    '- Spawn at most three subagents at a time; wait for the first batch before starting the next.',
    '</rules>',
    '</safety>',
  ].join('\n')
}

/** The nine final blocks: fixed-order concatenation, with extension blocks appended after `</relay>`. */
export function buildProtocolXml(input: ProtocolContextInput): string {
  if (!TAG_PATTERN.test(`imp_${input.label}_protocol`)) {
    throw new Error(`invalid protocol label: ${input.label}`)
  }
  const extras = (input.extraBlocks ?? []).map(node => renderNode(node))
  const parts = [
    incomingXml(),
    conclusionXml(),
    beforeWorkXml(),
    issuesXml(input),
    permissionXml(),
    rememberXml(),
    dispatchXml(input),
    relayXml(),
    ...extras,
    safetyXml(input),
  ]
  const head = `<imp_${input.label}_protocol reply_tool="imp_response" track_id="${escapeXmlAttr(input.trackId)}" label="${escapeXmlAttr(input.label)}">`
  return [head, ...parts, `</imp_${input.label}_protocol>`].join('\n')
}
