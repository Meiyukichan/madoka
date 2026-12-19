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
 * Split the identity out of the prefix: `id` is the unique identity key (`union_id` / account),
 * while `name` is for display only.
 *
 * @param body - Comment body.
 * @returns `{ id, name? }`; undefined when both are empty.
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
 * Value of `<comment author="…">`: `name id` / id / name, falling back to the cloud account
 * when the prefix is missing.
 *
 * Both are included because names collide while the id is unique: the id alone is hard to
 * read, and the name alone gives the model no way to verify identity. Together they are
 * both readable and verifiable.
 *
 * @param body - Comment body.
 * @param account - The cloud-recorded `author` (login account).
 * @returns The author to render; undefined when nothing is available.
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
