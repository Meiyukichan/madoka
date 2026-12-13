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
 * 拆解前缀里的身份：`id` 是唯一的身份键（`union_id` / 账号），`name` 只用于展示。
 *
 * @param body - 评论正文。
 * @returns `{ id, name? }`；两者都空时 undefined。
 */
export function speakerPartsOf(body: string): { id: string; name?: string } | undefined {
  const match = SPEAKER_PREFIX.exec(body)
  if (match === null) return undefined
  const id = match[1]?.trim() ?? ''
  const name = (match[2] ?? match[3] ?? '').trim()
  if (id === '' && name === '') return undefined
  return { id, ...(name === '' ? {} : { name }) }
}

/**
 * The speaker name from a comment body.
 *
 * @param body - Comment body, possibly starting with `[id (Name) HH:mm]`.
 * @returns The name from the prefix, else the id, else undefined when the body has no such prefix.
 */
export function speakerOf(body: string): string | undefined {
  const parts = speakerPartsOf(body)
  if (parts === undefined) return undefined
  if (parts.name !== undefined) return parts.name
  return parts.id === '' ? undefined : parts.id
}

/**
 * `<comment author="…">` 的值：`姓名 身份` / 身份 / 姓名，前缀缺失时退回云端账号。
 *
 * 为什么两个都给：同名的人无法区分，而身份键是唯一的；只给身份不好读，只给姓名模型
 * 又没法核对身份 —— 两个都给，既能读又能对。
 *
 * @param body - 评论正文。
 * @param account - 云端记录的 `author`（登录账号）。
 * @returns 要渲染的作者；全都拿不到时 undefined。
 */
export function authorOf(body: string, account: string | undefined): string | undefined {
  const parts = speakerPartsOf(body)
  if (parts !== undefined) {
    const { id, name } = parts
    if (name !== undefined && name !== id) return id === '' ? name : `${name} ${id}`
    if (name !== undefined) return name
    if (id !== '') return id
  }
  const trimmed = account?.trim() ?? ''
  return trimmed === '' ? undefined : trimmed
}
