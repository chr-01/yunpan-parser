/**
 * 解析记录：写入 logs，并提供后台查询与统计。
 *
 * 记录本身不含 Cookie / Token / 直链，只保留排错与统计所需的最小字段。
 *
 * Redis 结构：
 *   yp:logs          List，元素为记录 id（LPUSH 新记录，LTRIM 保留上限）
 *   yp:log:{id}      Hash，记录字段
 *   yp:logcount      累计写入条数（自增，含被裁剪掉的）
 */

import { nextId, now, today, useStore } from './store'
import { todayTotal } from './quota'

const IDX = 'yp:logs'
const COUNT_KEY = 'yp:logcount'
/** 最多保留的记录条数（Upstash 免费额度有限，避免无限增长） */
const MAX_KEEP = 2000

export interface LogInput {
  ip?: string
  platform?: string
  share_id?: string
  link?: string
  title?: string
  file_count?: number
  cost?: number
  subject?: string
  status?: string
  message?: string
  ua?: string
  cost_ms?: number
}

export interface LogRow {
  id: number
  ip: string
  platform: string
  share_id: string
  link: string
  title: string
  file_count: number
  cost: number
  subject: string
  status: string
  message: string
  ua: string
  cost_ms: number
  created_at: number
}

function stripPwd(link: string): string {
  // 链接里可能带提取码，记录时抹掉，避免长期留存他人分享的口令
  return link.replace(/[?&](?:pwd|passcode|password)=[A-Za-z0-9]+/gi, '').slice(0, 300)
}

/** 写入一条解析记录 */
export async function log(data: LogInput): Promise<number> {
  const s = useStore()
  const id = await nextId('log')
  const key = `yp:log:${id}`

  const fields: Record<string, string> = {
    id: String(id),
    ip: String(data.ip ?? '').slice(0, 64),
    platform: String(data.platform ?? '').slice(0, 8),
    share_id: String(data.share_id ?? '').slice(0, 128),
    link: stripPwd(String(data.link ?? '')),
    title: String(data.title ?? '').slice(0, 200),
    file_count: String(Number(data.file_count ?? 0) || 0),
    cost: String(Number(data.cost ?? 0) || 0),
    subject: String(data.subject ?? 'guest').slice(0, 32),
    status: String(data.status ?? 'ok').slice(0, 16),
    message: String(data.message ?? '').slice(0, 300),
    ua: String(data.ua ?? '').slice(0, 200),
    cost_ms: String(Number(data.cost_ms ?? 0) || 0),
    created_at: String(now())
  }

  for (const [f, v] of Object.entries(fields)) await s.hset(key, f, v)
  // 记录 30 天后自动过期
  await s.expire(key, 86400 * 30)

  await s.lpush(IDX, String(id))
  await s.incrBy(COUNT_KEY, 1)

  const len = await s.llen(IDX)
  if (len > MAX_KEEP) await s.ltrim(IDX, 0, MAX_KEEP - 1)

  return id
}

function rowOf(h: Record<string, string>): LogRow {
  return {
    id: Number(h.id || '0'),
    ip: h.ip || '',
    platform: h.platform || '',
    share_id: h.share_id || '',
    link: h.link || '',
    title: h.title || '',
    file_count: Number(h.file_count || '0'),
    cost: Number(h.cost || '0'),
    subject: h.subject || 'guest',
    status: h.status || 'ok',
    message: h.message || '',
    ua: h.ua || '',
    cost_ms: Number(h.cost_ms || '0'),
    created_at: Number(h.created_at || '0')
  }
}

export interface LogFilter {
  platform?: string
  status?: string
  ip?: string
  keyword?: string
  date_from?: string
  date_to?: string
}

function toTs(date: string, end: boolean): number {
  const t = Date.parse(`${date}T${end ? '23:59:59' : '00:00:00'}`)
  return Number.isNaN(t) ? 0 : Math.floor(t / 1000)
}

function match(row: LogRow, f: LogFilter): boolean {
  if (f.platform && row.platform !== f.platform) return false
  if (f.status && row.status !== f.status) return false
  if (f.ip && !row.ip.includes(f.ip)) return false
  if (f.keyword) {
    const kw = f.keyword.toLowerCase()
    const hit =
      row.title.toLowerCase().includes(kw) ||
      row.share_id.toLowerCase().includes(kw) ||
      row.link.toLowerCase().includes(kw)
    if (!hit) return false
  }
  if (f.date_from) {
    const from = toTs(f.date_from, false)
    if (from > 0 && row.created_at < from) return false
  }
  if (f.date_to) {
    const to = toTs(f.date_to, true)
    if (to > 0 && row.created_at > to) return false
  }
  return true
}

/**
 * 后台分页查询。
 * ★ Redis 无二级索引，这里取最近 MAX_KEEP 条在内存里过滤后分页。
 */
export async function query(
  filter: LogFilter = {},
  page = 1,
  pageSize = 20
): Promise<{ rows: LogRow[]; total: number; page: number; pages: number }> {
  const s = useStore()
  const ids = await s.lrange(IDX, 0, MAX_KEEP - 1)

  const all: LogRow[] = []
  for (const id of ids) {
    const h = await s.hgetall(`yp:log:${id}`)
    if (!h || !h.id) {
      // 已被 TTL 清掉：顺手从索引里摘除
      await s.lrem(IDX, id)
      continue
    }
    const row = rowOf(h)
    if (match(row, filter)) all.push(row)
  }
  all.sort((a, b) => b.id - a.id)

  const total = all.length
  pageSize = Math.max(1, Math.min(200, pageSize))
  const pages = Math.max(1, Math.ceil(total / pageSize))
  page = Math.max(1, Math.min(page, pages))
  const offset = (page - 1) * pageSize

  return { rows: all.slice(offset, offset + pageSize), total, page, pages }
}

/** 顶部统计卡片 */
export async function stats(): Promise<Record<string, any>> {
  const s = useStore()
  const ids = await s.lrange(IDX, 0, MAX_KEEP - 1)

  const rows: LogRow[] = []
  for (const id of ids) {
    const h = await s.hgetall(`yp:log:${id}`)
    if (h && h.id) rows.push(rowOf(h))
  }

  // 近 7 天趋势
  const trendMap = new Map<string, number>()
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10)
    trendMap.set(d, 0)
  }

  const byPlatform: Record<string, number> = {}
  let todayCount = 0
  let okToday = 0
  let filesToday = 0

  const day = today()
  for (const r of rows) {
    const d = new Date(r.created_at * 1000).toISOString().slice(0, 10)
    byPlatform[r.platform] = (byPlatform[r.platform] || 0) + 1
    if (trendMap.has(d)) trendMap.set(d, (trendMap.get(d) || 0) + 1)
    if (d === day) {
      todayCount++
      if (r.status === 'ok') okToday++
      filesToday += r.file_count
    }
  }

  const totalWritten = Number((await s.get(COUNT_KEY)) ?? '0') || 0

  return {
    total: Math.max(totalWritten, rows.length),
    kept: rows.length,
    today: todayCount,
    ok_today: okToday,
    files_today: filesToday,
    quota_today: await todayTotal(),
    by_platform: byPlatform,
    trend: [...trendMap.entries()].map(([d, count]) => ({ day: d, count }))
  }
}

/** 删除单条 */
export async function remove(id: number): Promise<void> {
  const s = useStore()
  await s.del(`yp:log:${id}`)
  await s.lrem(IDX, String(id))
}

/** 清空 */
export async function truncate(): Promise<void> {
  const s = useStore()
  const ids = await s.lrange(IDX, 0, MAX_KEEP - 1)
  for (const id of ids) await s.del(`yp:log:${id}`)
  await s.del(IDX)
}

/** 清理 N 天前的记录 */
export async function prune(days: number): Promise<{ scanned: number; removed: number }> {
  const s = useStore()
  const ids = await s.lrange(IDX, 0, MAX_KEEP - 1)
  const cutoff = now() - days * 86400
  let removed = 0

  for (const id of ids) {
    const h = await s.hgetall(`yp:log:${id}`)
    if (!h || !h.id || Number(h.created_at || '0') < cutoff) {
      await s.del(`yp:log:${id}`)
      await s.lrem(IDX, id)
      removed++
    }
  }

  return { scanned: ids.length, removed }
}
