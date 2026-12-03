/**
 * 评论正文里的「发言人」：把 `[id name HH:mm]` 这类前缀解析成给人看的名字。
 *
 * 为什么需要：共享库的 `author` 是**登录账号**（桥的身份），API 不接受自定义 author
 * （实测无论怎么传都会被覆盖成账号名）。真正的说话人只能写进正文前缀，
 * 所以在渲染 `<comment author="…">` 时优先用前缀里的名字，取不到再用 id，最后才回落到账号。
 *
 * @module dsh-magica-castboard/host/context/speaker
 */

/** `[ou_xxx Yuki 02:10]`、`[ou_xxx 02:10]`、`[Yuki 02:10]` 三类前缀。 */
const SPEAKER_PREFIX = /^\[([^\]\s]+)(?:\s+([^\]\s][^\]]*?))?\s+(\d{1,2}:\d{2})\]\s*/

/**
 * 从正文里取发言人名字。
 *
 * @param body - 评论正文（可能以 `[id name HH:mm]` 开头）。
 * @returns 前缀里的名字；没有名字时返回 id；完全不像该格式则 undefined。
 */
export function speakerOf(body: string): string | undefined {
  const match = SPEAKER_PREFIX.exec(body)
  if (match === null) return undefined
  const id = match[1]?.trim() ?? ''
  const name = match[2]?.trim() ?? ''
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
