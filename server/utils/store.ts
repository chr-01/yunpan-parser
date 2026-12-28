/**
 * Upstash Redis 存储层。
 *
 * 设计取舍（对齐 PHP 版的 SQLite 表结构，但换成 KV）：
 *  - 配置：Hash `yp:settings`（field = 键，value = 字符串）
 *  - 额度：游客用 `yp:quota:{ip}:{day}`（INCRBY 原子扣减 + EXPIRE）
 *  - 密钥：Hash `yp:key:{keyValue}` + Set `yp:keys` 索引
 *  - 凭证：Hash `yp:acct:{id}` + Set `yp:accts` 索引 + 自增 ID
 *  - 记录：List `yp:logs`（LPUSH 截断长度）+ Hash `yp:log:{id}`
 *  - 会话：`yp:sess:{tokenHash}`（TTL 自动过期）
 *  - 限流：`yp:rl:{ip}:{action}:{minute}`（INCR + EXPIRE 60）
 *
 * ★ 环境变量（两种命名都认，按优先级取第一个可用的）：
 *     1. UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
 *        —— 在 Vercel Marketplace 里搜 "Upstash Redis"（非 "Upstash for Redis"）时注入
 *     2. KV_REST_API_URL / KV_REST_API_TOKEN
 *        —— Vercel 侧边栏 Storage → Create → Upstash 创建并 Connect 后自动注入（★ 截图里那套）
 *     注意：同批注入的 REDIS_URL / KV_URL 是 redis:// 协议，REST 客户端用不了，不要用。
 *
 * ★ 生产环境（VERCEL 或 NODE_ENV=production）缺任一变量 → 直接抛错，绝不静默降级成内存存储
 *   （内存存储在 Serverless 下每次冷启动都丢光配置、额度与记录）。
 *   构建期另有 scripts/check-db-env.mjs 提前拦一道，让 Vercel 部署直接失败并给出引导。
 *   仅本地开发（npm run dev）或显式 ALLOW_MEMORY_STORE=1 时才允许内存兜底。
 */

import { Redis } from '@upstash/redis'

export interface KVStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string, ttlSeconds?: number): Promise<void>
  del(key: string): Promise<void>
  incrBy(key: string, delta: number): Promise<number>
  expire(key: string, ttlSeconds: number): Promise<void>
  ttl(key: string): Promise<number>
  hget(key: string, field: string): Promise<string | null>
  hset(key: string, field: string, value: string): Promise<void>
  hgetall(key: string): Promise<Record<string, string>>
  hdel(key: string, field: string): Promise<void>
  sadd(key: string, member: string): Promise<void>
  srem(key: string, member: string): Promise<void>
  smembers(key: string): Promise<string[]>
  lpush(key: string, value: string): Promise<void>
  lrem(key: string, value: string): Promise<void>
  lrange(key: string, start: number, stop: number): Promise<string[]>
  ltrim(key: string, start: number, stop: number): Promise<void>
  llen(key: string): Promise<number>
  /** 原子：仅当条件成立时增加（用于额度扣减的防超发） */
  incrByIfBelow(key: string, delta: number, limit: number, ttlSeconds?: number): Promise<number>
}

// ---------------------------------------------------------------- 内存降级实现

class MemoryStore implements KVStore {
  private kv = new Map<string, { v: string; exp: number }>()
  private hash = new Map<string, Map<string, string>>()
  // ★ 字段名不能叫 set / get / del（会遮蔽同名方法）
  private sets = new Map<string, Set<string>>()
  private lists = new Map<string, string[]>()

  private alive(key: string): { v: string; exp: number } | null {
    const rec = this.kv.get(key)
    if (!rec) return null
    if (rec.exp > 0 && rec.exp < Date.now() / 1000) {
      this.kv.delete(key)
      return null
    }
    return rec
  }

  async get(key: string) {
    return this.alive(key)?.v ?? null
  }

  async set(key: string, value: string, ttl = 0) {
    this.kv.set(key, { v: value, exp: ttl > 0 ? Date.now() / 1000 + ttl : 0 })
  }

  async del(key: string) {
    this.kv.delete(key)
    this.hash.delete(key)
    this.sets.delete(key)
    this.lists.delete(key)
  }

  async incrBy(key: string, delta: number) {
    const cur = Number(this.alive(key)?.v ?? '0') || 0
    const next = cur + delta
    const exp = this.alive(key)?.exp ?? 0
    this.kv.set(key, { v: String(next), exp })
    return next
  }

  async expire(key: string, ttl: number) {
    const rec = this.alive(key)
    if (rec) this.kv.set(key, { v: rec.v, exp: Date.now() / 1000 + ttl })
  }

  async ttl(key: string) {
    const rec = this.alive(key)
    if (!rec) return -2
    if (rec.exp === 0) return -1
    return Math.max(0, Math.round(rec.exp - Date.now() / 1000))
  }

  async hget(key: string, field: string) {
    return this.hash.get(key)?.get(field) ?? null
  }

  async hset(key: string, field: string, value: string) {
    if (!this.hash.has(key)) this.hash.set(key, new Map())
    this.hash.get(key)!.set(field, value)
  }

  async hgetall(key: string) {
    const m = this.hash.get(key)
    if (!m) return {}
    return Object.fromEntries(m.entries())
  }

  async hdel(key: string, field: string) {
    this.hash.get(key)?.delete(field)
  }

  async sadd(key: string, member: string) {
    if (!this.sets.has(key)) this.sets.set(key, new Set())
    this.sets.get(key)!.add(member)
  }

  async srem(key: string, member: string) {
    this.sets.get(key)?.delete(member)
  }

  async smembers(key: string) {
    return [...(this.sets.get(key) ?? [])]
  }

  async lpush(key: string, value: string) {
    if (!this.lists.has(key)) this.lists.set(key, [])
    this.lists.get(key)!.unshift(value)
  }

  async lrem(key: string, value: string) {
    const arr = this.lists.get(key)
    if (!arr) return
    this.lists.set(
      key,
      arr.filter((x) => x !== value)
    )
  }

  async lrange(key: string, start: number, stop: number) {
    const arr = this.lists.get(key) ?? []
    const end = stop < 0 ? arr.length + stop + 1 : stop + 1
    return arr.slice(start, end)
  }

  async ltrim(key: string, start: number, stop: number) {
    const arr = this.lists.get(key) ?? []
    const end = stop < 0 ? arr.length + stop + 1 : stop + 1
    this.lists.set(key, arr.slice(start, end))
  }

  async llen(key: string) {
    return (this.lists.get(key) ?? []).length
  }

  async incrByIfBelow(key: string, delta: number, limit: number, ttl = 0) {
    const cur = Number(this.alive(key)?.v ?? '0') || 0
    if (cur + delta > limit) return cur
    const next = cur + delta
    const exp = this.alive(key)?.exp ?? 0
    this.kv.set(key, { v: String(next), exp: ttl > 0 && exp === 0 ? Date.now() / 1000 + ttl : exp })
    return next
  }
}

// ---------------------------------------------------------------- Upstash 实现

class UpstashStore implements KVStore {
  constructor(private r: Redis) {}

  async get(key: string) {
    const v = await this.r.get<string>(key)
    return v === null || v === undefined ? null : String(v)
  }

  async set(key: string, value: string, ttl = 0) {
    if (ttl > 0) await this.r.set(key, value, { ex: ttl })
    else await this.r.set(key, value)
  }

  async del(key: string) {
    await this.r.del(key)
  }

  async incrBy(key: string, delta: number) {
    return await this.r.incrby(key, delta)
  }

  async expire(key: string, ttl: number) {
    await this.r.expire(key, ttl)
  }

  async ttl(key: string) {
    return await this.r.ttl(key)
  }

  async hget(key: string, field: string) {
    const v = await this.r.hget<string>(key, field)
    return v === null || v === undefined ? null : String(v)
  }

  async hset(key: string, field: string, value: string) {
    await this.r.hset(key, { [field]: value })
  }

  async hgetall(key: string) {
    const raw = await this.r.hgetall<Record<string, string> | string[]>(key)
    if (!raw) return {}
    // ★ 关闭 automaticDeserialization 后，SDK 的 hgetall 返回**扁平数组**
    //   ["field1", "val1", "field2", "val2", ...]（空 key 返回 []），
    //   而不是对象。必须在这里转成对象，否则上层 Object.entries 会拿到
    //   索引对（"0"→"field1"），配置全部读不出来 —— 曾因此导致
    //   「配置全部退回默认值 / 管理员密码读不到」。
    if (Array.isArray(raw)) {
      const out: Record<string, string> = {}
      for (let i = 0; i + 1 < raw.length; i += 2) {
        out[String(raw[i])] = String(raw[i + 1] ?? '')
      }
      return out
    }
    return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, String(v)]))
  }

  async hdel(key: string, field: string) {
    await this.r.hdel(key, field)
  }

  async sadd(key: string, member: string) {
    await this.r.sadd(key, member)
  }

  async srem(key: string, member: string) {
    await this.r.srem(key, member)
  }

  async smembers(key: string) {
    const v = await this.r.smembers(key)
    return Array.isArray(v) ? v.map(String) : []
  }

  async lpush(key: string, value: string) {
    await this.r.lpush(key, value)
  }

  async lrem(key: string, value: string) {
    await this.r.lrem(key, 0, value)
  }

  async lrange(key: string, start: number, stop: number) {
    const v = await this.r.lrange(key, start, stop)
    return Array.isArray(v) ? v.map(String) : []
  }

  async ltrim(key: string, start: number, stop: number) {
    await this.r.ltrim(key, start, stop)
  }

  async llen(key: string) {
    return await this.r.llen(key)
  }

  /**
   * 原子条件自增：用 Lua 脚本保证「已用 + delta <= limit」才写入。
   * ★ 这是额度防超发的关键 —— 不能用 GET + 判断 + SET（非原子，并发必超发）。
   */
  async incrByIfBelow(key: string, delta: number, limit: number, ttl = 0) {
    const script = `
      local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
      local delta = tonumber(ARGV[1])
      local limit = tonumber(ARGV[2])
      local ttl = tonumber(ARGV[3])
      if cur + delta > limit then
        return cur
      end
      local next = redis.call('INCRBY', KEYS[1], delta)
      if ttl > 0 and redis.call('TTL', KEYS[1]) < 0 then
        redis.call('EXPIRE', KEYS[1], ttl)
      end
      return next
    `
    const res = await this.r.eval(script, [key], [String(delta), String(limit), String(ttl)])
    return Number(res)
  }
}

// ---------------------------------------------------------------- 单例

let store: KVStore | null = null

/** 缺失数据库变量时抛出的错误（信息面向部署者，直接可复制照做） */
export class MissingDatabaseEnvError extends Error {
  readonly missing: string[]
  constructor(missing: string[]) {
    super(buildMissingEnvMessage(missing))
    this.name = 'MissingDatabaseEnvError'
    this.missing = missing
  }
}

function buildMissingEnvMessage(missing: string[]): string {
  return [
    '',
    '╔══════════════════════════════════════════════════════════════════╗',
    '║  部署失败：未检测到 Upstash Redis 环境变量                        ║',
    '╚══════════════════════════════════════════════════════════════════╝',
    '',
    `缺少：${missing.join('、')}`,
    '',
    '本项目必须连接 Upstash Redis 才能运行（配置、额度、密钥、解析记录都存在里面）。',
    '',
    '解决步骤：',
    '  1. 打开 Vercel 项目 → 左侧菜单 Storage',
    '  2. 点 Create → 选 Upstash（免费 Free 套餐即可）',
    '  3. 创建完成后回到该数据库页面，点右上角「Connect to Project」',
    '  4. 选中本项目并确认（会自动注入 KV_REST_API_URL / KV_REST_API_TOKEN）',
    '  5. 回到 Deployments → 右上角 Redeploy 重新部署',
    '',
    '若你是在别处自建的 Upstash 数据库，也可手动在',
    'Project Settings → Environment Variables 里添加：',
    '  KV_REST_API_URL    = https://xxx.upstash.io',
    '  KV_REST_API_TOKEN  = xxxxxxxxxxxxxxxx',
    '（或旧命名 UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN）',
    ''
  ].join('\n')
}

/** 读取数据库连接参数（两种命名都认） */
function readDbEnv(): { url: string; token: string; source: string; missing: string[] } {
  const candidates: Array<[string, string]> = [
    ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
    ['KV_REST_API_URL', 'KV_REST_API_TOKEN']
  ]
  for (const [uKey, tKey] of candidates) {
    const url = (process.env[uKey] || '').trim()
    const token = (process.env[tKey] || '').trim()
    if (url && token) return { url, token, source: uKey, missing: [] }
  }

  // 拼出「缺了什么」：区分「完全没配」与「只配了一半」
  const anyUrl = candidates.some(([u]) => (process.env[u] || '').trim())
  const anyToken = candidates.some(([, t]) => (process.env[t] || '').trim())
  if (!anyUrl && !anyToken) return { url: '', token: '', source: '', missing: ['KV_REST_API_URL', 'KV_REST_API_TOKEN'] }
  if (!anyUrl) return { url: '', token: '', source: '', missing: ['KV_REST_API_URL'] }
  if (!anyToken) return { url: '', token: '', source: '', missing: ['KV_REST_API_TOKEN'] }
  // URL 与 TOKEN 来自不同命名组（配混了）
  return { url: '', token: '', source: '', missing: ['KV_REST_API_URL 与 KV_REST_API_TOKEN 需成对出现'] }
}

/** 是否处于生产环境（Vercel 或 NODE_ENV=production） */
function isProductionEnv(): boolean {
  return !!process.env.VERCEL || process.env.NODE_ENV === 'production'
}

/** 是否允许内存兜底（仅本地开发，或显式 ALLOW_MEMORY_STORE=1） */
function memoryAllowed(): boolean {
  return !isProductionEnv() || process.env.ALLOW_MEMORY_STORE === '1'
}

export function useStore(): KVStore {
  if (store) return store

  const env = readDbEnv()

  if (env.url && env.token) {
    // ★ 必须关掉 SDK 的自动 JSON 反序列化。
    //   @upstash/redis 默认 automaticDeserialization=true，get() 会把存进去的 JSON 字符串
    //   自动 JSON.parse 成对象；而本层的 KVStore 接口约定「值一律是字符串」，
    //   于是 String(对象) 会得到 "[object Object]"，上层再 JSON.parse 就抛异常。
    //   症状：后台登录成功、Cookie 正常下发，但查会话恒定 401，被无限踢回登录页。
    //   关掉后读写都是原始字符串，与 MemoryStore 行为完全一致。
    store = new UpstashStore(
      new Redis({ url: env.url, token: env.token, automaticDeserialization: false })
    )
    return store as KVStore
  }

  // ★ 生产环境缺变量：直接抛错，绝不静默降级
  if (!memoryAllowed()) {
    throw new MissingDatabaseEnvError(env.missing)
  }

  console.warn(
    '[yunpan] 未配置 Upstash Redis，使用内存存储（仅限本地开发）。' +
      '部署到 Vercel 前必须配置 KV_REST_API_URL / KV_REST_API_TOKEN，否则每次冷启动数据全丢。'
  )
  store = new MemoryStore()
  return store as KVStore
}

/** 是否为生产可用的持久化存储 */
export function isPersistentStore(): boolean {
  const env = readDbEnv()
  return !!(env.url && env.token)
}

/** 数据库环境变量来源（后台展示用） */
export function dbEnvSource(): string {
  const env = readDbEnv()
  return env.source || '未配置'
}

/** 缺失的数据库环境变量（供启动自检与后台展示） */
export function missingDbEnv(): string[] {
  return readDbEnv().missing
}

/** 自增 ID（用于凭证 / 密钥 / 记录） */
export async function nextId(name: string): Promise<number> {
  const s = useStore()
  return await s.incrBy(`yp:seq:${name}`, 1)
}

/** 今天（按服务器时区，YYYY-MM-DD） */
export function today(): string {
  return new Date().toISOString().slice(0, 10)
}

/** 当前 Unix 秒 */
export function now(): number {
  return Math.floor(Date.now() / 1000)
}
