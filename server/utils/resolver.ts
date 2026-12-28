/**
 * 解析服务层：把「链接识别 → 会话 → 列目录 → 取直链 → 额度结算」拆成两段。
 *
 * ★ 额度规则（核心）：
 *   - 「查询文件」（列出整棵目录树）**完全免费**：不消耗额度，也不受额度限制，
 *     额度用完的用户依然可以把分享里的文件清单完整列出来。
 *   - 「解析直链」**按成功取到直链的文件数计费**，每条直链消耗 1 个额度。
 *   - 取链过程中一旦发现剩余额度不足，**立即停止**（不再继续取剩余文件的直链）。
 *   - 取链失败的文件**不扣额度**；并发下额度被别处抢走时，已取到的直链会被丢弃。
 *
 * 分页 / 分目录策略：
 *   - 默认把整棵目录树列完（用户要的是「这个链接里到底有多少文件」）；
 *   - 受 max_files_per_parse 保护，超过上限即停止并标记 truncated（这是安全上限，与额度无关）。
 */

import type {
  Account,
  FileItem,
  LinkItem,
  Platform,
  ResolveResult,
  ResultRow,
  Session
} from '~/types'
import type { Driver } from './drivers/types'
import type { ParsedShare } from './sharelink'
import { QuarkDriver } from './drivers/quark'
import { BaiduDriver } from './drivers/baidu'
import { XunleiDriver } from './drivers/xunlei'
import * as ShareLink from './sharelink'
import * as Accounts from './accounts'
import * as Logger from './logger'
import { intConfig, objConfig } from './config'
import { Quota, QuotaExhausted, bumpTodayTotal } from './quota'

const drivers: Record<string, Driver> = {
  kk: new QuarkDriver(),
  bd: new BaiduDriver(),
  xl: new XunleiDriver()
}

/** 仅供自测注入假驱动 */
export function __setDriver(platform: string, drv: Driver): void {
  drivers[platform] = drv
}

function driver(platform: string): Driver {
  const d = drivers[platform]
  if (!d) throw new Error('暂不支持该网盘')
  return d
}

// ------------------------------------------------------------------ 打开分享（免费）

export interface OpenOptions {
  /** 用户输入（链接或整段分享文案） */
  text: string
  /** 提取码（可空，链接里带了就自动识别） */
  pwd?: string
}

/** 已建立会话并列完目录的分享上下文 */
export interface ShareContext {
  parsed: ParsedShare
  platform: Platform
  drv: Driver
  account: Account | null
  session: Session
  files: FileItem[]
  dirs: FileItem[]
  title: string
  /** 是否被 max_files_per_parse 安全上限截断（与额度无关） */
  truncated: boolean
  costMs: number
}

/**
 * 识别链接 → 建立会话 → BFS 列完整棵目录树。
 * ★ 全程不涉及额度：查询文件永远免费。
 */
export async function openShare(opt: OpenOptions): Promise<ShareContext> {
  const start = Date.now()
  const parsed = ShareLink.parse(opt.text)
  if (!parsed) {
    throw new Error('未能识别分享链接，请粘贴夸克 / 百度 / 迅雷的分享链接')
  }
  const platform = parsed.platform

  // 平台开关
  const enabled = await objConfig<Record<string, boolean>>('platforms_enabled', {
    kk: true,
    bd: true,
    xl: true
  })
  if (enabled[platform] === false) {
    throw new Error(`${ShareLink.label(platform)} 解析暂未开放`)
  }

  const drv = driver(platform)
  const account = await Accounts.pick(platform)
  const accountId = account ? account.id : 0

  // 提取码：用户显式传入优先，否则用链接里识别到的
  const effectivePwd = (opt.pwd || '').trim() || parsed.pwd

  let session: Session
  try {
    session = await drv.session(parsed.share_id, effectivePwd, account)
  } catch (e: any) {
    if (accountId > 0) await Accounts.markFailure(accountId, e?.message ?? String(e))
    throw e
  }

  // ---- BFS 展开目录树（免费，仅受 max_files_per_parse 安全上限约束）----
  const maxFiles = Math.max(1, await intConfig('max_files_per_parse', 500))
  const files: FileItem[] = []
  const dirs: FileItem[] = []
  let truncated = false
  let rootTitle = session.title ?? ''

  const queue: string[] = ['']
  const visited = new Set<string>()
  let guard = 0

  outer: while (queue.length > 0 && guard < 200) {
    const dirId = queue.shift()!
    const key = dirId === '' ? '__root__' : dirId
    if (visited.has(key)) continue
    visited.add(key)
    guard++

    const page = await drv.list(dirId, session, account)
    if (!rootTitle && page.title) rootTitle = page.title
    // 百度要靠列表响应里的 share_id / uk 才能转存
    if (page.meta?.share_id) {
      session.extra = session.extra ?? {}
      session.extra.baidu_share_id = String(page.meta.share_id)
      session.extra.baidu_uk = String(page.meta.uk ?? '')
    }

    for (const f of page.files) {
      if (f.is_dir) {
        dirs.push(f)
        queue.push(String(f.fid))
        continue
      }
      if (files.length >= maxFiles) {
        truncated = true
        break outer
      }
      files.push(f)
    }
  }

  if (files.length === 0) {
    throw new Error('该分享中没有可解析的文件')
  }

  return {
    parsed,
    platform: platform as Platform,
    drv,
    account,
    session,
    files,
    dirs,
    title: rootTitle,
    truncated,
    costMs: Date.now() - start
  }
}

// ------------------------------------------------------------------ 查询文件（免费）

export interface ListOptions extends OpenOptions {
  ip?: string
  ua?: string
}

/** 只列文件清单，不取直链、不扣额度 */
export async function listShare(opt: ListOptions): Promise<ResolveResult> {
  const ctx = await openShare(opt)
  const costMs = ctx.costMs

  const result: ResolveResult = {
    platform: ctx.platform,
    code: ShareLink.code(ctx.platform),
    label: ShareLink.label(ctx.platform),
    share_id: ctx.parsed.share_id,
    link: ctx.parsed.link,
    title: ctx.title,
    files: ctx.files,
    links: [],
    dir_count: ctx.dirs.length,
    file_count: ctx.files.length,
    cost: 0,
    truncated: ctx.truncated,
    link_errors: {},
    guest: ctx.account === null,
    account_label: ctx.account ? String(ctx.account.label ?? '') : '',
    cost_ms: costMs
  }

  await Logger.log({
    ip: opt.ip ?? '',
    platform: ctx.platform,
    share_id: ctx.parsed.share_id,
    link: ctx.parsed.link,
    title: ctx.title,
    file_count: ctx.files.length,
    cost: 0,
    subject: 'guest',
    status: 'ok',
    message: '仅查询文件（免费）',
    ua: opt.ua ?? '',
    cost_ms: costMs
  })

  return result
}

// ------------------------------------------------------------------ 解析直链（计费）

export interface LinkOptions extends OpenOptions {
  /** 已校验的额度对象 */
  quota: Quota
  /** 要取直链的文件序号（0 基，对应 listShare 返回的 files 顺序） */
  indexes: number[]
  ip?: string
  ua?: string
}

export interface LinkOutcome {
  links: Array<LinkItem & { index: number }>
  errors: Record<number, string>
  /** 本次实际消耗的额度 */
  cost: number
  /** 是否因额度不足而中途停止 */
  stopped: boolean
  /** 因额度不足而未处理的文件序号 */
  skipped: number[]
  file_count: number
  guest: boolean
  account_label: string
  truncated: boolean
  cost_ms: number
}

/**
 * 取指定文件的直链，按成功条数计费。
 * @throws QuotaExhausted 额度一开始就不够（需输入密钥）
 */
export async function resolveLinks(opt: LinkOptions): Promise<LinkOutcome> {
  const start = Date.now()

  // 额度前置检查：一条都取不了就直接拦，连会话都不建
  if (!opt.quota.available) throw new QuotaExhausted(opt.quota)

  const ctx = await openShare(opt)
  const { drv, account, session, files } = ctx
  const accountId = account ? account.id : 0
  const needAccount = drv.needAccount()

  // 去重 + 越界过滤 + 按原顺序排序
  const wanted = [...new Set(opt.indexes.filter((i) => Number.isInteger(i) && i >= 0 && i < files.length))].sort(
    (a, b) => a - b
  )

  const links: Array<LinkItem & { index: number }> = []
  const linkErrors: Record<number, string> = {}
  const skipped: number[] = []
  let cost = 0
  let stopped = false

  for (let n = 0; n < wanted.length; n++) {
    const idx = wanted[n]!
    if (stopped) {
      skipped.push(idx)
      continue
    }
    // 额度不足 → 立即停止，不再继续取剩余文件的直链
    if (opt.quota.remaining <= 0) {
      stopped = true
      skipped.push(idx)
      continue
    }

    const f = files[idx]!
    try {
      const l = await drv.link(f, session, account)
      // 先扣额度再交付：并发下若额度已被别处抢走，这条直链作废
      const paid = await opt.quota.consume(1)
      if (paid === 0) {
        stopped = true
        skipped.push(idx)
        continue
      }
      cost += paid
      links.push({
        index: idx,
        url: String(l.url ?? ''),
        filename: String(l.filename || f.name),
        size: Number(l.size || f.size) || 0,
        headers: l.headers ?? {},
        note: String(l.note ?? '')
      })
    } catch (e: any) {
      // 取链失败不扣额度
      const msg = e?.message ?? String(e)
      linkErrors[idx] = msg
      if (accountId > 0) await Accounts.markFailure(accountId, msg)
      // 第一个文件就失败且需要登录 → 大概率是凭证问题，不必逐个试
      if (needAccount && account === null && n === 0) {
        stopped = true
      }
    }
  }

  if (accountId > 0 && Object.keys(linkErrors).length === 0) {
    await Accounts.markSuccess(accountId)
  }
  if (cost > 0) await bumpTodayTotal(cost)
  await opt.quota.touch()

  const costMs = Date.now() - start
  const errorKeys = Object.keys(linkErrors)

  await Logger.log({
    ip: opt.ip ?? '',
    platform: ctx.platform,
    share_id: ctx.parsed.share_id,
    link: ctx.parsed.link,
    title: ctx.title,
    file_count: links.length,
    cost,
    subject: opt.quota.subject,
    status: errorKeys.length === 0 ? 'ok' : links.length === 0 ? 'fail' : 'partial',
    message: errorKeys.length === 0 ? '' : String(linkErrors[Number(errorKeys[0])] ?? ''),
    ua: opt.ua ?? '',
    cost_ms: costMs
  })

  return {
    links,
    errors: linkErrors,
    cost,
    stopped,
    skipped,
    file_count: files.length,
    guest: account === null,
    account_label: account ? String(account.label ?? '') : '',
    truncated: ctx.truncated,
    cost_ms: costMs
  }
}

// ------------------------------------------------------------------ 展示辅助

/** 前台展示用：把 files 与 links 合并成前端友好的行 */
export function toRows(result: ResolveResult): ResultRow[] {
  const linkMap = new Map<number, LinkItem & { index: number }>()
  for (const l of result.links) linkMap.set(l.index, l)

  return result.files.map((f, i) => {
    const l = linkMap.get(i)
    return {
      index: i,
      name: String(f.name),
      size: Number(f.size) || 0,
      size_h: humanSize(Number(f.size) || 0),
      mtime: String(f.mtime ?? ''),
      url: l ? String(l.url) : '',
      headers: l ? (l.headers ?? {}) : {},
      note: l ? String(l.note ?? '') : '',
      error: result.link_errors?.[i] ?? ''
    }
  })
}

export function humanSize(bytes: number): string {
  if (bytes <= 0) return '-'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const pow = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)))
  const val = bytes / 1024 ** pow
  return `${pow > 0 ? val.toFixed(2) : String(Math.round(val))} ${units[pow]}`
}

export type { Account }
