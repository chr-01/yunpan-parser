/**
 * 配置层：默认值 + Redis 覆盖。
 *
 * 敏感键（Cookie / Token / 解析密码 / Turnstile Secret）在 Redis 里加密存放，读取时自动解密。
 * 与 PHP 版保持一致的键名与默认值语义，方便两套部署对照。
 */

import { useStore } from './store'
import { decrypt, encrypt } from './crypto'

/** 这些键在存储里加密 */
export const SECRET_KEYS = [
  'turnstile_secret_key',
  'resolve_password',
  // ★ 管理员密码哈希也是密文写入（setConfig 传 isSecret=true），
  //   必须列在这里，读取时才会解密 —— 否则拿到的是密文，登录永远失败。
  'admin_password_hash'
] as const

/** 代码级默认值（首次启动导入 Redis，之后可后台在线修改） */
export const DEFAULTS: Record<string, any> = {
  // ---------- 基础 ----------
  site_name: '闪链 - 云解析工具',
  site_subtitle: '免费云解析工具',
  site_keywords: '网盘解析,夸克网盘,百度网盘,迅雷网盘,直链,云解析',
  site_description: '免费云解析工具，支持夸克(KK)、百度(BD)、迅雷(XL)分享链接解析与直链获取。',
  footer_text: 'Copyright © {year} {site}. All Rights Reserved. | 仅供学习交流使用，请支持正版。',
  contact_email: '',

  // ---------- 后台 ----------
  admin_username: 'admin',
  admin_session_ttl: 43200,

  // ---------- 访问控制 ----------
  resolve_password: '',
  guest_daily_quota: 5,
  key_quota_mode: 'fixed',
  key_default_quota: 100,
  turnstile_enabled: true,
  turnstile_site_key: '',
  turnstile_secret_key: '',
  rate_limit_per_minute: 30,
  max_files_per_parse: 500,
  ip_blacklist: [] as string[],
  ip_whitelist: [] as string[],
  trusted_proxies: ['127.0.0.1', '::1'] as string[],

  // ---------- 解析行为 ----------
  platforms_enabled: { kk: true, bd: true, xl: true },
  link_strategy: 'auto',
  cleanup_after_link: false,
  account_fail_threshold: 3,

  // ---------- 网络 ----------
  http_timeout: 20,
  connect_timeout: 8
}

const SETTINGS_KEY = 'yp:settings'

let cache: Record<string, any> | null = null

/**
 * 敏感配置解密失败的记录（键 → 原因）。
 * ★ 用于区分「字段不存在」与「字段存在但解不开」：
 *   后者绝不能被当成「从未设置过」而重置为默认值 ——
 *   否则 SECRET_KEY 一变，管理员密码就退回 admin123，任何人都能登进后台。
 */
export const DECRYPT_FAILURES = new Map<string, string>()

/** 读取全部配置（敏感值已解密） */
export async function allConfig(): Promise<Record<string, any>> {
  if (cache) return cache

  const merged: Record<string, any> = { ...DEFAULTS }
  DECRYPT_FAILURES.clear()
  try {
    const raw = await useStore().hgetall(SETTINGS_KEY)
    for (const [k, v] of Object.entries(raw)) {
      if (v === '' || v === undefined) continue
      const isSecret = (SECRET_KEYS as readonly string[]).includes(k)
      if (isSecret) {
        try {
          merged[k] = await decrypt(v)
        } catch (e: any) {
          // ★ 记录失败原因；值留空但不写入 merged，
          //   这样 getConfig 会拿到 DEFAULTS 里的值 —— 对管理员密码而言 DEFAULTS 无此键，
          //   因此 ensureAdminPassword 能识别出「这是解密失败，不是从未设置」。
          DECRYPT_FAILURES.set(k, e?.message || String(e))
          console.error(
            `[yunpan][config] 敏感配置 ${k} 解密失败：${e?.message || e}。` +
              '该键不会被重置为默认值，请到 Upstash 控制台删除该字段后重新部署，或在后台重新保存。'
          )
        }
      } else {
        merged[k] = decode(v)
      }
    }
  } catch (e) {
    console.warn('[yunpan] 读取配置失败，使用默认值：', (e as Error).message)
  }

  // 环境变量覆盖管理员账号（部署时用环境变量改密码/账号的场景）
  if (process.env.ADMIN_USERNAME) merged.admin_username = process.env.ADMIN_USERNAME
  if (process.env.ADMIN_PASSWORD_HASH) merged.admin_password_hash = process.env.ADMIN_PASSWORD_HASH

  cache = merged
  return merged
}

/** 某敏感键是否「存在但解密失败」（与「从未设置」严格区分） */
export function isDecryptFailed(key: string): boolean {
  return DECRYPT_FAILURES.has(key)
}

function decode(raw: string): any {
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (/^-?\d+$/.test(raw)) return Number(raw)
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      return JSON.parse(raw)
    } catch {
      return raw
    }
  }
  return raw
}

function encode(value: any): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(value)
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

export async function getConfig<T = any>(key: string, fallback?: T): Promise<T> {
  const all = await allConfig()
  return (key in all ? all[key] : fallback) as T
}

export async function strConfig(key: string, fallback = ''): Promise<string> {
  const v = await getConfig(key, fallback)
  return typeof v === 'string' ? v : v == null ? fallback : String(v)
}

export async function intConfig(key: string, fallback = 0): Promise<number> {
  const v = await getConfig(key, fallback)
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? Math.trunc(n) : fallback
}

export async function boolConfig(key: string, fallback = false): Promise<boolean> {
  const v = await getConfig(key, fallback)
  if (typeof v === 'boolean') return v
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase())
}

export async function arrConfig<T = any>(key: string, fallback: T[] = []): Promise<T[]> {
  const v = await getConfig(key, fallback)
  return Array.isArray(v) ? v : fallback
}

/**
 * 读取对象型配置（如 platforms_enabled）。
 * ★ 不能用 arrConfig —— 它的泛型约束是数组，TS 会把对象当成 T[] 报错，
 *   且运行时 Array.isArray 会把对象判成 false 从而退回 fallback。
 */
export async function objConfig<T extends Record<string, any> = Record<string, any>>(
  key: string,
  fallback: T
): Promise<T> {
  const v = await getConfig(key, fallback)
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as T
  // 存储里可能是 JSON 字符串（历史数据兼容）
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as T
    } catch {
      /* ignore */
    }
  }
  return fallback
}

/** 写入配置项；敏感键自动加密 */
export async function setConfig(key: string, value: any, isSecret = false): Promise<void> {
  const secret = isSecret || (SECRET_KEYS as readonly string[]).includes(key)
  const stored = secret ? await encrypt(String(value ?? '')) : encode(value)
  await useStore().hset(SETTINGS_KEY, key, stored)
  cache = null
}

export async function setManyConfig(pairs: Record<string, any>): Promise<void> {
  for (const [k, v] of Object.entries(pairs)) {
    await setConfig(k, v)
  }
}

/** 后台展示用：敏感项只返回脱敏值 */
export async function maskedConfig(key: string): Promise<string> {
  const v = await strConfig(key)
  if (!v) return ''
  const len = [...v].length
  if (len <= 8) return '*'.repeat(len)
  return [...v].slice(0, 4).join('') + '****' + [...v].slice(-4).join('')
}

export function flushConfigCache(): void {
  cache = null
}
