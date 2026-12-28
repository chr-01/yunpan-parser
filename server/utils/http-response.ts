/**
 * 入口层公共工具：统一响应格式、后台会话校验、错误兜底。
 *
 * 统一响应格式：{ok: boolean, message?: string, ...data}
 */

import type { H3Event } from 'h3'
import { defineEventHandler, getCookie, setCookie, deleteCookie, setResponseStatus } from 'h3'
import { ADMIN_COOKIE, currentUser } from './auth'
import { MissingDatabaseEnvError } from './store'

export const VERSION = '1.0.0'

/** 业务异常：由 wrap() 统一转成 JSON 响应 */
export class ApiError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public extra: Record<string, any> = {}
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/** 抛出业务错误 */
export function fail(message: string, statusCode = 400, extra: Record<string, any> = {}): never {
  throw new ApiError(statusCode, message, extra)
}

/** 成功响应（可指定状态码；payload 里显式带 ok 可覆盖默认值） */
export function respond(
  event: H3Event,
  payload: Record<string, any>,
  statusCode = 200
): Record<string, any> {
  if (statusCode !== 200) setResponseStatus(event, statusCode)
  return { ok: true, ...payload }
}

/**
 * 包一层错误处理：ApiError → 业务 JSON；其他 → 500。
 * 同时挂上 no-store，避免 Vercel 边缘缓存接口响应。
 */
export function wrap(handler: (event: H3Event) => Promise<any> | any) {
  return defineEventHandler(async (event: H3Event) => {
    event.node.res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
    event.node.res.setHeader('X-Content-Type-Options', 'nosniff')
    event.node.res.setHeader('X-Frame-Options', 'SAMEORIGIN')
    event.node.res.setHeader('Referrer-Policy', 'no-referrer')
    try {
      return await handler(event)
    } catch (e: any) {
      if (e instanceof ApiError) {
        setResponseStatus(event, e.statusCode)
        return { ok: false, message: e.message, ...e.extra }
      }
      // ★ 没配数据库变量：给可读的错误页/JSON，而不是 500 堆栈
      if (e instanceof MissingDatabaseEnvError || e?.name === 'MissingDatabaseEnvError') {
        console.error('[yunpan][db]', e.message)
        setResponseStatus(event, 503)
        return {
          ok: false,
          code: 'db_not_configured',
          message: e.message,
          missing: e.missing ?? []
        }
      }
      console.error('[yunpan][api]', e?.stack || e)
      setResponseStatus(event, 500)
      return { ok: false, message: `服务异常：${e?.message ?? String(e)}` }
    }
  })
}

// ------------------------------------------------------------------ 后台会话

export function adminToken(event: H3Event): string {
  return getCookie(event, ADMIN_COOKIE) || ''
}

/** 校验后台会话，未登录抛 401 */
export async function requireAdmin(event: H3Event): Promise<string> {
  const user = await currentUser(adminToken(event))
  if (!user) fail('登录已失效，请重新登录', 401, { need_login: true })
  return user as string
}

export function setAdminCookie(event: H3Event, token: string, ttl: number) {
  setCookie(event, ADMIN_COOKIE, token, {
    maxAge: ttl,
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: !!process.env.VERCEL || process.env.NODE_ENV === 'production'
  })
}

export function clearAdminCookie(event: H3Event) {
  deleteCookie(event, ADMIN_COOKIE, { path: '/' })
}
