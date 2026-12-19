/**
 * issue subsystem entry: 5 atomic clients (core + attachment / comment / source / workspace).
 */

export { CastboardIssueApi } from './issue.js'
export { CastboardAttachmentApi, type CastboardAttachmentListInput } from './attachment.js'
export {
  CastboardCommentApi,
  CASTBOARD_COMMENT_INCREMENT_DEFAULT_LIMIT,
  CASTBOARD_COMMENT_INCREMENT_MAX_LIMIT,
} from './comment.js'
export { CastboardSourceApi } from './source.js'
export { CastboardWorkspaceApi } from './workspaces.js'
