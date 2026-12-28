/**
 * POST /api/parse —— 解析分享链接。
 *
 * ★ 两种模式，额度口径完全不同：
 *   - mode = "list"（默认）：**查询文件**，列出整棵目录树。完全免费，不消耗额度，
 *     额度用完的用户依然可以把文件清单完整列出来。
 *   - mode = "link"：**解析直链**，按成功取到的直链条数计费（1 条 = 1 个额度）。
 *     解析过程中一旦发现额度不足立即停止，未处理的文件返回在 skipped 里。
 *
 * 额度不足时返回 HTTP 402 且 need_key=true，前端据此弹出「输入密钥」模态框
 * （★ 全站禁用浏览器原生 alert / confirm / prompt，一律用自定义模态框）。
 */

import { readBody } from 'h3'
import { wrap, respond, fail } from '../utils/http-response'
import {
  checkResolvePassword,
  clientIp,
  clientUa,
  ipBlocked,
  rateLimit,
  sameOrigin,
  turnstileEnabled,
  verifyTurnstile
} from '../utils/guard'
import { Quota, QuotaExhausted } from '../utils/quota'
import * as Resolver from '../utils/resolver'

/** 单次取链请求最多处理的文件数（防止一次请求把额度打满） */
const MAX_LINK_BATCH = 200

export default wrap(async (event) => {
  if (!sameOrigin(event)) fail('跨站请求被拒绝', 403)

  const body: Record<string, any> =
    (await readBody<Record<string, any>>(event).catch(() => ({}))) ?? {}
  const text = String(body.link ?? '').trim()
  const pwd = String(body.pwd ?? '').trim()
  const keyValue = String(body.key ?? '').trim()
  const resolvePwd = String(body.resolve_password ?? '')
  const turnstileToken = String(body.cf_token ?? '')
  const mode = body.mode === 'link' ? 'link' : 'list'

  if (!text) fail('请粘贴分享链接')
  if ([...text].length > 2000) fail('输入内容过长')

  const ip = await clientIp(event)

  // 黑名单 / 白名单
  if (await ipBlocked(ip)) fail('当前 IP 已被限制访问', 403)

  // 限流
  try {
    await rateLimit(ip, 'parse')
  } catch (e: any) {
    fail(e?.message ?? '请求过于频繁', 429)
  }

  // 前台解析密码
  if (!(await checkResolvePassword(resolvePwd))) {
    fail('解析密码错误', 401, { need_password: true })
  }

  // Turnstile 人机验证。
  // 查询文件时必须带 token；解析直链是同一会话的续请求，允许凭近期验证标记放行
  // （Turnstile token 一次性，重新过验证码体验极差）
  if (await turnstileEnabled()) {
    const v = await verifyTurnstile(turnstileToken, ip, mode === 'link')
    if (!v.ok) fail(v.message, 403, { need_turnstile: true })
  }

  const ua = clientUa(event)

  // ============================================================ 查询文件（免费）
  if (mode === 'list') {
    let result
    try {
      result = await Resolver.listShare({ text, pwd, ip, ua })
    } catch (e: any) {
      fail(e?.message ?? '解析失败', 400)
    }
    return respond(event, {
      mode: 'list',
      result,
      rows: Resolver.toRows(result)
    })
  }

  // ============================================================ 解析直链（计费）

  const rawIndexes = Array.isArray(body.indexes) ? body.indexes : []
  const indexes = rawIndexes
    .map((v: any) => Number(v))
    .filter((n: number) => Number.isInteger(n) && n >= 0)
    .slice(0, MAX_LINK_BATCH)
  if (indexes.length === 0) fail('请先选择要解析直链的文件')

  // 额度主体：有密钥用密钥，否则游客
  let quota: Quota
  try {
    quota = keyValue ? await Quota.requireKey(keyValue, ip) : await Quota.forGuest(ip)
  } catch (e: any) {
    fail(e?.message ?? '密钥无效', 400, { need_key: true })
  }

  if (!quota.available) {
    const message = quota.isGuest
      ? `今日免费解析额度已用完（${quota.used}/${quota.limit}），可输入密钥继续解析`
      : '该密钥额度已用完'
    return respond(event, { ok: false, message, need_key: true, quota: quota.toJSON() }, 402)
  }

  let outcome
  try {
    outcome = await Resolver.resolveLinks({ text, pwd, quota, indexes, ip, ua })
  } catch (e: any) {
    if (e instanceof QuotaExhausted) {
      const q = e.quota
      return respond(
        event,
        {
          ok: false,
          message: `解析额度不足（已解析 ${q.used}/${q.limit}），可输入密钥继续解析`,
          need_key: true,
          quota: q.toJSON()
        },
        402
      )
    }
    fail(e?.message ?? '解析失败', 400)
  }

  return respond(event, {
    mode: 'link',
    links: outcome.links,
    errors: outcome.errors,
    skipped: outcome.skipped,
    cost: outcome.cost,
    stopped: outcome.stopped,
    quota: quota.toJSON()
  })
})
