/**
 * 平台账号凭证管理。
 *
 * - 每个平台可配置多个凭证（Cookie / Token），按「失败次数最少 + 最近最少使用」轮询，
 *   降低单账号被风控的概率。
 * - 凭证在 Redis 里用 AES-256-GCM 加密存放（见 crypto），后台只回显脱敏值。
 * - 连续失败达到阈值的凭证会被自动停用，避免持续打无效请求。
 *
 * Redis 结构：
 *   yp:accts           Set，元素为凭证 id
 *   yp:acct:{id}       Hash，字段见 rowToAccount
 */

import type { Account, Platform } from '~/types'
import { decrypt, encrypt } from './crypto'
import { intConfig } from './config'
import { nextId, now, useStore } from './store'

const IDX = 'yp:accts'

function acctKey(id: number | string): string {
  return `yp:acct:${id}`
}

interface RawRow extends Record<string, string> {}

async function loadAll(platform = ''): Promise<RawRow[]> {
  const s = useStore()
  const ids = await s.smembers(IDX)
  const rows: RawRow[] = []
  for (const id of ids) {
    const row = await s.hgetall(acctKey(id))
    if (!row || !row.platform) {
      // 索引脏数据顺手清理
      await s.srem(IDX, id)
      continue
    }
    if (platform && row.platform !== platform) continue
    rows.push(row)
  }
  return rows
}

function rowToAccount(row: RawRow): Account {
  return {
    id: Number(row.id || '0'),
    platform: (row.platform || 'kk') as Platform,
    label: row.label || '',
    cookie: row.cookie || '',
    extra: {},
    enabled: row.enabled === '1',
    fail_count: Number(row.fail_count || '0'),
    last_used_at: Number(row.last_used_at || '0'),
    last_error: row.last_error || '',
    created_at: Number(row.created_at || '0')
  }
}

/** 取一个可用凭证；无可用凭证返回 null */
export async function pick(platform: string): Promise<Account | null> {
  const rows = await loadAll(platform)
  const usable = rows
    .map((row) => ({ row, acc: rowToAccount(row) }))
    .filter(({ acc }) => acc.enabled)
    .sort(
      (a, b) =>
        a.acc.fail_count - b.acc.fail_count ||
        a.acc.last_used_at - b.acc.last_used_at ||
        a.acc.id - b.acc.id
    )
  if (!usable.length) return null

  const { row, acc } = usable[0]!
  // ★ decrypt 现在对损坏数据抛 DecryptError：按「该凭证不可用」处理并跳过，
  //   不能让单个坏凭证把整个解析接口打成 500。
  let cookie = ''
  try {
    cookie = await decrypt(row.cookie || '')
  } catch (e: any) {
    console.error(`[yunpan][accounts] 凭证 #${acc.id} 的 Cookie 解密失败：${e?.message || e}，已跳过该凭证`)
    return null
  }
  let extra: Record<string, any> = {}
  try {
    const parsed = JSON.parse((await decrypt(row.extra || '')) || '{}')
    if (parsed && typeof parsed === 'object') extra = parsed
  } catch {
    extra = {}
  }
  acc.cookie = cookie
  acc.extra = extra
  return acc
}

/** 标记使用成功 */
export async function markSuccess(id: number): Promise<void> {
  if (id <= 0) return
  const s = useStore()
  await s.hset(acctKey(id), 'fail_count', '0')
  await s.hset(acctKey(id), 'last_used_at', String(now()))
  await s.hset(acctKey(id), 'last_error', '')
}

/** 标记使用失败；连续失败达到阈值自动停用 */
export async function markFailure(id: number, error: string): Promise<void> {
  if (id <= 0) return
  const s = useStore()
  const key = acctKey(id)
  const cur = Number((await s.hget(key, 'fail_count')) ?? '0') || 0
  const next = cur + 1
  const threshold = Math.max(1, await intConfig('account_fail_threshold', 3))

  await s.hset(key, 'fail_count', String(next))
  await s.hset(key, 'last_used_at', String(now()))
  await s.hset(key, 'last_error', String(error || '').slice(0, 200))
  if (next >= threshold) await s.hset(key, 'enabled', '0')
}

function mask(v: string): string {
  if (!v) return ''
  const chars = [...v]
  if (chars.length <= 12) return '*'.repeat(chars.length)
  return chars.slice(0, 6).join('') + '****' + chars.slice(-6).join('')
}

export interface AccountView {
  id: number
  platform: string
  label: string
  enabled: boolean
  fail_count: number
  last_used_at: number
  last_error: string
  created_at: number
  cookie_mask: string
  cookie_len: number
  has_cookie: boolean
  extra_keys: string[]
}

/** 列出凭证（脱敏，供后台展示） */
export async function list(platform = ''): Promise<AccountView[]> {
  const rows = await loadAll(platform)
  const out: AccountView[] = []
  for (const row of rows) {
    // ★ 损坏的凭证不应让整个后台列表 500：按「无法读取」处理，后台会显示为空
    let cookie = ''
    try {
      cookie = await decrypt(row.cookie || '')
    } catch (e: any) {
      console.error(`[yunpan][accounts] 凭证 #${row.id} 的 Cookie 解密失败：${e?.message || e}`)
    }
    let extra: Record<string, any> = {}
    try {
      const parsed = JSON.parse((await decrypt(row.extra || '')) || '{}')
      if (parsed && typeof parsed === 'object') extra = parsed
    } catch {
      extra = {}
    }
    const a = rowToAccount(row)
    out.push({
      id: a.id,
      platform: a.platform,
      label: a.label,
      enabled: a.enabled,
      fail_count: a.fail_count,
      last_used_at: a.last_used_at,
      last_error: a.last_error,
      created_at: a.created_at,
      cookie_mask: mask(cookie),
      cookie_len: cookie.length,
      has_cookie: cookie !== '',
      extra_keys: Object.keys(extra)
    })
  }
  out.sort((a, b) => (a.platform === b.platform ? a.id - b.id : a.platform < b.platform ? -1 : 1))
  return out
}

/** 新增或更新凭证。id=0 表示新增。 */
export async function save(
  id: number,
  platform: string,
  label: string,
  cookie: string,
  extra: Record<string, any> = {},
  enabled = true
): Promise<number> {
  const s = useStore()

  if (id > 0) {
    const key = acctKey(id)
    await s.hset(key, 'label', label)
    await s.hset(key, 'enabled', enabled ? '1' : '0')
    if (cookie !== '') {
      // 留空表示不修改原凭证
      await s.hset(key, 'cookie', await encrypt(cookie))
      await s.hset(key, 'extra', await encrypt(JSON.stringify(extra)))
      await s.hset(key, 'fail_count', '0')
      await s.hset(key, 'last_error', '')
    }
    return id
  }

  const newId = await nextId('acct')
  const key = acctKey(newId)
  await s.hset(key, 'id', String(newId))
  await s.hset(key, 'platform', platform)
  await s.hset(key, 'label', label)
  await s.hset(key, 'cookie', await encrypt(cookie))
  await s.hset(key, 'extra', await encrypt(JSON.stringify(extra)))
  await s.hset(key, 'enabled', enabled ? '1' : '0')
  await s.hset(key, 'fail_count', '0')
  await s.hset(key, 'last_used_at', '0')
  await s.hset(key, 'last_error', '')
  await s.hset(key, 'created_at', String(now()))
  await s.sadd(IDX, String(newId))
  return newId
}

export async function toggle(id: number, enabled: boolean): Promise<void> {
  const s = useStore()
  await s.hset(acctKey(id), 'enabled', enabled ? '1' : '0')
  await s.hset(acctKey(id), 'fail_count', '0')
}

export async function remove(id: number): Promise<void> {
  const s = useStore()
  await s.del(acctKey(id))
  await s.srem(IDX, String(id))
}

/** 各平台可用凭证数量（前台 / 后台展示） */
export async function availability(): Promise<Record<string, number>> {
  const rows = await loadAll()
  const out: Record<string, number> = { kk: 0, bd: 0, xl: 0 }
  for (const row of rows) {
    if (row.enabled !== '1') continue
    if (row.platform in out) out[row.platform]! += 1
  }
  return out
}
