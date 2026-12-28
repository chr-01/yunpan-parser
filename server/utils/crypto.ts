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

/**
 * 解密失败的信号。
 * ★ 必须与「值为空」严格区分：配置层据此判断「字段存在但解不开」，
 *   从而拒绝把站点重置成默认密码（否则 SECRET_KEY 一变，
 *   任何人都能用 admin123 登进后台）。
 */
export class DecryptError extends Error {
  constructor(public readonly reason: string) {
    super(reason)
    this.name = 'DecryptError'
  }
}

let cachedKey: Buffer | null = null

/** 清空主密钥缓存（仅供自测验证「换密钥后解密必须失败」） */
export function resetMasterKeyForTest(): void {
  cachedKey = null
}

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

/**
 * 解密；非本格式（明文历史数据）原样返回，格式损坏或解密失败抛 DecryptError。
 *
 * ★ 绝不把密文当明文返回：上层会把这个返回值当凭证直接使用（如 bcrypt 哈希），
 *   返回密文会让任何密码都验证失败，且日志里看不到线索。
 * ★ 也绝不静默返回空串：空串会被配置层误判为「从未设置过」，
 *   从而把敏感配置重置为默认值（管理员密码会退回 admin123，
 *   任何人都能登录后台）。所以必须抛错，由配置层决定如何处理。
 */
export async function decrypt(payload: string): Promise<string> {
  if (!payload) return ''
  // 明文（历史数据或非敏感键）：原样返回
  if (!payload.startsWith(PREFIX)) return payload

  const parts = payload.slice(PREFIX.length).split(':')
  if (parts.length !== 3) {
    throw new DecryptError(
      `密文格式损坏：期望 3 段（iv:tag:data），实际 ${parts.length} 段`
    )
  }

  const [ivB64, tagB64, dataB64] = parts as [string, string, string]
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new DecryptError('密文存在空段')
  }

  const iv = Buffer.from(ivB64, 'base64')
  const tag = Buffer.from(tagB64, 'base64')
  // AES-GCM 的 iv 为 12 字节、authTag 为 16 字节，尺寸不对说明数据已被改坏
  if (iv.length !== 12 || tag.length !== 16) {
    throw new DecryptError(
      `密文参数尺寸异常（iv=${iv.length} 字节应为 12，tag=${tag.length} 字节应为 16），数据疑似被改动`
    )
  }

  try {
    const key = await masterKey()
    const decipher = createDecipheriv(ALGO, key, iv)
    decipher.setAuthTag(tag)
    const out = Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()])
    return out.toString('utf8')
  } catch (e: any) {
    if (e instanceof DecryptError) throw e
    throw new DecryptError(
      '解密失败：主密钥已变更或数据损坏。若曾更换 SECRET_KEY，需用旧密钥解密后重新保存这些敏感配置。'
    )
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
