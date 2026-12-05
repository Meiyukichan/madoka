/**
 * The speaker prefix of a comment body: `[id (Name) HH:mm]`.
 *
 * Why it exists: the shared library's `author` is the login account (the bridge's own
 * identity) and the API rejects a custom author, so the real speaker can only be
 * recorded in the body prefix. When rendering `<comment author="…">` the name from the
 * prefix wins, then the id, then the cloud account.
 *
 * The id is the identity key (a `union_id`); the name is display only.
 *
 * @module dsh-magica-castboard/host/context/speaker
 */

/**
 * Accepted prefixes: `[id (Name) HH:mm]` (current), `[id Name HH:mm]` and `[id HH:mm]`
 * (older comments already stored in session history).
 */
const SPEAKER_PREFIX = /^\[([^\]\s]+)(?:\s+(?:\(([^\]]*?)\)|([^\]\s][^\]]*?)))?\s+(\d{1,2}:\d{2})\]\s*/

/**
 * The speaker name from a comment body.
 *
 * @param body - Comment body, possibly starting with `[id (Name) HH:mm]`.
 * @returns The name from the prefix, else the id, else undefined when the body has no such prefix.
 */
export function speakerOf(body: string): string | undefined {
  const match = SPEAKER_PREFIX.exec(body)
  if (match === null) return undefined
  const id = match[1]?.trim() ?? ''
  const name = (match[2] ?? match[3] ?? '').trim()
  if (name !== '') return name
  return id === '' ? undefined : id
}

/**
 * `<comment author="…">` 的值：前缀里的发言人优先，其次云端账号。
 *
 * @param body - 评论正文。
 * @param account - 云端记录的 `author`（登录账号）。
 * @returns 要渲染的作者名；两者都没有时 undefined。
 */
export function authorOf(body: string, account: string | undefined): string | undefined {
  const speaker = speakerOf(body)
  if (speaker !== undefined) return speaker
  return account === undefined || account === '' ? undefined : account
}
