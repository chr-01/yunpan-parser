/**
 * 访问控制：IP 识别、黑/白名单、限流、Turnstile 人机验证、前台解析密码。
 *
 * 移植自 PHP 版 Core\Guard。
 * ★ IP 识别策略与 PHP 版不同点：
 *   Vercel 全站都在其边缘代理后面，x-forwarded-for 由平台注入且不可由客户端伪造，
 *   因此在 VERCEL 环境下直接采信；自建/本地环境下仅当 remote 属于 trusted_proxies 才采信。
 */

import type { H3Event } from 'h3'
import { getRequestHeader, getRequestIP } from 'h3'
import { arrConfig, boolConfig, intConfig, strConfig } from './config'
import { safeEqual } from './crypto'
import { useStore, now } from './store'
import * as Http from './http'

// ------------------------------------------------------------------ IP 识别

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/

function isIp(v: string): boolean {
  if (!v) return false
  if (IPV4.test(v)) return v.split('.').every((p) => Number(p) >= 0 && Number(p) <= 255)
  return /^[0-9a-f:]+$/i.test(v) && v.includes(':')
}

/**
 * 取真实客户端 IP。
 * ★ 只有请求来自受信任的反代时才采信 X-Forwarded-For，否则任何人都能伪造该头
 *   绕过限流与黑名单。Vercel 全站都在其边缘代理后面，XFF 由平台注入且客户端无法
 *   伪造，因此 Vercel 环境直接采信。
 */
export async function clientIp(event: H3Event): Promise<string> {
  const remote = getRequestIP(event, { xForwardedFor: false }) || '0.0.0.0'

  const platformTrusted = !!(process.env.VERCEL || process.env.NITRO_PRESET === 'vercel')
  const trustedProxies = await arrConfig<string>('trusted_proxies', ['127.0.0.1', '::1'])
  const trusted = platformTrusted || (trustedProxies.length > 0 && inList(remote, trustedProxies))

  if (trusted) {
    const xff = getRequestHeader(event, 'x-forwarded-for') || ''
    if (xff) {
      const first = xff.split(',')[0]!.trim()
      if (isIp(first)) return first
    }
    const xri = getRequestHeader(event, 'x-real-ip') || ''
    if (isIp(xri)) return xri
  }
  return isIp(remote) ? remote : '0.0.0.0'
}

export function clientUa(event: H3Event): string {
  return (getRequestHeader(event, 'user-agent') || '').slice(0, 200)
}

// ------------------------------------------------------------------ IP 列表

function ipToInt(ip: string): number | null {
  if (!IPV4.test(ip)) return null
  const parts = ip.split('.').map(Number)
  if (parts.some((p) => p < 0 || p > 255)) return null
  return ((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!
}

/** IP 是否命中列表（支持精确 IP 与 IPv4 CIDR） */
export function inList(ip: string, list: string[]): boolean {
  for (const raw of list) {
    const entry = (raw || '').trim()
    if (!entry) continue
    if (!entry.includes('/')) {
      if (entry === ip) return true
      continue
    }
    const [subnet, bitsRaw] = entry.split('/')
    const bits = Number(bitsRaw)
    const a = ipToInt(ip)
    const b = ipToInt(subnet ?? '')
    if (a === null || b === null || !Number.isInteger(bits) || bits < 0 || bits > 32) continue
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0
    if (((a & mask) >>> 0) === ((b & mask) >>> 0)) return true
  }
  return false
}

/** 是否在黑名单 / 白名单模式下被拦截 */
export async function ipBlocked(ip: string): Promise<boolean> {
  const black = await arrConfig<string>('ip_blacklist', [])
  if (black.length && inList(ip, black)) return true
  const white = await arrConfig<string>('ip_whitelist', [])
  // 白名单为空 = 不限制；非空则只允许名单内 IP
  return white.length > 0 && !inList(ip, white)
}

// ------------------------------------------------------------------ 限流

/**
 * 分钟级限流。放行返回 true；超限抛异常（由入口层转成友好提示）。
 */
export async function rateLimit(ip: string, action = 'parse'): Promise<boolean> {
  const limit = await intConfig('rate_limit_per_minute', 30)
  if (limit <= 0) return true

  const s = useStore()
  const bucket = Math.floor(now() / 60)
  const key = `yp:rl:${ip}:${action}:${bucket}`
  const hits = await s.incrBy(key, 1)
  if (hits === 1) await s.expire(key, 120)

  if (hits > limit) {
    const wait = 60 - (now() % 60)
    throw new Error(`请求过于频繁，请 ${wait} 秒后再试`)
  }
  return true
}

// ------------------------------------------------------------------ Turnstile

export async function turnstileEnabled(): Promise<boolean> {
  return (
    (await boolConfig('turnstile_enabled', false)) &&
    (await strConfig('turnstile_site_key')) !== '' &&
    (await strConfig('turnstile_secret_key')) !== ''
  )
}

/**
 * Turnstile token 是一次性的：siteverify 之后同一个 token 再用会报 timeout-or-duplicate。
 * 前台流程是「查询文件 → 再逐个解析直链」，若每次取链都要重新过验证码体验极差，
 * 因此验证通过后给该 IP 打一个短期标记，后续请求在窗口内免重复验证。
 */
const TURNSTILE_PASS_TTL = 600

function passKey(ip: string): string {
  return `yp:ts:${ip}`
}

/** 该 IP 是否在免验证窗口内 */
export async function turnstilePassed(ip: string): Promise<boolean> {
  if (!ip) return false
  return (await useStore().get(passKey(ip))) === '1'
}

async function markTurnstilePassed(ip: string): Promise<void> {
  if (!ip) return
  await useStore().set(passKey(ip), '1', TURNSTILE_PASS_TTL)
}

/**
 * 校验 Turnstile token。
 * ★ Turnstile 是浏览器端验证，服务端只负责核对 token —— 直接打
 *   https://challenges.cloudflare.com/turnstile/v0/siteverify 即可，无需任何代理。
 *
 * @param skipIfPassed 无 token 时是否允许凭近期验证标记放行（取直链续请求用）
 */
export async function verifyTurnstile(
  token: string,
  ip: string,
  skipIfPassed = false
): Promise<{ ok: boolean; message: string }> {
  if (!(await turnstileEnabled())) return { ok: true, message: 'skip' }

  if (!token.trim()) {
    if (skipIfPassed && (await turnstilePassed(ip))) return { ok: true, message: 'cached' }
    return { ok: false, message: '请先完成人机验证' }
  }

  const res = await Http.post(
    'https://challenges.cloudflare.com/turnstile/v0/siteverify',
    { 'Content-Type': 'application/x-www-form-urlencoded' },
    Http.form({
      secret: await strConfig('turnstile_secret_key'),
      response: token,
      remoteip: ip
    }),
    { timeout: 15, connectTimeout: 8 }
  )

  const data = Http.json(res)
  if (data === null) {
    // 验证服务不可达时放行，避免站点整体不可用
    console.warn('[yunpan] turnstile verify unreachable:', res.error || `HTTP ${res.status}`)
    return { ok: true, message: 'unreachable' }
  }
  if (data.success) {
    await markTurnstilePassed(ip)
    return { ok: true, message: 'ok' }
  }

  const codes: string[] = Array.isArray(data['error-codes']) ? data['error-codes'] : []
  let message = '人机验证未通过，请重试'
  if (codes.includes('timeout-or-duplicate')) message = '验证已过期，请重新完成人机验证'
  else if (codes.includes('invalid-input-response')) message = '人机验证无效，请重试'
  else if (codes.includes('invalid-input-secret')) message = '站点验证配置有误，请联系管理员'
  return { ok: false, message }
}

// ------------------------------------------------------------------ 前台密码

/** 校验前台解析密码（未配置则直接放行） */
export async function checkResolvePassword(input: string): Promise<boolean> {
  const need = await strConfig('resolve_password', '')
  if (!need) return true
  return safeEqual(need, (input || '').trim())
}

export async function needResolvePassword(): Promise<boolean> {
  return (await strConfig('resolve_password', '')) !== ''
}

// ------------------------------------------------------------------ CSRF

/**
 * 仅允许同源调用（防 CSRF）。
 * 浏览器跨站 POST 会带 Origin；无 Origin（curl / 服务端调用）不拦。
 */
export function sameOrigin(event: H3Event): boolean {
  const origin = getRequestHeader(event, 'origin') || ''
  const host = getRequestHeader(event, 'host') || ''
  if (!origin || !host) return true
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}
