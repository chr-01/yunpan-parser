/**
 * HTTP 客户端（基于 fetch，全部直连，不使用任何代理）。
 *
 * 移植自 PHP 版 Core\Http。差异：
 *  - Node 运行时自带根证书，无需 CA 探测；
 *  - 响应头用 Headers API，Set-Cookie 用 getSetCookie() 取多值。
 */

import { intConfig } from './config'

export interface HttpResponse {
  ok: boolean
  status: number
  body: string
  headers: Record<string, string[]>
  error: string
}

export interface HttpOptions {
  /** 总超时（秒） */
  timeout?: number
  /** 连接超时（秒）——fetch 无法单独设置，这里等价于总超时 */
  connectTimeout?: number
  /** 是否跟随重定向 */
  follow?: boolean
}

let lastTrace: { url: string; ok: boolean; status: number; error: string } = {
  url: '',
  ok: false,
  status: 0,
  error: ''
}

/** 最近一次请求的诊断轨迹（后台「连通性自检」用） */
export function getLastTrace() {
  return lastTrace
}

async function send(
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body: string | null = null,
  opt: HttpOptions = {}
): Promise<HttpResponse> {
  const timeoutSec = opt.timeout ?? (await intConfig('http_timeout', 20))
  const ms = Math.max(1, timeoutSec) * 1000

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)

  const reqHeaders: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || v === null) continue
    reqHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v)
  }

  try {
    const res = await fetch(url, {
      method: method.toUpperCase(),
      headers: reqHeaders,
      body: body === null || body === '' ? undefined : body,
      redirect: opt.follow ? 'follow' : 'manual',
      signal: controller.signal
    })

    const text = await res.text()
    const out: Record<string, string[]> = {}
    res.headers.forEach((value, key) => {
      const k = key.toLowerCase()
      out[k] = out[k] ? [...out[k]!, value] : [value]
    })
    // Set-Cookie 必须取多值
    const setCookies = (res.headers as any).getSetCookie?.() as string[] | undefined
    if (setCookies && setCookies.length) out['set-cookie'] = setCookies

    return {
      ok: res.status >= 200 && res.status < 400,
      status: res.status,
      body: text,
      headers: out,
      error: ''
    }
  } catch (e: any) {
    const msg = e?.name === 'AbortError' ? `请求超时（${timeoutSec}s）` : String(e?.message || e)
    return { ok: false, status: 0, body: '', headers: {}, error: msg }
  } finally {
    clearTimeout(timer)
  }
}

export async function request(
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body: string | null = null,
  opt: HttpOptions = {}
): Promise<HttpResponse> {
  const res = await send(method, url, headers, body, opt)
  lastTrace = { url, ok: res.ok, status: res.status, error: res.error }
  return res
}

export const get = (url: string, headers: Record<string, string> = {}, opt: HttpOptions = {}) =>
  request('GET', url, headers, null, opt)

export const post = (
  url: string,
  headers: Record<string, string> = {},
  body: string | null = null,
  opt: HttpOptions = {}
) => request('POST', url, headers, body, opt)

/**
 * 解析 JSON 响应；非 JSON（风控页 / HTML）时返回 null。
 * ★ 不能直接 JSON.parse 后当对象用 —— 风控页会返回 HTML 字符串。
 */
export function json(res: HttpResponse): any | null {
  if (!res.body) return null
  try {
    const data = JSON.parse(res.body)
    if (data === null || typeof data !== 'object') return null
    return data
  } catch {
    console.warn('[yunpan] non-json response:', res.body.slice(0, 300))
    return null
  }
}

/** 从响应头里取所有 Set-Cookie 的 name=value */
export function setCookies(res: HttpResponse): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of res.headers['set-cookie'] ?? []) {
    const pair = line.split(';')[0]?.trim() ?? ''
    if (!pair.includes('=')) continue
    const idx = pair.indexOf('=')
    out[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim()
  }
  return out
}

/** 后台「连通性自检」用 */
export async function probe(url: string): Promise<{ url: string; status: number; error: string; ok: boolean }> {
  const res = await send('GET', url, { 'User-Agent': 'yunpan-probe/1.0' }, null, { timeout: 10, connectTimeout: 6 })
  return { url, status: res.status, error: res.error, ok: res.error === '' && res.status > 0 }
}

/** 表单编码（等价 PHP http_build_query） */
export function form(params: Record<string, string | number>): string {
  return Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&')
}
