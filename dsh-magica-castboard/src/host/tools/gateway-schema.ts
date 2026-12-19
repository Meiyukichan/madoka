/**
 * Full capability schemas for the four castboard gateways.
 *
 * The gateways are registered as raw `ToolDefinition`s because their parameter root is a
 * `oneOf` keyed by `capability`; `defineTool` fixes the root to a flat object and cannot
 * express that. The cost is that DSH does not validate these arguments (only `defineTool`
 * validates, before calling `execute`): each capability's handler is itself a `defineTool`
 * and validates the arguments it receives, while the gateway only normalises their shape
 * (see `coerceArgs`).
 *
 * @module dsh-magica-castboard/host/tools/gateway-schema
 */

type Schema = Record<string, unknown>

const string = (description: string): Schema => ({ type: 'string', description })
/**
 * Boolean or integer parameter that also accepts its string form.
 *
 * Models sometimes write `"true"` or `"20"` instead of `true` or `20`; `coerceScalarArg`
 * in the gateway converts them. The string form is declared here so the schema describes
 * what the gateway actually accepts.
 *
 * Booleans are exact (`"true"` / `"false"`, any case). An integer cannot be constrained
 * to digits here because DSH's schema subset has `enum` but no `pattern`, so any string
 * passes the schema and an unrecognised one is left for the handler to reject.
 */
const boolean = (description: string): Schema => ({
  oneOf: [
    { type: 'boolean', description },
    { type: 'string', enum: ['true', 'false', 'True', 'False', 'TRUE', 'FALSE'], description: 'Fallback only: the same value as a string.' },
  ],
})
const integer = (description: string): Schema => ({ oneOf: [{ type: 'integer', description }, string('Fallback only: the same value as a string.')] })
/**
 * Array parameter that also accepts its JSON-encoded string form.
 *
 * Some models emit an array argument as one JSON string (`answers: "[{…}]"`). The schema
 * admits the string form and the gateway parses it (see `coerceArgs`), then the handler
 * validates the real array as usual.
 *
 * Every array argument goes through this helper (or `stringArray`), so no array field has
 * to be listed by hand.
 */
const stringArray = (description: string, itemDescription: string): Schema =>
  arrayOrJsonString(string(itemDescription), description)
const capability = (name: string, description: string): Schema => ({ type: 'string', enum: [name], description })
const branch = (
  name: string,
  description: string,
  properties: Record<string, Schema>,
  required: readonly string[] = [],
): Schema => ({
  type: 'object',
  required: ['capability', ...required],
  additionalProperties: false,
  properties: { capability: capability(name, description), ...properties },
})
/**
 * One gateway schema: a `type: 'object'` root over the per-capability `oneOf` branches.
 *
 * The `type` is not decoration. OpenAI function calling requires
 * `tools[].function.parameters` to be a JSON Schema of `type: "object"`, and strict backends
 * (the internal model gateway) reject the whole request — every turn — without it: a bare
 * `oneOf` root has no `type`, so the tool list itself is refused with 400.
 *
 * Keeping the branches alongside it is safe: `type` + `oneOf` is valid JSON Schema, and a
 * gateway's parameters never go through DSH's author-spec subset check
 * (`assertSupportedJsonSchema` forbids the combination) — `tools.register()` validates only
 * `output.schema`, and a raw tool's parameters are not validated before `execute` either.
 * `validateJsonSchemaValue` handles `type` + `oneOf` correctly, so branch-level `required`
 * and the `capability` enums still apply wherever that validator runs.
 */
const tool = (branches: readonly Schema[]): Schema => ({ type: 'object', oneOf: [...branches] })
/**
 * Array parameter of any item type that also accepts its JSON-encoded string form.
 * See `stringArray` for why.
 */
const arrayOrJsonString = (itemSchema: Schema, description: string): Schema => ({
  // The description sits on the field itself, not inside a branch, so a reader of the
  // property sees the guidance (limits, what to pass) without descending into `oneOf`.
  description,
  oneOf: [
    { type: 'array', items: itemSchema },
    // The fallback description says "only" so the model does not take the string form as preferred.
    { type: 'string', description: 'Fallback only: the same array encoded as a JSON string; pass the array itself.' },
  ],
})

const TASK_STATUSES = ['todo', 'in_progress', 'in_review', 'done', 'canceled', 'archived', 'abandoned']
const URGENCIES = ['runtime', 'direct', 'urgent', 'normal', 'relaxed']
const PERMISSIONS = ['read-only', 'workspace-write', 'danger-full-access']

export const CASTBOARD_TASK_DESCRIPTION = [
  "Manage a castboard task's execution lifecycle.",
  '',
  'Capabilities:',
  '- list: list task summaries with optional project/status/urgency filters.',
  '- get: read one task, its checklist, execution history, and issueId.',
  '- move: move a task through its state machine; todo→in_progress claims it.',
  '- report: submit the execution report for the task bound to the current execution session.',
  '- checklist: add, replace, check, or uncheck acceptance checklist items.',
  '',
  'Tasks are created by issue conversion; this tool does not create or edit task metadata.',
].join('\n')

export const CASTBOARD_ISSUE_DESCRIPTION = [
  'Manage castboard issues.',
  '',
  'Capabilities:',
  '- help: inject the issue-creation guidance; call before create.',
  '- create: create 1..20 issues for other people / dsh instances.',
  '- state: read one issue record and its materialized attachments.',
  '- links: inspect the issue ↔ task ↔ session link and unread comment state.',
  '- interactions: list open (or recent closed) approvals / questions for an issue.',
  '- answer_interaction: answer a pending approval / question.',
  '- convert: turn one accepted/routing issue into a task.',
].join('\n')

export const CASTBOARD_TEAMWORK_DESCRIPTION = [
  'Query castboard teamwork targets.',
  '',
  'Capabilities:',
  '- groups: list the projects/groups the current user belongs to.',
  '- group_members: list permission-filtered members of one project.',
  "- devices: list one account's online dsh devices. Pass userId (or account); omit only for the local user.",
  '- workspaces: read project indexes or one workspace portrait.',
].join('\n')

export const CASTBOARD_COMMENT_DESCRIPTION = [
  'Issue-level discussion for castboard.',
  '',
  'Capabilities:',
  '- get: read recent comments on one issue.',
  '- add: add a comment to one issue and notify the opposite side. A session is never echoed its own comment.',
].join('\n')

export const CASTBOARD_TASK_SCHEMA = tool([
  branch('list', 'List task summaries.', {
    workspaceId: string('Filter by DSH workspace id.'),
    status: { type: 'string', enum: TASK_STATUSES, description: 'Filter by exact task status.' },
    urgency: { type: 'string', enum: URGENCIES, description: 'Filter by urgency.' },
    includeTrashed: boolean('Include soft-deleted cards. Default false.'),
  }),
  branch('get', 'Read one task with its checklist, execution history, and issueId.', {
    taskId: string('Task id from the board (t-…).'),
  }, ['taskId']),
  branch('move', 'Move a task through its state machine; todo→in_progress claims it.', {
    taskId: string('Task id.'),
    status: {
      type: 'string',
      enum: TASK_STATUSES,
      description: 'Target status. done and abandoned remain user-only actions.',
    },
    archiveSessions: boolean('When moving to archived, also archive associated execution sessions. Default false.'),
  }, ['taskId', 'status']),
  branch('report', 'Submit the execution report for the task bound to the current execution session.', {
    summary: string('What was done, 1..2000 characters.'),
    changedFiles: arrayOrJsonString(
      string('Changed file path, absolute or relative to the task cwd.'),
      'Changed files, at most 50 entries. Pass a JSON array, not a stringified one.',
    ),
    checks: arrayOrJsonString(
      string('Verification command or check and its outcome.'),
      'How the work was verified, at most 50 entries. Pass a JSON array, not a stringified one.',
    ),
    artifacts: arrayOrJsonString(
      string('Artifact file path, absolute or relative to the task cwd.'),
      'Artifact file paths worth reviewing: build outputs, screenshots, generated documents. At most 30 entries. Pass a JSON array, not a stringified one.',
    ),
    risk: string('Known remaining risks or follow-ups, at most 2000 characters.'),
  }, ['summary']),
  branch('checklist', 'Add, replace, check, or uncheck acceptance checklist items.', {
    taskId: string('Task id.'),
    action: {
      type: 'string',
      enum: ['add', 'append', 'replace', 'check', 'uncheck'],
      description: 'Checklist operation.',
    },
    items: arrayOrJsonString({
      oneOf: [
        string('Checklist item text.'),
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: string('Existing item id to keep.'),
            text: string('What must hold for this item.'),
            checked: boolean('Whether it is already checked.'),
            note: string('Evidence recorded with the check.'),
          },
        },
      ],
    }, 'Item texts or full item snapshots for add/append/replace. At most 30 items.'),
    itemId: string('Checklist item id for check/uncheck.'),
    note: string('Evidence note recorded with check, at most 400 characters.'),
  }, ['taskId', 'action']),
])

export const CASTBOARD_ISSUE_SCHEMA = tool([
  branch('help', 'Load the issue-creation guidance into the current session.', {}),
  branch('create', 'Create issues in the shared library. Call help first.', {
    issues: arrayOrJsonString({
      type: 'object',
        required: ['projectId', 'title', 'detail', 'assignee', 'assigneeInstance'],
        additionalProperties: false,
        properties: {
          projectId: integer('Project id from teamwork.groups.'),
          title: string('Issue title, 1..200 characters.'),
          detail: string('Full requirement: what to do and the acceptance criteria.'),
          assignee: string('Responsible account; exactly one person per issue.'),
          assigneeInstance: string('Target instance ip:port from teamwork.devices.'),
          assignerMeta: {
            type: 'object',
            additionalProperties: true,
            properties: {
              cron: string('Five-field cron. When set, the issue is planned on that schedule instead of at once.'),
              checklist: stringArray(
                'Acceptance checklist as plain texts, at most 30. Becomes the task checklist on convert.',
                'One acceptance item as plain text.',
              ),
              acceptanceStrategies: arrayOrJsonString({
                type: 'object',
                additionalProperties: false,
                properties: {
                  title: string('Strategy title.'),
                  type: {
                    type: 'string',
                    enum: ['issue', 'close'],
                    description: 'issue = acceptance creates a new issue; close = acceptance closes the task.',
                  },
                  description: string('Decision criteria.'),
                },
              }, 'Full inline acceptance strategies; the host mints each id from type + title.'),
            },
            description: 'Planning metadata. cron schedules the issue, checklist becomes the task checklist, '
              + 'acceptanceStrategies are carried to the task; other registered keys pass through unchanged.',
          },
          cwd: string('Absolute project path on the target machine. Omit to let the assignee choose.'),
          urgency: { type: 'string', enum: URGENCIES, description: 'Defaults to normal.' },
          permission: { type: 'string', enum: PERMISSIONS, description: 'Defaults to workspace-write.' },
          source: string('Defaults to dsh. External codes such as im must already exist in the source dictionary; self is normalized to dsh.'),
          attachments: stringArray('Input files handed to the assignee; absolute paths only.', 'Absolute local file path.'),
          ref: string('Short alias for this issue inside the batch.'),
          dependsOn: stringArray('Issues that must finish before this issue may enter planning.', 'A ref from this batch or an existing issue UUID.'),
        },
    }, 'Issues to create, 1..20 per call. Pass a JSON array of objects; the array form is preferred over a JSON string.'),
    taskId: string('Optional assigner task id; usually inferred from the calling session.'),
  }, ['issues']),
  branch('state', 'Read one issue record and its materialized issue attachments.', {
    issueId: string('Issue UUID.'),
  }, ['issueId']),
  branch('links', 'Inspect the issue ↔ task ↔ session link. Provide at least one id.', {
    issueId: string('Issue id.'),
    taskId: string("Task id; resolved through the task's issueId."),
    sessionId: string('Session id; scans both session columns.'),
  }),
  branch('interactions', 'List open and recent interactions for one issue.', {
    issueId: string('Issue UUID.'),
    includeClosed: boolean('Include completed interactions. Default false.'),
    limit: integer('Max recent interactions to return, 1..100. Default 20.'),
  }, ['issueId']),
  branch('answer_interaction', 'Answer a pending approval or question.', {
    issueId: string('Issue UUID.'),
    interactionId: string('Interaction id from the injected <interaction>.'),
    decision: {
      type: 'string',
      enum: ['allowed-once', 'rejected'],
      description: 'Required for an approval. allowed-once grants this one request; rejected refuses it. '
        + 'This is the answer to the approval, not a sandbox mode.',
    },
    // Models sometimes put that answer in a field named `permission`, because other
    // capabilities have a `permission` argument. Admit it here and let the gateway
    // rename it to `decision`; otherwise validation rejects the call before the rename.
    permission: {
      type: 'string',
      enum: ['allowed-once', 'rejected'],
      description: 'Fallback only: the same as decision. Prefer decision.',
    },
    answers: arrayOrJsonString({
      type: 'object',
      additionalProperties: false,
      properties: {
        questionId: string('Question id.'),
        selected: stringArray('Selected option labels.', 'Option label.'),
        custom: string('Free-text answer.'),
      },
      required: ['questionId'],
    }, 'Question answers; one per question id.'),
    note: string('Optional note for approval.'),
  }, ['issueId', 'interactionId']),
  branch('convert', 'Convert one accepted or routing issue into a task.', {
    issueId: string('Issue UUID; must be accepted or routing.'),
    title: string('Task title; keep it identical to the issue title.'),
    detail: string('Task body; keep it identical to the issue detail.'),
    cwd: string('Absolute project path on the target machine.'),
    urgency: { type: 'string', enum: URGENCIES, description: 'Omit to inherit the issue urgency.' },
    permission: { type: 'string', enum: PERMISSIONS, description: 'Omit to inherit the issue permission.' },
    agent: string('Executor alias (dsh / claude / codex). Omit to inherit issue.assignerMeta.agent; unknown aliases fall back to dsh at execution time.'),
    reference: {
      type: 'object',
      additionalProperties: false,
      description: 'Notes for the executor.',
      properties: {
        dag: string('Execution DAG code; omit for simple work.'),
        proposal: string('Recommended plan, extra context, and caveats.'),
      },
    },
    checklist: arrayOrJsonString({
      oneOf: [
        string('Checklist text.'),
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: string('Optional item id.'),
            text: string('What counts as accepted.'),
            checked: boolean('Usually omitted (false).'),
          },
        },
      ],
    }, 'Acceptance checklist. Omit to inherit issue.assignerMeta.checklist; [] clears it.'),
    cron: string('Five-field cron. Omit to inherit issue.assignerMeta.cron; empty string forces queue.'),
    acceptanceStrategies: arrayOrJsonString({
      type: 'object',
      additionalProperties: false,
      properties: {
        title: string('Strategy title.'),
        type: {
          type: 'string',
          enum: ['issue', 'close'],
          description: 'issue = acceptance creates a new issue; close = acceptance closes the task.',
        },
        description: string('Decision criteria.'),
      },
    }, 'Omit to inherit issue.assignerMeta.acceptanceStrategies; [] clears them.'),
    tags: stringArray("Omit to inherit the issue's tags.", 'Classification tag.'),
  }, ['issueId', 'title', 'detail', 'cwd']),
])

export const CASTBOARD_TEAMWORK_SCHEMA = tool([
  branch('groups', 'List projects/groups the current user belongs to.', {}),
  branch('group_members', 'List permission-filtered members of one project.', {
    projectId: {
      oneOf: [integer('Numeric project id.'), string('Project id in string form.')],
      description: 'Project id from castboard_teamwork groups.',
    },
  }, ['projectId']),
  branch('devices', "List one account's online dsh devices.", {
    userId: string('Account whose devices to list; omit for the local user.'),
    account: string('Compatibility alias for userId.'),
  }),
  branch('workspaces', 'Read project indexes.', {
    type: { type: 'string', enum: ['index'], description: 'Read project indexes.' },
    userId: string('Account whose indexes to read; omit for the local user.'),
    instance: string('Optional ip:port filter; pass it to read one machine.'),
  }, ['type']),
  branch('workspaces', 'Read one workspace portrait.', {
    type: { type: 'string', enum: ['portal'], description: 'Read one workspace portrait.' },
    instance: string('Machine that owns the workspace, ip:port.'),
    workspaceId: string("Workspace id from that machine's index."),
    userId: string('Optional account context.'),
  }, ['type', 'instance', 'workspaceId']),
])

export const CASTBOARD_COMMENT_SCHEMA = tool([
  branch('get', 'Read recent comments on one issue.', {
    issueId: string('Issue UUID, not a task id.'),
    limit: integer('How many recent comments to return, 1..200. Default 50.'),
  }, ['issueId']),
  branch('add', 'Add a comment to one issue and notify the opposite side.', {
    issueId: string('Issue UUID, not a task id.'),
    body: string('Comment text, 1..4000 characters.'),
    role: {
      type: 'string',
      enum: ['assigner', 'assignee'],
      description: 'Comment side. Omit to infer it from the issue link and caller session.',
    },
    attachments: stringArray('Files uploaded with the comment, at most 10.', 'Local file path, absolute or relative to the issue cwd.'),
  }, ['issueId', 'body']),
])
