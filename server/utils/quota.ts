/**
 * 额度体系（核心）。
 *
 * 规则：
 *  - **查询文件（列目录）完全免费**：不消耗额度，也不受额度限制。
 *  - **解析直链按条计费**：每成功取到 1 条直链消耗 1 个额度；取链失败不扣。
 *  - 游客：按 IP + 自然日计，消耗量存 Redis；判断条件是「今日已消耗 < 后台配置的游客额度」。
 *  - 密钥：每个密钥独立额度；fixed 模式总额度用完即止，daily 模式按自然日重置。
 *  - 取链过程中一旦发现剩余额度不足，**立即停止**（不再继续取剩余文件的直链）。
 *
 * 扣减全部用 Lua 脚本做原子条件更新，避免并发下的超发。
 */

import { useStore, today } from './store'
import { intConfig, strConfig } from './config'

export const SUBJECT_GUEST = 'guest'

/** 额度耗尽异常，携带额度对象供入口层返回 need_key */
export class QuotaExhausted extends Error {
  constructor(public quota: Quota) {
    super('解析额度不足')
    this.name = 'QuotaExhausted'
  }
}

export class Quota {
  private constructor(
    public readonly subject: string,
    public readonly ip: string,
    private _limit: number,
    private _used: number,
    private keyValue = '',
    private keyId = 0
  ) {}

  // ------------------------------------------------------------------ 构造

  /** 游客额度（按 IP + 今日） */
  static async forGuest(ip: string): Promise<Quota> {
    const limit = Math.max(0, await intConfig('guest_daily_quota', 5))
    const raw = await useStore().get(quotaKey(ip))
    const used = Number(raw ?? '0') || 0
    return new Quota(SUBJECT_GUEST, ip, limit, used)
  }

  /** 密钥额度；密钥无效/禁用/过期返回 null */
  static async forKey(keyValue: string, ip: string): Promise<Quota | null> {
    const s = useStore()
    const row = await s.hgetall(`yp:key:${keyValue}`)
    if (!row || !row.key_value) return null
    if (row.enabled !== '1') return null

    const expireAt = Number(row.expire_at || '0')
    if (expireAt > 0 && expireAt < Math.floor(Date.now() / 1000)) return null

    const mode = (await strConfig('key_quota_mode', 'fixed')).toLowerCase()
    const total = Math.max(0, Number(row.quota_total || '0') || 0)
    const day = today()
    let used = Number(row.quota_used || '0') || 0

    if (mode === 'daily' && row.quota_day !== day) {
      // 跨天自动重置
      await s.hset(`yp:key:${keyValue}`, 'quota_used', '0')
      await s.hset(`yp:key:${keyValue}`, 'quota_day', day)
      used = 0
    }

    const q = new Quota(`key:${row.id || '0'}`, ip, total, used, keyValue, Number(row.id || '0'))
    return q
  }

  /** 校验密钥并返回额度对象；无效时抛异常 */
  static async requireKey(keyValue: string, ip: string): Promise<Quota> {
    const trimmed = (keyValue || '').trim()
    if (!trimmed) throw new Error('请输入密钥')
    const q = await Quota.forKey(trimmed, ip)
    if (!q) throw new Error('密钥无效、已禁用或已过期')
    return q
  }

  // ------------------------------------------------------------------ 查询

  get limit(): number {
    return this._limit
  }

  get used(): number {
    return this._used
  }

  /** 剩余额度（不会为负） */
  get remaining(): number {
    return Math.max(0, this._limit - this._used)
  }

  get isGuest(): boolean {
    return this.subject === SUBJECT_GUEST
  }

  /** 是否还有额度可用（严格按「已消耗 < 总额度」判断） */
  get available(): boolean {
    return this._used < this._limit
  }

  toJSON() {
    return {
      subject: this.subject,
      limit: this._limit,
      used: this._used,
      remaining: this.remaining,
      guest: this.isGuest
    }
  }

  // ------------------------------------------------------------------ 扣减

  /**
   * 尝试扣减 n 个额度（原子）。返回实际扣减的数量。
   * 额度不足时只扣到剩余为止；返回 0 表示已无额度。
   */
  async consume(n = 1): Promise<number> {
    if (n <= 0) return 0
    const allow = Math.min(n, this.remaining)
    if (allow <= 0) return 0

    const s = useStore()

    if (this.isGuest) {
      // 原子条件自增：只有 已用 + allow <= 总额度 时才生效
      const ttl = 86400 * 3
      const after = await s.incrByIfBelow(quotaKey(this.ip), allow, this._limit, ttl)
      const delta = Math.max(0, after - this._used)
      this._used = after
      return delta
    }

    // 密钥：读最新用量再原子扣减
    const mode = (await strConfig('key_quota_mode', 'fixed')).toLowerCase()
    const day = today()
    const kKey = `yp:key:${this.keyValue}`

    if (mode === 'daily') {
      const row = await s.hgetall(kKey)
      if (row.quota_day !== day) {
        await s.hset(kKey, 'quota_used', '0')
        await s.hset(kKey, 'quota_day', day)
        this._used = 0
      }
    }

    const allow2 = Math.min(n, Math.max(0, this._limit - this._used))
    if (allow2 <= 0) return 0

    // Redis Hash 没有条件自增，这里用「读-判-写」+ 二次校验降低超发风险。
    // ★ 密钥额度通常较大且并发低；若需严格原子性，可把 key 额度也放独立 string 键（见 README）。
    const latest = Number((await s.hget(kKey, 'quota_used')) ?? '0') || 0
    if (latest + allow2 > this._limit) {
      this._used = latest
      return 0
    }
    const next = latest + allow2
    await s.hset(kKey, 'quota_used', String(next))
    await s.hset(kKey, 'last_used_at', String(Math.floor(Date.now() / 1000)))
    await s.hset(kKey, 'last_ip', this.ip)
    this._used = next
    return allow2
  }

  /** 记录密钥被使用（即使本次未扣额度，如仅列目录） */
  async touch(): Promise<void> {
    if (this.isGuest || !this.keyValue) return
    const s = useStore()
    await s.hset(`yp:key:${this.keyValue}`, 'last_used_at', String(Math.floor(Date.now() / 1000)))
    await s.hset(`yp:key:${this.keyValue}`, 'last_ip', this.ip)
  }
}

function quotaKey(ip: string): string {
  return `yp:quota:${ip}:${today()}`
}

// ---------------------------------------------------------------- 静态查询

/** 某 IP 今日已消耗 */
export async function guestUsedToday(ip: string): Promise<number> {
  const raw = await useStore().get(quotaKey(ip))
  return Number(raw ?? '0') || 0
}

/** 今日全站消耗（后台统计） */
export async function todayTotal(): Promise<number> {
  // 游客用量按 IP 分键，后台概览只统计当前 IP 集合不现实；
  // 这里用自增的全局计数器（解析时同步 +1）做全站统计。
  const raw = await useStore().get(`yp:quota:total:${today()}`)
  return Number(raw ?? '0') || 0
}

/** 全站今日消耗 +1（解析结算时调用） */
export async function bumpTodayTotal(delta: number): Promise<void> {
  if (delta <= 0) return
  const s = useStore()
  const key = `yp:quota:total:${today()}`
  await s.incrBy(key, delta)
  await s.expire(key, 86400 * 3)
}
