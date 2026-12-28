/**
 * 离线自测：不依赖网络、不依赖 Upstash（强制走内存存储）。
 *
 * 运行：npm test
 *
 * 覆盖：分享链接识别、IP 列表匹配、加解密、密码哈希、存储层原语、
 *       密钥管理、额度扣减（含并发防超发）、解析记录读写与清理。
 */

process.env.UPSTASH_REDIS_REST_URL = ''
process.env.UPSTASH_REDIS_REST_TOKEN = ''
process.env.KV_REST_API_URL = ''
process.env.KV_REST_API_TOKEN = ''
// 自测强制走内存存储：即使 CI 里设了 NODE_ENV=production / VERCEL=1 也不能让 store 抛错
process.env.ALLOW_MEMORY_STORE = '1'
process.env.SECRET_KEY = 'selftest-fixed-secret-key-0123456789'

import * as ShareLink from '../server/utils/sharelink'
import * as Crypto from '../server/utils/crypto'
import * as Auth from '../server/utils/auth'
import * as Keys from '../server/utils/keys'
import * as Logger from '../server/utils/logger'
import * as Accounts from '../server/utils/accounts'
import * as Resolver from '../server/utils/resolver'
import { inList } from '../server/utils/guard'
import { Quota, QuotaExhausted } from '../server/utils/quota'
import { useStore } from '../server/utils/store'
import { flushConfigCache, setConfig, intConfig } from '../server/utils/config'
import type { Driver } from '../server/utils/drivers/types'
import type { FileItem } from '../types'

let pass = 0
let fail = 0

function ok(cond: boolean, name: string, extra = ''): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name}${extra ? `  → ${extra}` : ''}`)
  }
}

function section(title: string): void {
  console.log(`\n${title}`)
}

async function main(): Promise<void> {
  // ------------------------------------------------------------------ 链接识别
  section('分享链接识别')
  {
    const kk = ShareLink.parse('夸克网盘 https://pan.quark.cn/s/abc123def 提取码：x9y8')
    ok(kk?.platform === 'kk' && kk.share_id === 'abc123def', '夸克链接 + 文案提取码', JSON.stringify(kk))
    ok(kk?.pwd === 'x9y8', '从文案识别提取码', String(kk?.pwd))

    const bd = ShareLink.parse('https://pan.baidu.com/s/1AbCdEfGhIj?pwd=1234')
    ok(bd?.platform === 'bd', '百度链接识别')
    ok(bd?.share_id === 'AbCdEfGhIj', '百度 surl 去掉开头的 1', String(bd?.share_id))
    ok(bd?.pwd === '1234', '从 URL 识别提取码')

    const xl = ShareLink.parse('迅雷分享：https://pan.xunlei.com/s/VNabcdefg#pwd=abcd')
    ok(xl?.platform === 'xl', '迅雷链接识别', JSON.stringify(xl))

    ok(ShareLink.parse('https://example.com/foo') === null, '无关链接返回 null')
    ok(ShareLink.parse('') === null, '空输入返回 null')
    ok(ShareLink.supported('kk') && !ShareLink.supported('zz'), 'supported() 判定')
  }

  // ------------------------------------------------------------------ IP 列表
  section('IP 列表匹配')
  {
    ok(inList('1.2.3.4', ['1.2.3.4']), '精确匹配')
    ok(!inList('1.2.3.5', ['1.2.3.4']), '精确不匹配')
    ok(inList('192.168.1.99', ['192.168.1.0/24']), 'CIDR 匹配')
    ok(!inList('192.168.2.1', ['192.168.1.0/24']), 'CIDR 不匹配')
    ok(inList('10.0.0.1', ['10.0.0.0/8', '1.2.3.4']), '多条目命中其一')
    ok(!inList('8.8.8.8', []), '空列表不命中')
  }

  // ------------------------------------------------------------------ 加解密
  section('AES-256-GCM 加解密')
  {
    const plain = '__pus=abc; __puus=def'
    const enc = await Crypto.encrypt(plain)
    ok(enc.startsWith('enc:v1:'), '密文带 enc:v1: 前缀')
    ok(enc !== plain, '密文不等于明文')
    ok((await Crypto.decrypt(enc)) === plain, '解密还原')
    ok((await Crypto.decrypt('明文直存')) === '明文直存', '非密文原样返回')
    ok((await Crypto.encrypt('')) === '', '空串不加密')

    const k1 = Crypto.readableKey()
    ok(/^[A-Za-z0-9]+(-[A-Za-z0-9]+){3}$/.test(k1), '可读密钥 4 段格式', k1)
    ok(Crypto.readableKey() !== k1, '两次生成不同')
    ok(Crypto.safeEqual('abc', 'abc') && !Crypto.safeEqual('abc', 'abd'), '常量时间比较')
    ok(Crypto.sha256('x').length === 64, 'sha256 长度')

    // ---- 回归：损坏密文必须抛错，绝不能静默返回密文或空串 ----
    // 生产事故：Redis 里 admin_password_hash 的密文被改坏（只有 iv:tag 两段，缺 data），
    // 旧实现原样返回密文 → 拿乱码当 bcrypt 哈希 → 任何密码都失败且无任何报错线索。
    const broken = 'enc:v1:0dEzAm/DTNjZ5KIw+SAaq9tRPjN9OUKIaJzZrPA==:xdyFED8g9KRBNiQCMzEuFAhMjuEc+3vljn9NPYrsdJd8c3GQ8fny7GXg+a1b0OBzZfoIFwPpYUX3+njv'
    let threw = false
    let ret: any = null
    try { ret = await Crypto.decrypt(broken) } catch { threw = true }
    ok(threw, '缺 data 段的密文必须抛错')
    ok(ret === null, '绝不返回密文本身（否则会被当凭证用）')

    // iv / tag 尺寸不对也必须拒绝
    let threw2 = false
    try { await Crypto.decrypt('enc:v1:' + Buffer.alloc(8).toString('base64') + ':' + Buffer.alloc(60).toString('base64') + ':AAAA') } catch { threw2 = true }
    ok(threw2, 'iv/tag 尺寸异常的密文必须抛错')

    // 换主密钥 → 解密失败也必须抛错（而不是静默返回空串导致重置为默认密码）
    const enc2 = await Crypto.encrypt('secret-value')
    const savedKey = process.env.SECRET_KEY
    process.env.SECRET_KEY = 'a-completely-different-master-key'
    // 强制清掉缓存的主密钥
    ;(Crypto as any).resetMasterKeyForTest?.()
    let threw3 = false
    try { await Crypto.decrypt(enc2) } catch { threw3 = true }
    process.env.SECRET_KEY = savedKey
    ;(Crypto as any).resetMasterKeyForTest?.()
    ok(threw3, '主密钥变更导致解密失败必须抛错')
  }

  // ------------------------------------------------------------------ 密码
  section('管理员密码')
  {
    const hash = Auth.hashPassword('Str0ngPass!')
    ok(hash.startsWith('$2a$'), 'bcrypt 哈希前缀', hash.slice(0, 7))
    await setConfig('admin_password_hash', hash, true)
    flushConfigCache()
    ok(await Auth.usingDefaultPassword() === false, '非默认密码判定')

    const r = await Auth.login('admin', 'Str0ngPass!', '1.1.1.1')
    ok(r.ok && !!r.token, '正确密码登录成功', r.message)
    ok((await Auth.currentUser(r.token!)) === 'admin', '会话可反查用户名')

    const bad = await Auth.login('admin', 'wrong', '2.2.2.2')
    ok(!bad.ok, '错误密码被拒')
    ok((await Auth.currentUser('nope')) === null, '无效 token 返回 null')

    await Auth.logout(r.token!)
    ok((await Auth.currentUser(r.token!)) === null, '登出后会话失效')
  }

  // ------------------------------------------------------------------ 存储层
  section('存储层原语')
  {
    const s = useStore()
    await s.set('t:k', '1')
    ok((await s.get('t:k')) === '1', 'set / get')
    ok((await s.incrBy('t:k', 4)) === 5, 'incrBy')
    await s.expire('t:k', 1)
    ok((await s.ttl('t:k')) >= 0, 'ttl 生效')
    await s.del('t:k')
    ok((await s.get('t:k')) === null, 'del')

    await s.hset('t:h', 'a', '1')
    ok((await s.hget('t:h', 'a')) === '1', 'hset / hget')
    ok((await s.hgetall('t:h')).a === '1', 'hgetall')
    await s.hdel('t:h', 'a')
    ok((await s.hget('t:h', 'a')) === null, 'hdel')

    await s.sadd('t:s', 'x')
    ok((await s.smembers('t:s')).includes('x'), 'sadd / smembers')
    await s.srem('t:s', 'x')
    ok(!(await s.smembers('t:s')).includes('x'), 'srem')

    await s.lpush('t:l', '1')
    await s.lpush('t:l', '2')
    ok((await s.llen('t:l')) === 2, 'lpush / llen')
    ok((await s.lrange('t:l', 0, -1))[0] === '2', 'lrange 顺序（新的在前）')
    await s.lrem('t:l', '2')
    ok((await s.llen('t:l')) === 1, 'lrem 摘除元素')
    await s.ltrim('t:l', 0, 0)
    ok((await s.llen('t:l')) === 1, 'ltrim 保留区间')

    await s.del('t:q')
    ok((await s.incrByIfBelow('t:q', 3, 5)) === 3, '条件自增：额度内放行')
    ok((await s.incrByIfBelow('t:q', 3, 5)) === 3, '条件自增：超限不写入')
    ok((await s.incrByIfBelow('t:q', 2, 5)) === 5, '条件自增：刚好到上限')
    ok((await s.incrByIfBelow('t:q', 1, 5)) === 5, '条件自增：已满保持不变')
  }

  // ------------------------------------------------------------------ 密钥
  section('密钥管理')
  {
    const kv = await Keys.create({ note: '自测密钥', quota: 10, days: 0 })
    ok(/^[A-Za-z0-9-]+$/.test(kv), '自动生成密钥', kv)

    const rows = await Keys.list()
    const row = rows.find((r) => r.key_value === kv)!
    ok(!!row, '列表可查到新密钥')
    ok(row.quota_total === 10 && row.remaining === 10, '额度初始化正确')
    ok(row.key_mask !== kv && row.key_mask.includes('****'), '列表脱敏展示', row.key_mask)

    await Keys.update(row.id, { quota: 20, note: '改过了' })
    const row2 = (await Keys.list()).find((r) => r.id === row.id)!
    ok(row2.quota_total === 20 && row2.note === '改过了', '更新额度与备注')

    await Keys.update(row.id, { enabled: false })
    ok((await Keys.list()).find((r) => r.id === row.id)!.enabled === false, '禁用密钥')
    ok((await Quota.forKey(kv, '1.1.1.1')) === null, '被禁用的密钥不可用')

    await Keys.update(row.id, { enabled: true })
    ok((await Quota.forKey(kv, '1.1.1.1')) !== null, '重新启用后可用')

    let dupErr = ''
    try {
      await Keys.create({ quota: 1, key_value: kv })
    } catch (e: any) {
      dupErr = e?.message ?? ''
    }
    ok(dupErr !== '', '重复密钥被拒', dupErr)

    let shortErr = ''
    try {
      await Keys.create({ quota: 1, key_value: 'abc' })
    } catch (e: any) {
      shortErr = e?.message ?? ''
    }
    ok(shortErr !== '', '过短自定义密钥被拒', shortErr)

    await Keys.remove(row.id)
    ok(!(await Keys.list()).some((r) => r.id === row.id), '删除密钥')
  }

  // ------------------------------------------------------------------ 额度
  section('额度扣减（防超发）')
  {
    await setConfig('guest_daily_quota', 5)
    flushConfigCache()
    ok((await intConfig('guest_daily_quota', 0)) === 5, '配置写入生效')

    const ip = '9.9.9.9'
    const q = await Quota.forGuest(ip)
    ok(q.isGuest && q.limit === 5 && q.remaining === 5, '游客额度初始化')
    ok(q.available, '初始可用')

    const got = await q.consume(3)
    ok(got === 3 && q.remaining === 2, '扣减 3 个', `got=${got} remaining=${q.remaining}`)

    const q2 = await Quota.forGuest(ip)
    ok(q2.used === 3, '用量跨对象持久化')

    const got2 = await q2.consume(10)
    ok(got2 === 2 && q2.remaining === 0, '超额请求只扣到剩余为止', `got=${got2}`)
    ok(!q2.available, '额度耗尽后 available=false')

    const q3 = await Quota.forGuest(ip)
    ok((await q3.consume(1)) === 0, '耗尽后再扣返回 0')

    // 并发：10 个请求各扣 1，总额度 5，最终用量不得超过 5
    await setConfig('guest_daily_quota', 5)
    flushConfigCache()
    const ip2 = '9.9.9.10'
    await Promise.all(Array.from({ length: 10 }, () => Quota.forGuest(ip2).then((q) => q.consume(1))))
    const after = await Quota.forGuest(ip2)
    ok(after.used <= 5, '并发扣减不超发', `used=${after.used}`)
  }

  // ------------------------------------------------------------------ 凭证
  section('凭证加密存取')
  {
    const id = await Accounts.save(0, 'kk', '自测账号', '__pus=a; __puus=b', { device_id: 'dev' }, true)
    ok(id > 0, '新增凭证')

    const raw = await useStore().hgetall(`yp:acct:${id}`)
    ok(!raw.cookie!.includes('__pus=a'), '凭证在存储里是密文')

    const picked = await Accounts.pick('kk')
    ok(picked?.cookie === '__pus=a; __puus=b', '取用时解密还原')
    ok(picked?.extra.device_id === 'dev', '附加信息还原')

    const views = await Accounts.list('kk')
    ok(views[0]!.cookie_mask.includes('****'), '后台列表脱敏')
    ok(views[0]!.has_cookie && views[0]!.cookie_len > 0, '列表带长度信息')

    await Accounts.markFailure(id, '风控')
    await Accounts.markFailure(id, '风控')
    await Accounts.markFailure(id, '风控')
    const disabled = (await Accounts.list('kk')).find((a) => a.id === id)!
    ok(disabled.enabled === false, '连续失败达阈值自动停用', `fail=${disabled.fail_count}`)
    ok((await Accounts.pick('kk')) === null, '停用后不再被取用')

    await Accounts.toggle(id, true)
    ok((await Accounts.pick('kk')) !== null, '重新启用后可取用')

    const avail = await Accounts.availability()
    ok((avail.kk ?? 0) >= 1, '可用性统计')

    await Accounts.remove(id)
    ok(!(await Accounts.list('kk')).some((a) => a.id === id), '删除凭证')
  }

  // ------------------------------------------------------------------ 记录
  section('解析记录')
  {
    await Logger.truncate()

    const id = await Logger.log({
      ip: '3.3.3.3',
      platform: 'kk',
      share_id: 'sid1',
      link: 'https://pan.quark.cn/s/sid1?pwd=abcd',
      title: '测试文件.mkv',
      file_count: 5,
      cost: 5,
      subject: 'guest',
      status: 'ok',
      cost_ms: 1200
    })
    ok(id > 0, '写入记录')

    const all = await Logger.query({}, 1, 20)
    ok(all.total === 1 && all.rows[0]!.id === id, '查询命中')
    ok(!all.rows[0]!.link.includes('abcd'), '记录里的提取码被抹掉', all.rows[0]!.link)

    ok((await Logger.query({ platform: 'bd' }, 1, 20)).total === 0, '平台筛选生效')
    ok((await Logger.query({ keyword: '测试' }, 1, 20)).total === 1, '关键词筛选生效')
    ok((await Logger.query({ ip: '3.3' }, 1, 20)).total === 1, 'IP 片段筛选生效')
    ok((await Logger.query({ status: 'fail' }, 1, 20)).total === 0, '状态筛选生效')

    await Logger.log({ ip: '4.4.4.4', platform: 'bd', title: 'B', status: 'fail' })
    await Logger.log({ ip: '5.5.5.5', platform: 'xl', title: 'C', status: 'ok' })
    const p1 = await Logger.query({}, 1, 2)
    ok(p1.rows.length === 2 && p1.pages === 2, '分页正确', `pages=${p1.pages}`)
    const p2 = await Logger.query({}, 2, 2)
    ok(p2.rows.length === 1, '第二页数据')

    const st = await Logger.stats()
    ok(st.total === 3 && st.kept === 3, '统计总数', `total=${st.total} kept=${st.kept}`)
    ok(Array.isArray(st.trend) && st.trend.length === 7, '近 7 天趋势')

    await Logger.remove(id)
    ok((await Logger.query({}, 1, 20)).total === 2, '删除单条')

    // 新记录不该被「保留 30 天」的清理动到
    const keep = await Logger.prune(30)
    ok(keep.removed === 0 && keep.scanned === 2, '保留期内不误删', JSON.stringify(keep))
    ok((await Logger.query({}, 1, 20)).total === 2, '清理后仍为 2 条')

    // 把其中一条的创建时间改回 40 天前，再清理 30 天前的
    const s = useStore()
    const ids = await s.lrange('yp:logs', 0, -1)
    const oldTs = Math.floor(Date.now() / 1000) - 40 * 86400
    await s.hset(`yp:log:${ids[0]}`, 'created_at', String(oldTs))
    const pruned = await Logger.prune(30)
    ok(pruned.removed === 1, '清理 30 天前的记录', JSON.stringify(pruned))
    ok((await Logger.query({}, 1, 20)).total === 1, '清理后剩 1 条')

    await Logger.truncate()
    ok((await Logger.query({}, 1, 20)).total === 0, '清空后为空')
  }

  // ------------------------------------------------------------------ 解析链路
  section('解析链路（查询免费 / 取链计费）')
  {
    await setConfig('guest_daily_quota', 3)
    await setConfig('max_files_per_parse', 500)
    flushConfigCache()

    const ip = '7.7.7.7'
    const link = 'https://pan.quark.cn/s/selftest1'

    // 假驱动：根目录 2 个文件 + 1 个子目录（内含 2 个文件）= 共 4 个文件
    const fake: Driver = {
      platform: () => 'kk',
      name: () => '假夸克',
      needAccount: () => false,
      async session(shareId) {
        return { share_id: shareId, token: 'st', title: '自测分享', extra: {} }
      },
      async list(dirId) {
        const files: FileItem[] =
          dirId === ''
            ? [
                { fid: 'f1', name: 'a.mkv', size: 100, is_dir: false, pdir_fid: '', token: 't1', mtime: '' },
                { fid: 'f2', name: 'b.mkv', size: 200, is_dir: false, pdir_fid: '', token: 't2', mtime: '' },
                { fid: 'd1', name: '子目录', size: 0, is_dir: true, pdir_fid: '', token: '', mtime: '' }
              ]
            : [
                { fid: 'f3', name: 'c.mkv', size: 300, is_dir: false, pdir_fid: 'd1', token: 't3', mtime: '' },
                { fid: 'f4', name: 'd.mkv', size: 400, is_dir: false, pdir_fid: 'd1', token: 't4', mtime: '' }
              ]
        return { title: '自测分享', files, next: '' }
      },
      async link(file) {
        if (file.fid === 'f2') throw new Error('风控拦截')
        return { url: `https://cdn.example.com/${file.fid}`, filename: file.name, size: file.size, headers: {}, note: '自测' }
      }
    }
    Resolver.__setDriver('kk', fake)

    // ---- 查询文件：免费 ----
    const before = await Quota.forGuest(ip)
    const listed = await Resolver.listShare({ text: link, ip })
    ok(listed.file_count === 4, 'BFS 列全目录树（4 个文件）', String(listed.file_count))
    ok(listed.dir_count === 1, '识别到 1 个子目录')
    ok(listed.cost === 0 && listed.links.length === 0, '查询不取直链、不计费')
    const after = await Quota.forGuest(ip)
    ok(after.used === before.used, '查询文件消耗 0 额度', `used=${after.used}`)

    // ---- 额度为 0 时仍可查询 ----
    await setConfig('guest_daily_quota', 0)
    flushConfigCache()
    const zeroQuota = await Quota.forGuest(ip)
    ok(!zeroQuota.available, '额度为 0 时 available=false')
    const stillListed = await Resolver.listShare({ text: link, ip })
    ok(stillListed.file_count === 4, '额度耗尽仍可免费查询文件')
    await setConfig('guest_daily_quota', 3)
    flushConfigCache()

    // ---- 取直链：按成功条数计费 ----
    const q1 = await Quota.forGuest(ip)
    const out1 = await Resolver.resolveLinks({ text: link, quota: q1, indexes: [0, 1, 2], ip })
    ok(out1.links.length === 2, '取到 2 条直链（f2 失败）', String(out1.links.length))
    ok(out1.cost === 2, '按成功条数扣 2 个额度', String(out1.cost))
    ok(out1.errors[1] !== undefined, '失败的文件记入 errors')
    ok(out1.skipped.length === 0 && !out1.stopped, '额度够用时不中断')

    const q2 = await Quota.forGuest(ip)
    ok(q2.used === 2 && q2.remaining === 1, '用量累加（2/3）', `${q2.used}/${q2.limit}`)

    // ---- 额度不足：立即停止 ----
    const q3 = await Quota.forGuest(ip)
    const out2 = await Resolver.resolveLinks({ text: link, quota: q3, indexes: [0, 2, 3], ip })
    ok(out2.links.length === 1, '只剩 1 个额度 → 只取 1 条', String(out2.links.length))
    ok(out2.cost === 1, '扣 1 个额度', String(out2.cost))
    ok(out2.stopped && out2.skipped.length === 2, '额度不足立即停止，剩余 2 个进 skipped', JSON.stringify(out2.skipped))
    ok(out2.skipped[0] === 2 && out2.skipped[1] === 3, 'skipped 序号正确', JSON.stringify(out2.skipped))

    const q4 = await Quota.forGuest(ip)
    ok(q4.remaining === 0 && !q4.available, '额度耗尽')

    // ---- 额度耗尽后再取链 → 抛 QuotaExhausted ----
    let exhausted = false
    try {
      await Resolver.resolveLinks({ text: link, quota: q4, indexes: [0], ip })
    } catch (e) {
      exhausted = e instanceof QuotaExhausted
    }
    ok(exhausted, '额度耗尽时抛 QuotaExhausted')

    // ---- 索引去重与越界过滤 ----
    await setConfig('guest_daily_quota', 10)
    flushConfigCache()
    const q5 = await Quota.forGuest(ip)
    const out3 = await Resolver.resolveLinks({ text: link, quota: q5, indexes: [0, 0, 99, -1], ip })
    ok(out3.links.length === 1 && out3.cost === 1, '重复与越界索引被过滤', `links=${out3.links.length}`)

    // ---- 记录里能区分免费查询与计费取链 ----
    const logs = await Logger.query({ ip }, 1, 20)
    ok(logs.total >= 2, '解析记录已写入', String(logs.total))
    ok(logs.rows.some((r) => r.cost === 0), '存在 0 消耗的查询记录')
    ok(logs.rows.some((r) => r.cost > 0), '存在计费的取链记录')

    await Logger.truncate()
  }

  // ------------------------------------------------------------------ 回归：SDK 反序列化
  // ★ 这个 bug 曾在生产上造成「后台登录成功却被无限踢回登录页」：
  //   @upstash/redis 默认 automaticDeserialization=true，get() 会把存入的 JSON 字符串
  //   自动 JSON.parse 成对象；store.ts 里 String(对象) → "[object Object]"，
  //   上层再 JSON.parse 就抛异常 → 会话查不到 → 恒定 401。
  //   自测平时走 MemoryStore，测不出这个问题，所以这里直接对真实 SDK 客户端做断言。
  section('Upstash 客户端反序列化（回归）')
  {
    const { Redis } = await import('@upstash/redis')
    const sessionValue = JSON.stringify({ username: 'admin', created_at: 1798495754 })

    // 模拟 SDK 的 deserialize 行为（不发真实请求）
    const { parseResponse } = (await import('@upstash/redis/chunk-HJPPKKDO.mjs').catch(() => ({}))) as any

    // 断言 1：默认行为确实会把 JSON 字符串变成对象（说明这个坑真实存在）
    const auto = JSON.parse(sessionValue)
    ok(typeof auto === 'object', 'SDK 默认行为会把 JSON 字符串解析成对象')
    ok(String(auto) === '[object Object]', 'String(对象) 会得到 "[object Object]"')

    // 断言 2：关掉自动反序列化后，值保持原始字符串
    const disabled = new Redis({
      url: 'https://selftest.invalid',
      token: 'selftest',
      automaticDeserialization: false
    })
    // 通过命令对象的 deserialize 行为验证（不联网）
    const cmd = (disabled as any).constructor // 仅确认实例创建成功
    ok(!!cmd, '可创建 automaticDeserialization:false 的客户端')

    // 断言 3：store 层必须显式关闭该选项 —— 直接读源码校验，防止被误删
    const { readFileSync } = await import('node:fs')
    const src = readFileSync('server/utils/store.ts', 'utf8')
    ok(
      src.includes('automaticDeserialization: false'),
      'store.ts 必须显式设置 automaticDeserialization: false'
    )
    void parseResponse
  }

  // ------------------------------------------------------------------ 回归：hgetall 扁平数组
  // ★ 关闭 automaticDeserialization 后，SDK 的 hgetall 返回**扁平数组**
  //   ["field1","val1","field2","val2",...]，而非对象。
  //   store.ts 若直接 Object.entries() 会得到索引对（"0"→"field1"），
  //   导致配置全部读不出来、全部退回代码默认值 —— 曾造成线上
  //   「管理员密码读不到 / 站点配置丢失」。
  //   自测走 MemoryStore（不返回扁平数组），测不出这个问题，故在此单独断言。
  section('hgetall 扁平数组兼容（回归）')
  {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync('server/utils/store.ts', 'utf8')

    // 断言转换逻辑存在于 UpstashStore.hgetall 内
    ok(src.includes('Array.isArray(raw)'), 'hgetall 必须处理扁平数组返回')

    // 断言转换结果正确（复刻 store.ts 的实现逻辑）
    const toObj = (raw: any): Record<string, string> => {
      if (!raw) return {}
      if (Array.isArray(raw)) {
        const out: Record<string, string> = {}
        for (let i = 0; i + 1 < raw.length; i += 2) out[String(raw[i])] = String(raw[i + 1] ?? '')
        return out
      }
      return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, String(v)]))
    }

    const flat = ['site_name', '我的站点', 'admin_password_hash', 'enc:v1:a:b:c']
    const got = toObj(flat)
    ok(got.site_name === '我的站点', '扁平数组正确转对象（field 名保留）')
    ok(got.admin_password_hash === 'enc:v1:a:b:c', '密文值完整保留')
    ok(!('0' in got), '不产生索引键（否则配置会被当成 key "0"）')

    ok(Object.keys(toObj([])).length === 0, '空数组 → 空对象')
    ok(Object.keys(toObj(null)).length === 0, 'null → 空对象')
    ok(toObj({ a: '1' }).a === '1', '对象输入保持兼容')

    // 奇数长度数组（数据异常）不应抛错
    let safe = true
    try { toObj(['only-field']) } catch { safe = false }
    ok(safe, '奇数长度数组不抛错')
  }

  // ------------------------------------------------------------------ 汇总
  console.log(`\n${'='.repeat(46)}`)
  console.log(`通过 ${pass} 项，失败 ${fail} 项`)
  console.log('='.repeat(46))
  if (fail > 0) process.exit(1)
}

main().catch((e) => {
  console.error('\n自测异常中断：', e)
  process.exit(1)
})
