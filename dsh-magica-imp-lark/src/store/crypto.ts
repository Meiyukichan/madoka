/**
 * Field-level encryption: AES-256-GCM, encrypting only the secret field, not the whole file.
 *
 * The key is stored at `<root>/lark.key` (32 random bytes, file permissions tightened as far as possible); override with `LARK_KEY_PATH`.
 *
 * @module dsh-magica-imp-lark/store/crypto
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface EncryptedValue {
  readonly v: 1
  readonly iv: string
  readonly tag: string
  readonly data: string
}

export function readOrCreateKey(root: string): Buffer {
  const path = process.env['LARK_KEY_PATH'] ?? join(root, 'lark.key')
  if (existsSync(path)) {
    const key = Buffer.from(readFileSync(path, 'utf8').trim(), 'base64')
    if (key.length === 32) return key
  }
  const key = randomBytes(32)
  writeFileSync(path, key.toString('base64'), { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(path, 0o600)
  } catch {
    // Can be ignored on Windows
  }
  return key
}

export function encryptField(plain: string, key: Buffer): EncryptedValue {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return {
    v: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  }
}

export function decryptField(value: EncryptedValue, key: Buffer): string {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(value.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(value.tag, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(value.data, 'base64')), decipher.final()]).toString('utf8')
}
