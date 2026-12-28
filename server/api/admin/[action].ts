/**
 * 后台管理 API：/api/admin/{action}
 *
 * 统一响应格式：{ok: boolean, message?: string, ...data}
 * 除 login / logout 外，全部接口都要求管理员会话（未登录返回 need_login）。
 */

import { getMethod, getQuery, readBody } from 'h3'
import {
  wrap,
  respond,
  fail,
  adminToken,
  requireAdmin,
  setAdminCookie,
  clearAdminCookie
} from '../../utils/http-response'
import * as Auth from '../../utils/auth'
import * as Accounts from '../../utils/accounts'
import * as Keys from '../../utils/keys'
import * as Logger from '../../utils/logger'
import * as ShareLink from '../../utils/sharelink'
import * as Http from '../../utils/http'
import {
  arrConfig,
  boolConfig,
  intConfig,
  maskedConfig,
  objConfig,
  setConfig,
  strConfig,
  flushConfigCache
} from '../../utils/config'
import { clientIp, inList, rateLimit } from '../../utils/guard'
import { todayTotal } from '../../utils/quota'
import { isPersistentStore } from '../../utils/store'

// ------------------------------------------------------------------ 配置白名单

const CONFIG_KEYS = [
  'site_name', 'site_subtitle', 'site_description', 'site_keywords',
  'footer_text', 'contact_email',
  'resolve_password', 'guest_daily_quota', 'key_quota_mode', 'key_default_quota',
  'turnstile_enabled', 'turnstile_site_key',
  'rate_limit_per_minute', 'max_files_per_parse',
  'link_strategy', 'cleanup_after_link',
  'http_timeout', 'connect_timeout',
  'ip_blacklist', 'ip_whitelist', 'platforms_enabled'
]

const BOOL_KEYS = ['turnstile_enabled', 'cleanup_after_link']
const INT_KEYS = [
  'guest_daily_quota', 'key_default_quota', 'rate_limit_per_minute',
  'max_files_per_parse', 'http_timeout', 'connect_timeout'
]
const ARR_KEYS = ['ip_blacklist', 'ip_whitelist']
/** 对象型配置：platforms_enabled 是 {kk,bd,xl} 映射，不能走 arrConfig */
const OBJ_KEYS = ['platforms_enabled']

const SAVEABLE = [
  'site_name', 'site_subtitle', 'site_description', 'site_keywords',
  'footer_text', 'contact_email',
  'guest_daily_quota', 'key_quota_mode', 'key_default_quota',
  'turnstile_enabled', 'turnstile_site_key',
  'rate_limit_per_minute', 'max_files_per_parse',
  'link_strategy', 'cleanup_after_link',
  'http_timeout', 'connect_timeout'
]

const IPV4_OR_CIDR = /^(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?$/

/** 凭证格式自检：避免把明显无效的内容存进库 */
function checkCookie(platform: string, cookie: string): string {
  // 允许带 "Cookie:" 前缀（用户常从抓包工具整行复制）
  const clean = cookie.replace(/^Cookie:\s*/i, '')

  const need: Record<string, string[]> = {
    kk: ['__pus', '__puus'],
    bd: ['BDUSS'],
    xl: [] // 迅雷存的是 access_token，非 Cookie
  }
  const required = need[platform] ?? []
  if (required.length === 0) return ''

  const missing = required.filter((n) => !new RegExp(`(?:^|[;\\s])${n}\\s*=`).test(clean))
  if (missing.length) {
    return (
      `凭证缺少必要字段：${missing.join('、')}` +
      `（${platform === 'kk' ? '夸克需 __pus 与 __puus' : '百度需 BDUSS，建议同时带 STOKEN'}）`
    )
  }
  if (platform === 'bd' && !/(?:^|[;\s])STOKEN\s*=/.test(clean)) {
    return '百度 Cookie 建议同时包含 STOKEN（缺少会导致接口返回 errno=-6）'
  }
  return ''
}

// ------------------------------------------------------------------ 处理器

export default wrap(async (event) => {
  const action = String(event.context.params?.action ?? '')
  const method = getMethod(event).toUpperCase()
  const query = getQuery(event)
  const body =
    method === 'GET' ? {} : (((await readBody<Record<string, any>>(event).catch(() => ({}))) ?? {}) as Record<string, any>)
  const ip = await clientIp(event)

  // ============================================================ 登录 / 登出
  if (action === 'login' && method === 'POST') {
    try {
      await rateLimit(ip, 'login')
    } catch (e: any) {
      fail(e?.message ?? '请求过于频繁', 429)
    }
    const res = await Auth.login(String(body.username ?? ''), String(body.password ?? ''), ip)
    if (!res.ok || !res.token) fail(res.message, 401)

    setAdminCookie(event, res.token, res.ttl ?? 43200)
    return respond(event, {
      message: '登录成功',
      default_password: await Auth.usingDefaultPassword()
    })
  }

  if (action === 'logout') {
    await Auth.logout(adminToken(event))
    clearAdminCookie(event)
    return respond(event, { message: '已退出登录' })
  }

  // ============================================================ 以下均需登录
  const user = await requireAdmin(event)

  switch (action) {
    // ---------------------------------------------------------- 会话自检（前端登录守卫用，轻量）
    case 'session':
      return respond(event, {
        user,
        default_password: await Auth.usingDefaultPassword(),
        db: {
          persistent: isPersistentStore(),
          driver: isPersistentStore() ? 'Upstash Redis' : '内存（仅本地开发）'
        }
      })

    // ---------------------------------------------------------- 概览
    case 'overview': {
      const enabled = await objConfig<Record<string, boolean>>('platforms_enabled', {})
      return respond(event, {
        user,
        default_password: await Auth.usingDefaultPassword(),
        stats: await Logger.stats(),
        accounts: await Accounts.availability(),
        db: {
          persistent: isPersistentStore(),
          driver: isPersistentStore() ? 'Upstash Redis' : '内存（仅本地开发）'
        },
        quota: {
          guest_daily: await intConfig('guest_daily_quota', 5),
          key_mode: await strConfig('key_quota_mode', 'fixed'),
          today_used: await todayTotal()
        },
        platforms: ShareLink.all().map((m) => ({
          code: m.code,
          label: m.label,
          enabled: enabled[m.key] !== false
        }))
      })
    }

    // ---------------------------------------------------------- 配置
    case 'config_get': {
      const out: Record<string, any> = {}
      for (const k of CONFIG_KEYS) {
        if (BOOL_KEYS.includes(k)) out[k] = await boolConfig(k)
        else if (INT_KEYS.includes(k)) out[k] = await intConfig(k)
        else if (ARR_KEYS.includes(k)) out[k] = await arrConfig(k)
        else if (OBJ_KEYS.includes(k)) {
          out[k] = await objConfig<Record<string, boolean>>(k, { kk: true, bd: true, xl: true })
        } else out[k] = await strConfig(k)
      }
      // 敏感项只回传是否已配置
      out.turnstile_secret_key = await maskedConfig('turnstile_secret_key')
      out.turnstile_secret_set = (await strConfig('turnstile_secret_key')) !== ''
      return respond(event, { config: out })
    }

    case 'config_save': {
      for (const k of SAVEABLE) {
        if (!(k in body)) continue
        let v = body[k]
        // 数值型兜底，避免后台填错导致解析异常
        if (INT_KEYS.includes(k)) v = Math.max(0, Number(v) || 0)
        if (k === 'key_quota_mode' && !['fixed', 'daily'].includes(v)) v = 'fixed'
        if (k === 'link_strategy' && !['auto', 'direct', 'transfer'].includes(v)) v = 'auto'
        await setConfig(k, v)
      }

      // 平台开关
      if (body.platforms_enabled && typeof body.platforms_enabled === 'object') {
        const pe: Record<string, boolean> = {}
        for (const p of ['kk', 'bd', 'xl']) pe[p] = !!body.platforms_enabled[p]
        await setConfig('platforms_enabled', pe)
      }

      // 敏感项：留空表示不修改
      for (const sk of ['resolve_password', 'turnstile_secret_key']) {
        if (!(sk in body)) continue
        const v = String(body[sk] ?? '').trim()
        if (v !== '') await setConfig(sk, v, true)
      }

      // IP 列表：按行切分
      for (const ik of ['ip_blacklist', 'ip_whitelist']) {
        if (!(ik in body)) continue
        const raw = body[ik]
        const list: string[] = Array.isArray(raw) ? raw.map(String) : String(raw).split(/[\r\n,;]+/)
        const clean = list
          .map((x) => x.trim())
          .filter((x) => x !== '' && IPV4_OR_CIDR.test(x))
        await setConfig(ik, clean)
      }

      flushConfigCache()
      return respond(event, { message: '配置已保存' })
    }

    // ---------------------------------------------------------- 账号凭证
    case 'accounts_list':
      return respond(event, {
        accounts: await Accounts.list(String(query.platform ?? ''))
      })

    case 'account_save': {
      const platform = String(body.platform ?? '')
      if (!ShareLink.supported(platform)) fail('平台不支持')

      const id = Number(body.id ?? 0) || 0
      const label = String(body.label ?? '').trim()
      const cookie = String(body.cookie ?? '').trim()
      const extraRaw = body.extra ?? {}
      const extraIn = extraRaw && typeof extraRaw === 'object' ? extraRaw : {}
      const enabled = body.enabled !== false

      // 迅雷的 device_id / refresh_token 也属敏感信息
      const extra: Record<string, string> = {}
      for (const ek of ['device_id', 'refresh_token', 'captcha_token']) {
        const v = String(extraIn[ek] ?? '').trim()
        if (v !== '') extra[ek] = v
      }

      if (id === 0 && cookie === '' && Object.keys(extra).length === 0) {
        fail('请填写凭证内容')
      }
      if (cookie !== '') {
        const err = checkCookie(platform, cookie)
        if (err) fail(err)
      }

      await Accounts.save(id, platform, label, cookie, extra, enabled)
      return respond(event, { message: '凭证已保存' })
    }

    case 'account_toggle':
      await Accounts.toggle(Number(body.id ?? 0) || 0, !!body.enabled)
      return respond(event, { message: '已更新' })

    case 'account_delete':
      await Accounts.remove(Number(body.id ?? 0) || 0)
      return respond(event, { message: '已删除' })

    // ---------------------------------------------------------- 密钥管理
    case 'keys_list':
      return respond(event, {
        keys: await Keys.list(),
        mode: await strConfig('key_quota_mode', 'fixed')
      })

    case 'key_create': {
      const quota =
        body.quota !== undefined
          ? Math.max(0, Number(body.quota) || 0)
          : await intConfig('key_default_quota', 100)
      let keyValue: string
      try {
        keyValue = await Keys.create({
          note: String(body.note ?? ''),
          quota,
          days: Number(body.days ?? 0) || 0,
          key_value: String(body.key_value ?? '')
        })
      } catch (e: any) {
        fail(e?.message ?? '创建失败')
      }
      return respond(event, { message: '密钥已创建', key: keyValue })
    }

    case 'key_update': {
      try {
        await Keys.update(Number(body.id ?? 0) || 0, {
          quota: body.quota !== undefined ? Number(body.quota) : undefined,
          note: body.note !== undefined ? String(body.note) : undefined,
          enabled: body.enabled !== undefined ? !!body.enabled : undefined,
          reset_used: !!body.reset_used
        })
      } catch (e: any) {
        fail(e?.message ?? '更新失败')
      }
      return respond(event, { message: '已更新' })
    }

    case 'key_delete':
      await Keys.remove(Number(body.id ?? 0) || 0)
      return respond(event, { message: '已删除' })

    // ---------------------------------------------------------- 解析记录
    case 'logs': {
      const page = Math.max(1, Number(query.page ?? 1) || 1)
      const pageSize = Math.max(1, Math.min(100, Number(query.page_size ?? 20) || 20))
      const res = await Logger.query(
        {
          platform: String(query.platform ?? ''),
          status: String(query.status ?? ''),
          ip: String(query.ip ?? '').trim(),
          keyword: String(query.keyword ?? '').trim(),
          date_from: String(query.date_from ?? ''),
          date_to: String(query.date_to ?? '')
        },
        page,
        pageSize
      )
      return respond(event, res)
    }

    case 'log_delete':
      await Logger.remove(Number(body.id ?? 0) || 0)
      return respond(event, { message: '已删除' })

    case 'logs_clear':
      await Logger.truncate()
      return respond(event, { message: '解析记录已清空' })

    // ---------------------------------------------------------- 访问控制
    case 'ip_stats': {
      // 今日各 IP 消耗排行：从记录里聚合（Redis 无 quota_usage 表）
      const res = await Logger.query({}, 1, 200)
      const day = new Date().toISOString().slice(0, 10)
      const usedMap = new Map<string, number>()
      for (const r of res.rows) {
        if (new Date(r.created_at * 1000).toISOString().slice(0, 10) !== day) continue
        usedMap.set(r.ip, (usedMap.get(r.ip) || 0) + r.cost)
      }
      const blacklist = await arrConfig<string>('ip_blacklist', [])
      const ips = [...usedMap.entries()]
        .map(([ip, used]) => ({ ip, used, blocked: inList(ip, blacklist) }))
        .sort((a, b) => b.used - a.used)
        .slice(0, 100)
      return respond(event, { ips, blacklist })
    }

    // ---------------------------------------------------------- 维护
    case 'cleanup': {
      const days = Math.max(1, Number(body.days ?? 30) || 30)
      const detail = await Logger.prune(days)
      return respond(event, { message: '清理完成', detail })
    }

    case 'change_password': {
      const res = await Auth.changePassword(
        String(body.old ?? ''),
        String(body.new ?? ''),
        adminToken(event)
      )
      if (!res.ok) fail(res.message)
      flushConfigCache()
      return respond(event, { message: res.message })
    }

    case 'probe': {
      const urls: Array<[string, string]> = [
        ['夸克 API', 'https://drive-pc.quark.cn/1/clouddrive/config?pr=ucpro&fr=pc'],
        [
          '百度 API',
          'https://pan.baidu.com/api/gettemplatevariable?clienttype=0&app_id=250528&web=1&fields=%5B%22bdstoken%22%5D'
        ],
        ['迅雷 API', 'https://api-pan.xunlei.com/drive/v1/about'],
        ['Turnstile', 'https://challenges.cloudflare.com/turnstile/v0/siteverify']
      ]
      const probes = await Promise.all(
        urls.map(async ([name, url]) => ({ name, ...(await Http.probe(url)) }))
      )
      return respond(event, { probes })
    }

    default:
      fail('未知接口', 404)
  }
})
