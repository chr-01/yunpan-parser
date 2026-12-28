/**
 * 密钥（额度卡）管理。
 *
 * Redis 结构：
 *   yp:keys            Set，元素为密钥明文（密钥本身即主键，查找 O(1)）
 *   yp:key:{keyValue}  Hash，字段：id / note / quota_total / quota_used / quota_day
 *                            / enabled / expire_at / created_at / last_used_at / last_ip
 */

import { readableKey } from './crypto'
import { nextId, now, today, useStore } from './store'

const IDX = 'yp:keys'

export interface KeyRow {
  id: number
  key_value: string
  note: string
  quota_total: number
  quota_used: number
  quota_day: string
  enabled: boolean
  expire_at: number
  created_at: number
  last_used_at: number
  last_ip: string
  remaining: number
  expired: boolean
  key_mask: string
}

function toRow(h: Record<string, string>): KeyRow {
  const total = Number(h.quota_total || '0')
  const used = Number(h.quota_used || '0')
  const expireAt = Number(h.expire_at || '0')
  return {
    id: Number(h.id || '0'),
    key_value: h.key_value || '',
    note: h.note || '',
    quota_total: total,
    quota_used: used,
    quota_day: h.quota_day || '',
    enabled: h.enabled === '1',
    expire_at: expireAt,
    created_at: Number(h.created_at || '0'),
    last_used_at: Number(h.last_used_at || '0'),
    last_ip: h.last_ip || '',
    remaining: Math.max(0, total - used),
    expired: expireAt > 0 && expireAt < now(),
    key_mask: (h.key_value || '').slice(0, 6) + '****' + (h.key_value || '').slice(-4)
  }
}

export async function list(): Promise<KeyRow[]> {
  const s = useStore()
  const values = await s.smembers(IDX)
  const rows: KeyRow[] = []
  for (const v of values) {
    const h = await s.hgetall(`yp:key:${v}`)
    if (!h || !h.key_value) {
      await s.srem(IDX, v)
      continue
    }
    rows.push(toRow(h))
  }
  rows.sort((a, b) => b.id - a.id)
  return rows
}

export async function create(opts: {
  note?: string
  quota: number
  days?: number
  key_value?: string
}): Promise<string> {
  const s = useStore()
  const custom = (opts.key_value || '').trim()
  let keyValue: string

  if (custom) {
    if (custom.length < 8 || custom.length > 64) throw new Error('自定义密钥长度需在 8-64 位之间')
    if (!/^[A-Za-z0-9_-]+$/.test(custom)) throw new Error('自定义密钥只能包含字母、数字、下划线与连字符')
    if (await s.hgetall(`yp:key:${custom}`).then((r) => !!r.key_value)) {
      throw new Error('密钥已存在，请换一个')
    }
    keyValue = custom
  } else {
    keyValue = readableKey()
  }

  const id = await nextId('key')
  const key = `yp:key:${keyValue}`
  const fields: Record<string, string> = {
    id: String(id),
    key_value: keyValue,
    note: (opts.note || '').trim(),
    quota_total: String(Math.max(0, opts.quota || 0)),
    quota_used: '0',
    quota_day: today(),
    enabled: '1',
    expire_at: String(opts.days && opts.days > 0 ? now() + opts.days * 86400 : 0),
    created_at: String(now()),
    last_used_at: '0',
    last_ip: ''
  }
  for (const [f, v] of Object.entries(fields)) await s.hset(key, f, v)
  await s.sadd(IDX, keyValue)
  return keyValue
}

export async function update(
  id: number,
  patch: { quota?: number; note?: string; enabled?: boolean; reset_used?: boolean }
): Promise<void> {
  const s = useStore()
  const values = await s.smembers(IDX)
  let target = ''
  for (const v of values) {
    const h = await s.hget(`yp:key:${v}`, 'id')
    if (h === String(id)) {
      target = v
      break
    }
  }
  if (!target) throw new Error('密钥不存在')

  const key = `yp:key:${target}`
  let changed = false
  if (patch.quota !== undefined) {
    await s.hset(key, 'quota_total', String(Math.max(0, Number(patch.quota) || 0)))
    changed = true
  }
  if (patch.note !== undefined) {
    await s.hset(key, 'note', String(patch.note).trim())
    changed = true
  }
  if (patch.enabled !== undefined) {
    await s.hset(key, 'enabled', patch.enabled ? '1' : '0')
    changed = true
  }
  if (patch.reset_used) {
    await s.hset(key, 'quota_used', '0')
    await s.hset(key, 'quota_day', today())
    changed = true
  }
  if (!changed) throw new Error('没有需要更新的内容')
}

export async function remove(id: number): Promise<void> {
  const s = useStore()
  const values = await s.smembers(IDX)
  for (const v of values) {
    if ((await s.hget(`yp:key:${v}`, 'id')) === String(id)) {
      await s.del(`yp:key:${v}`)
      await s.srem(IDX, v)
      return
    }
  }
}
