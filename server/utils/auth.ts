/**
 * 后台鉴权：管理员密码登录 + 会话管理。
 *
 * 移植自 PHP 版 Core\Auth，差异：
 *  - 会话存 Redis `yp:sess:{sha256(token)}`，TTL 自动过期（多实例/Serverless 无状态友好）；
 *  - 登录失败锁定也从文件迁到 Redis `yp:lock:{ip}`；
 *  - 密码哈希用 bcryptjs（与 PHP password_hash 的 bcrypt 兼容，可直接搬运 $2y$ 哈希）。
 */

// bcryptjs 2.x 是 CJS 包，Node ESM 下取不到具名导出，统一走默认导入
import bcrypt from 'bcryptjs'
import { randomToken, safeEqual, sha256 } from './crypto'
import { intConfig, strConfig, setConfig, allConfig, isDecryptFailed } from './config'
import { useStore, now } from './store'

const { compareSync, hashSync } = bcrypt

export const ADMIN_COOKIE = 'yp_admin'

/** 活跃会话索引（存 token 的 sha256），用于改密时批量吊销 */
const SESSION_INDEX = 'yp:sess:index'

/** PHP 的 $2y$ 哈希与 bcryptjs 的 $2a$ 算法一致，仅前缀不同 */
function normalizeHash(h: string): string {
  return h.startsWith('$2y$') ? '$2a$' + h.slice(4) : h
}

function verifyPassword(plain: string, hash: string): boolean {
  if (!hash) return false
  try {
    return compareSync(plain, normalizeHash(hash))
  } catch {
    return false
  }
}

export function hashPassword(plain: string): string {
  return hashSync(plain, 10)
}

/**
 * 首次启动引导：管理员密码哈希为空时，写入默认密码 admin123 的哈希。
 * ★ 只在「从未设置过」时触发；之后一律以后台 / 环境变量为准。
 *
 * ★ 安全要点：必须区分「字段不存在」与「字段存在但解密失败」。
 *   若是后者（Redis 里密文损坏、或 SECRET_KEY 变更），绝不能写默认密码 ——
 *   否则任何人都能用 admin123 登进后台。此时应保持「无法登录」状态并告警，
 *   逼部署者去 Upstash 控制台删掉那个损坏字段。
 */
export async function ensureAdminPassword(): Promise<void> {
  await allConfig() // 确保配置已加载、DECRYPT_FAILURES 已填充

  if (isDecryptFailed('admin_password_hash')) {
    console.error(
      '[yunpan][auth] 管理员密码哈希存在但解密失败，已拒绝写入默认密码（否则任何人可用 admin123 登录）。\n' +
        '  处理办法：到 Upstash 控制台删除 yp:settings 里的 admin_password_hash 字段，然后重新部署。\n' +
        '  若曾更换 SECRET_KEY，则需用旧密钥解密后重新保存。'
    )
    return
  }

  const existing = await strConfig('admin_password_hash', '')
  if (existing) return
  await setConfig('admin_password_hash', hashPassword('admin123'), true)
  console.warn('[yunpan][auth] 已写入默认管理员密码 admin123，请登录后立即在「安全设置」里修改。')
}

// ------------------------------------------------------------------ 登录

export interface LoginResult {
  ok: boolean
  message: string
  token?: string
  ttl?: number
}

/** 防爆破：5 次失败锁定 5 分钟 */
const LOCK_THRESHOLD = 5
const LOCK_SECONDS = 300

async function lockState(ip: string): Promise<{ locked: boolean; wait: number }> {
  const raw = await useStore().get(`yp:lock:${ip}`)
  if (!raw) return { locked: false, wait: 0 }
  try {
    const rec = JSON.parse(raw) as { count: number; until: number }
    if (rec.until > now()) return { locked: true, wait: rec.until - now() }
  } catch {
    /* 脏数据忽略 */
  }
  return { locked: false, wait: 0 }
}

async function recordFailure(ip: string): Promise<void> {
  const s = useStore()
  const key = `yp:lock:${ip}`
  let count = 0
  try {
    count = Number((JSON.parse((await s.get(key)) || '{}') as any).count || 0)
  } catch {
    count = 0
  }
  count += 1
  const until = count >= LOCK_THRESHOLD ? now() + LOCK_SECONDS : 0
  await s.set(key, JSON.stringify({ count, until }), LOCK_SECONDS + 3600)
}

async function clearFailures(ip: string): Promise<void> {
  await useStore().del(`yp:lock:${ip}`)
}

export async function login(username: string, password: string, ip: string): Promise<LoginResult> {
  const lock = await lockState(ip)
  if (lock.locked) {
    return { ok: false, message: `登录失败次数过多，请 ${lock.wait} 秒后再试` }
  }

  const cfgUser = await strConfig('admin_username', 'admin')

  // ★ 密码哈希存在但解不开：给部署者明确提示，而不是含糊的「账号或密码错误」。
  //   注意不计入失败次数 —— 这不是用户输错密码。
  if (isDecryptFailed('admin_password_hash')) {
    return {
      ok: false,
      message:
        '管理员密码数据已损坏，无法验证。请到 Upstash 控制台删除 yp:settings 里的 admin_password_hash 字段后重新部署。'
    }
  }

  const cfgHash = await strConfig('admin_password_hash', '')
  if (!cfgHash) {
    return {
      ok: false,
      message: '尚未初始化管理员密码，请重新部署一次以写入默认密码。'
    }
  }

  const userOk = safeEqual(cfgUser, (username || '').trim())
  const passOk = verifyPassword(password || '', cfgHash)

  if (!userOk || !passOk) {
    await recordFailure(ip)
    return { ok: false, message: '账号或密码错误' }
  }

  await clearFailures(ip)
  const token = randomToken(32)
  const ttl = Math.max(600, await intConfig('admin_session_ttl', 43200))
  const s = useStore()
  await s.set(
    `yp:sess:${sha256(token)}`,
    JSON.stringify({ username: cfgUser, created_at: now() }),
    ttl
  )
  // 记入索引，便于改密时批量吊销（会话数量极少，Set 足够）
  await s.sadd(SESSION_INDEX, sha256(token))
  return { ok: true, message: '登录成功', token, ttl }
}

export async function logout(token: string): Promise<void> {
  if (!token) return
  const h = sha256(token)
  await useStore().del(`yp:sess:${h}`)
  await useStore().srem(SESSION_INDEX, h)
}

/** 取当前登录用户名；未登录返回 null */
export async function currentUser(token: string): Promise<string | null> {
  if (!token) return null
  const raw = await useStore().get(`yp:sess:${sha256(token)}`)
  if (!raw) return null
  try {
    const rec = JSON.parse(raw) as { username?: string }
    return rec.username || null
  } catch {
    return null
  }
}

// ------------------------------------------------------------------ 改密

/**
 * 改密。★ 必须吊销「其他」会话但保留当前会话，否则管理员改完密码就被踢出。
 */
export async function changePassword(
  oldPwd: string,
  newPwd: string,
  currentToken: string
): Promise<{ ok: boolean; message: string }> {
  const hash = await strConfig('admin_password_hash', '')
  if (!hash || !verifyPassword(oldPwd || '', hash)) {
    return { ok: false, message: '原密码不正确' }
  }
  if ([...(newPwd || '')].length < 8) {
    return { ok: false, message: '新密码至少 8 位' }
  }

  await setConfig('admin_password_hash', hashPassword(newPwd), true)

  // 吊销「其他」会话，保留当前会话
  const s = useStore()
  const cur = currentToken ? sha256(currentToken) : ''
  for (const h of await s.smembers(SESSION_INDEX)) {
    if (h === cur) continue
    await s.del(`yp:sess:${h}`)
    await s.srem(SESSION_INDEX, h)
  }
  return { ok: true, message: '密码已更新，其他设备的登录状态已失效' }
}

/** 是否仍在使用默认密码（后台顶部提醒） */
export async function usingDefaultPassword(): Promise<boolean> {
  const hash = await strConfig('admin_password_hash', '')
  return !!hash && verifyPassword('admin123', hash)
}
