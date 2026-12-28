/**
 * AES-256-GCM 加解密（Node 原生 crypto，无第三方依赖）。
 *
 * 主密钥优先级：
 *   1. 环境变量 SECRET_KEY（推荐：显式固定，多实例一致）
 *   2. Redis 里的 `yp:secret`（自动生成并持久化）
 *   3. 临时派生（仅当 Redis 不可用时，附带告警）
 *
 * 密文格式：`enc:v1:<base64(iv)>:<base64(tag)>:<base64(data)>`
 * 与 PHP 版保持同样的前缀语义，便于将来两套部署互相迁移数据。
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { useStore } from './store'

const PREFIX = 'enc:v1:'
const ALGO = 'aes-256-gcm'

let cachedKey: Buffer | null = null

/** 读取或生成主密钥（32 字节） */
export async function masterKey(): Promise<Buffer> {
  if (cachedKey) return cachedKey

  const fromEnv = process.env.SECRET_KEY || ''
  if (fromEnv) {
    cachedKey = normalizeKey(fromEnv)
    return cachedKey
  }

  const s = useStore()
  let stored = await s.get('yp:secret')
  if (!stored) {
    stored = randomBytes(32).toString('base64')
    await s.set('yp:secret', stored)
  }
  cachedKey = normalizeKey(stored)
  return cachedKey
}

/** 把任意长度的输入规整成 32 字节密钥 */
function normalizeKey(raw: string): Buffer {
  // 已是 32 字节 base64 → 直接用
  const decoded = Buffer.from(raw, 'base64')
  if (decoded.length === 32) return decoded
  // 否则按 sha256 派生，容忍任意长度输入
  return createHash('sha256').update(raw, 'utf8').digest()
}

/** 加密明文，返回带前缀的密文；空串原样返回 */
export async function encrypt(plain: string): Promise<string> {
  if (!plain) return ''
  const key = await masterKey()
  const iv = randomBytes(12)
  const cipher = createCipheriv(ALGO, key, iv)
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return PREFIX + [iv.toString('base64'), tag.toString('base64'), enc.toString('base64')].join(':')
}

/** 解密；非本格式或解密失败时原样返回（兼容历史明文数据） */
export async function decrypt(payload: string): Promise<string> {
  if (!payload) return ''
  if (!payload.startsWith(PREFIX)) return payload
  try {
    const [ivB64, tagB64, dataB64] = payload.slice(PREFIX.length).split(':')
    if (!ivB64 || !tagB64 || dataB64 === undefined) return payload
    const key = await masterKey()
    const decipher = createDecipheriv(ALGO, key, Buffer.from(ivB64, 'base64'))
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
    const out = Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()])
    return out.toString('utf8')
  } catch {
    // 主密钥变更或数据损坏：返回空串而非密文，避免把乱码当凭证用
    return ''
  }
}

/** 随机 token（hex） */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('hex')
}

/** 可读密钥（分组，便于发放与抄写） */
export function readableKey(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  const bytes = randomBytes(24)
  let out = ''
  for (let i = 0; i < 24; i++) {
    out += alphabet[bytes[i]! % alphabet.length]
    if (i % 6 === 5 && i < 23) out += '-'
  }
  return out
}

/** 常量时间比较，避免时序侧信道 */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

/** sha256 hex */
export function sha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}
