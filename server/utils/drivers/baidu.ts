/**
 * 百度网盘驱动（对齐 YunX BaiduApi / BaiduResolveRepository / BaiduDownloadCrypto）。
 *
 * 链路：
 *   1. POST /share/verify           校验提取码 → randsk（即 sekey，同时是 BDCLND Cookie）
 *   2. GET  /rest/2.0/xpan/share    分享列表（顶层 root=1，子目录 root=0 且必须带 BDCLND）
 *   3. POST /share/transfer         转存到临时目录（必须带 bdstoken + BDCLND）
 *   4. POST d.pcs.baidu.com/.../file?method=locatedownload  动态签名取 CDN 直链
 *
 * 签名要点：
 *   - rand = sha1(sha1Hex(BDUSS) + uid + sk + time + devuid)，全部按当前登录态动态生成
 *   - sk 来自 /api/report/user 的 uinfo：Base64 → RC4(uid)
 *   - psign = md5(md5(按 key 字典序拼接所有 value) + PSIGN_SK)
 *   - devuid / deviceid 由 BDUSS 派生，不采集硬件标识
 */

import { createHash } from 'node:crypto'
import type { Account, FileItem, LinkItem, ListResult, Session } from '~/types'
import type { Driver } from './types'
import { cookieValue } from './types'
import * as Http from '../http'

const UA_WEB =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const UA_NETDISK = 'netdisk;12.24.6;piano;android-android;16;JSbridge4.4.0;jointBridge;1.1.0'
const UA_P2SP =
  'netdisk;P2SP;3.0.20.242;netdisk;8.9.7.101;PC;PC-Windows;10.0.19045;WindowsBaiduYunGuanJia'
const APP_ID = '250528'
const P2P_SDK_VERSION = '3.0.20.242'
const PSIGN_SK = 'P7Fs7XWt0G1G0ZqmSVAXfYqt4K87xWnz'
const TEMP_DIR = '/YunX临时转存'

const md5 = (s: string) => createHash('md5').update(s, 'utf8').digest('hex')
const sha1hex = (s: string) => createHash('sha1').update(s, 'utf8').digest('hex')

/** 进程内缓存：bdstoken / uid / uinfo（Serverless 下按实例缓存，失效重取即可） */
const cache = new Map<string, string>()

export class BaiduDriver implements Driver {
  platform() {
    return 'bd'
  }

  name() {
    return '百度网盘'
  }

  /** 分享列表游客可读（公开分享），转存取链必须登录 */
  needAccount() {
    return true
  }

  // ------------------------------------------------------------ 会话

  async session(shareId: string, pwd: string, account: Account | null): Promise<Session> {
    const cookie = this.cookie(account)
    let sekey = ''

    // 有提取码 → 先 verify 换 randsk；公开分享直接列
    if (pwd) {
      const res = await Http.post(
        `https://pan.baidu.com/share/verify?surl=${encodeURIComponent(shareId)}`,
        {
          Cookie: cookie,
          'User-Agent': UA_WEB,
          Referer: `https://pan.baidu.com/s/1${shareId}`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        `pwd=${encodeURIComponent(pwd)}&vcode_str=&vcode=`
      )
      const json = Http.json(res)
      if (json === null) throw new Error(`校验提取码失败（HTTP ${res.status}）`)

      const errno = Number(json.errno ?? -1)
      if (errno !== 0) {
        throw new Error(this.mapErrno(errno, String(json.show_msg ?? json.errmsg ?? '')))
      }
      sekey = String(json.randsk ?? '')
      if (!sekey) throw new Error('未获取到分享凭证')
    }

    return {
      share_id: shareId,
      token: sekey, // 百度这里 token = sekey（randsk）
      title: '',
      extra: { surl: shareId }
    }
  }

  // ------------------------------------------------------------ 列表

  async list(dirId: string, session: Session, account: Account | null): Promise<ListResult> {
    const cookie = this.cookie(account)
    const sekey = String(session.token)
    const surl = String(session.share_id)

    const isRoot = !dirId || dirId === '/' || dirId === '0'
    const root = isRoot ? '1' : '0'
    const dir = isRoot ? '/' : dirId

    const url =
      `https://pan.baidu.com/rest/2.0/xpan/share?method=list` +
      `&shorturl=${encodeURIComponent(surl)}` +
      `&page=1&num=100` +
      `&root=${root}` +
      `&dir=${encodeURIComponent(dir)}` +
      (sekey ? `&sekey=${sekey}` : '')

    // 子目录（root=0）必须携带 BDCLND（= verify 返回的 randsk），否则 errno=2
    let authCookie = cookie
    if (sekey && !cookie.includes('BDCLND=')) {
      authCookie = (cookie ? `${cookie}; ` : '') + `BDCLND=${sekey}`
    }

    const res = await Http.get(url, {
      Cookie: authCookie,
      'User-Agent': UA_WEB,
      Referer: `https://pan.baidu.com/s/1${surl}`
    })
    const json = Http.json(res)
    if (json === null) throw new Error(`获取分享列表失败（HTTP ${res.status}）`)

    const errno = Number(json.errno ?? -1)
    if (errno !== 0) {
      // 无 sekey 却失败 → 多半是加密分享，提示索取提取码
      if (!sekey) {
        throw new Error(
          errno === -6 ? '该分享需要提取码或登录才能访问' : '该分享需要提取码，请补充后重试'
        )
      }
      throw new Error(this.mapErrno(errno, String(json.show_msg ?? '')))
    }

    const files: FileItem[] = []
    for (const item of json.list ?? []) {
      if (!item || typeof item !== 'object') continue
      const isDir = String(item.isdir ?? '0') === '1'
      const path = String(item.path ?? '')
      files.push({
        // 目录用 path 作 fid（导航传参），文件用 fs_id（转存传参）
        fid: isDir ? path : String(item.fs_id ?? ''),
        name: String(item.server_filename ?? ''),
        size: Number(item.size ?? 0) || 0,
        is_dir: isDir,
        pdir_fid: path,
        token: '',
        mtime: String(item.server_mtime ?? '')
      })
    }

    return {
      title: String(json.title ?? ''),
      files,
      next: '',
      // 供转存使用的 share_id / uk（从响应里取，session 后续要用）
      meta: {
        share_id: String(json.share_id ?? ''),
        uk: String(json.uk ?? '')
      }
    }
  }

  // ------------------------------------------------------------ 直链

  async link(file: FileItem, session: Session, account: Account | null): Promise<LinkItem> {
    const cookie = this.cookie(account)
    if (!cookie || !cookie.includes('BDUSS=')) {
      throw new Error('百度取直链需要登录态，请在后台配置百度 Cookie（需含 BDUSS 与 STOKEN）')
    }
    const sekey = String(session.token)
    const shareId = String(session.extra?.baidu_share_id ?? '')
    const uk = String(session.extra?.baidu_uk ?? '')
    if (!shareId || !uk) throw new Error('缺少分享信息（share_id / uk），请重新解析')

    const fsId = String(file.fid ?? '')
    if (!fsId) throw new Error('文件 ID 缺失')

    // 1) 确保临时目录
    const toDir = await this.ensureTempDir(cookie)

    // 2) 转存
    const transfer = await this.transfer(shareId, uk, sekey, fsId, toDir, cookie)

    // 3) 动态签名取直链
    const url = await this.locateDownload(transfer.path, cookie)

    return {
      url,
      filename: String(file.name ?? ''),
      size: Number(file.size ?? 0) || 0,
      headers: { 'User-Agent': UA_WEB, Referer: 'https://pan.baidu.com/' },
      note: '登录态转存'
    }
  }

  // ------------------------------------------------------------ 转存

  private async ensureTempDir(cookie: string): Promise<string> {
    const bdstoken = await this.bdstoken(cookie)
    const res = await Http.post(
      `https://pan.baidu.com/api/create?a=commit&channel=chunlei&web=1` +
        `&app_id=${APP_ID}&clienttype=0&bdstoken=${encodeURIComponent(bdstoken)}`,
      {
        Cookie: cookie,
        'User-Agent': UA_NETDISK,
        Referer: 'https://yun.baidu.com/disk/main',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
      },
      `path=${encodeURIComponent(TEMP_DIR)}&isdir=1&size&block_list=%5B%5D&method=post&dataType=json`
    )
    const json = Http.json(res)
    const errno = json ? Number(json.errno ?? -1) : -1
    // errno=0 创建成功；-8 通常是「目录已存在」，同样视为可用
    if (errno !== 0 && errno !== -8) {
      throw new Error(this.mapErrno(errno, '创建临时目录失败'))
    }
    return TEMP_DIR
  }

  private async transfer(
    shareId: string,
    uk: string,
    sekey: string,
    fsId: string,
    toDir: string,
    cookie: string
  ): Promise<{ fs_id: string; path: string }> {
    const bdstoken = await this.bdstoken(cookie)
    const url =
      `https://pan.baidu.com/share/transfer?shareid=${encodeURIComponent(shareId)}` +
      `&from=${encodeURIComponent(uk)}` +
      `&channel=chunlei&sekey=${sekey}` +
      `&ondup=newcopy&web=1&app_id=${APP_ID}` +
      `&bdstoken=${encodeURIComponent(bdstoken)}` +
      `&clienttype=0`

    // verify 的 randsk 会 Set-Cookie: BDCLND，transfer 必须携带，缺失会 errno=2
    const authCookie = cookie.includes('BDCLND=') ? cookie : `${cookie}; BDCLND=${sekey}`

    const res = await Http.post(
      url,
      {
        Cookie: authCookie,
        'User-Agent': UA_WEB,
        Origin: 'https://pan.baidu.com',
        Referer: 'https://pan.baidu.com/s/',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
      },
      `fsidlist=%5B%22${encodeURIComponent(fsId)}%22%5D&path=${encodeURIComponent(toDir)}`
    )

    const json = Http.json(res)
    if (json === null) throw new Error(`转存失败（HTTP ${res.status}）`)
    const errno = Number(json.errno ?? -1)
    if (errno !== 0) throw new Error(this.mapErrno(errno, String(json.show_msg ?? '')))

    const first = json.extra?.list?.[0]
    if (!first || typeof first !== 'object') throw new Error('转存失败：未获取到新文件')
    const newFsId = String(first.to_fs_id ?? '')
    const newPath = String(first.to ?? '')
    if (!newFsId) throw new Error('转存失败：未获取到新文件')

    return { fs_id: newFsId, path: newPath || `${toDir}/` }
  }

  // ------------------------------------------------------------ 取链（动态签名）

  /** locatedownload：按当前登录态动态生成 rand / psign，取 rank 最小的明文 https CDN 直链 */
  private async locateDownload(path: string, cookie: string): Promise<string> {
    const bduss = cookieValue(cookie, 'BDUSS')
    if (!bduss) throw new Error('Cookie 中缺少 BDUSS')
    const time = Math.floor(Date.now() / 1000)

    // 签名材料允许逐级降级：完整 identity → 空 sk
    const uid = (await this.uid(cookie)) ?? ''
    let sk: Buffer = Buffer.alloc(0)
    if (uid) {
      const uinfo = await this.uinfo(cookie)
      if (uinfo) sk = this.decodeUinfo(uinfo, uid)
    }

    const [devuid, deviceId] = this.deviceIdentity(bduss)
    const rand = this.makeRand(bduss, uid, sk, time, devuid)

    const params: Record<string, string> = {
      ant: '1',
      app_id: APP_ID,
      channel: '00000000000000000000000040000001',
      check_blue: '1',
      clienttype: '9',
      deviceid: deviceId,
      devuid,
      dpkg: '1',
      dsize: '4194304',
      dtype: '1',
      eck: '1',
      ehps: '1',
      err_ver: '1.0',
      es: '1',
      esl: '1',
      method: 'locatedownload',
      open_pflag: '0',
      path: encodeURIComponent(path),
      rand,
      sd: '0',
      time: String(time),
      ver: '4.0',
      version: P2P_SDK_VERSION,
      version_app: '8.9.7.101',
      vip: '0'
    }

    // psign：按 key 字典序只拼 value（已 URL 编码形态），两级 MD5
    const inner = Object.keys(params)
      .sort()
      .map((k) => params[k]!)
      .join('')
    const psign = md5(md5(inner) + PSIGN_SK)

    const query = Object.keys(params)
      .sort()
      .map((k) => `${k}=${params[k]}`)
      .concat(`psign=${psign}`)

    const res = await Http.post(
      `https://d.pcs.baidu.com/rest/2.0/pcs/file?${query.join('&')}`,
      {
        Cookie: cookie,
        'User-Agent': UA_P2SP,
        Accept: '*/*',
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      '0'
    )
    const json = Http.json(res)
    if (json === null) throw new Error(`获取直链失败（HTTP ${res.status}）`)
    const errno = Number(json.errno ?? -1)
    if (errno !== 0) throw new Error(this.mapErrno(errno, String(json.show_msg ?? '')))

    // 优先取明文（encrypt=0）且 https 的 CDN 候选，按 rank 升序
    let best: string | null = null
    let bestRank = Number.MAX_SAFE_INTEGER
    for (const item of json.urls ?? []) {
      if (!item || typeof item !== 'object') continue
      const u = String(item.url ?? '')
      if (!u || Number(item.encrypt ?? 1) !== 0 || !u.startsWith('https://')) continue
      const rank = Number(item.rank ?? Number.MAX_SAFE_INTEGER)
      if (rank < bestRank) {
        bestRank = rank
        best = u
      }
    }
    if (best === null) throw new Error('未获取到可用的直链')
    return best
  }

  /**
   * rand = sha1(sha1Hex(BDUSS) + uid + sk + time + devuid)
   * ★ 注意：BDUSS 一项是 sha1 的**十六进制字符串**（按 ASCII 字节拼入），不是原始二进制摘要，
   *   与 YunX BaiduDownloadCrypto.makeRand 的 `sha1Hex(bduss).toByteArray(US_ASCII)` 严格一致。
   * ★ sk 是 RC4 解出的**原始字节**，必须按字节拼入，不能走 UTF-8 编码（会破坏 0x80+ 字节）。
   */
  private makeRand(bduss: string, uid: string, sk: Buffer, time: number, devuid: string): string {
    const material = Buffer.concat([
      Buffer.from(sha1hex(bduss), 'ascii'), // 40 位十六进制字符串，作为 ASCII 字节参与拼接
      Buffer.from(uid, 'utf8'),
      sk, // uinfo 解出的原始字节
      Buffer.from(String(time), 'ascii'),
      Buffer.from(devuid, 'ascii')
    ])
    return createHash('sha1').update(material).digest('hex')
  }

  /** uinfo → Base64 → RC4(uid) → sk 原始字节 */
  private decodeUinfo(uinfo: string, uid: string): Buffer {
    const cipher = Buffer.from(uinfo, 'base64')
    if (cipher.length === 0) return Buffer.alloc(0)
    return this.rc4(cipher, uid)
  }

  private rc4(data: Buffer, key: string): Buffer {
    if (!key) return data
    const keyBuf = Buffer.from(key, 'utf8')
    const s = new Uint8Array(256)
    for (let i = 0; i < 256; i++) s[i] = i
    let j = 0
    for (let i = 0; i < 256; i++) {
      j = (j + s[i]! + keyBuf[i % keyBuf.length]!) & 0xff
      const t = s[i]!
      s[i] = s[j]!
      s[j] = t
    }
    const out = Buffer.alloc(data.length)
    let i = 0
    j = 0
    for (let y = 0; y < data.length; y++) {
      i = (i + 1) & 0xff
      j = (j + s[i]!) & 0xff
      const t = s[i]!
      s[i] = s[j]!
      s[j] = t
      out[y] = data[y]! ^ s[(s[i]! + s[j]!) & 0xff]!
    }
    return out
  }

  /** devuid / deviceid 由 BDUSS 派生（不采集硬件标识） */
  private deviceIdentity(bduss: string): [string, string] {
    const digest = createHash('sha256').update(`yunx|download|${bduss}`, 'utf8').digest()
    const devuid = digest.toString('hex').slice(0, 32).toUpperCase()
    // 取前 8 字节拼成 63 位正整数；用高低 32 位 Number 运算，避免 BigInt 字面量
    // （Nitro 的 es2019 目标不支持 `0n` 字面量，运行时可能直接崩）
    const hi = digest.readUInt32BE(0) & 0x7fffffff // 丢掉最高位，保证为正
    const lo = digest.readUInt32BE(4)
    const masked = hi * 4294967296 + lo
    return [devuid, String(Math.max(1, Math.floor(masked)))]
  }

  // ------------------------------------------------------------ 账号信息

  private async bdstoken(cookie: string): Promise<string> {
    const key = `bdstoken|${md5(cookie)}`
    const hit = cache.get(key)
    if (hit) return hit

    const res = await Http.get(
      `https://pan.baidu.com/api/gettemplatevariable?clienttype=0&app_id=${APP_ID}` +
        `&web=1&fields=${encodeURIComponent('["bdstoken"]')}`,
      { Cookie: cookie, 'User-Agent': UA_WEB }
    )
    const json = Http.json(res)
    const token = json && Number(json.errno ?? -1) === 0 ? String(json.result?.bdstoken ?? '') : ''
    if (!token) {
      throw new Error('获取 bdstoken 失败：百度登录态可能已失效，请更新后台 Cookie')
    }
    cache.set(key, token)
    return token
  }

  private async uid(cookie: string): Promise<string | null> {
    const key = `uid|${md5(cookie)}`
    if (cache.has(key)) {
      const v = cache.get(key)!
      return v === '' ? null : v
    }
    const res = await Http.get(
      `https://pan.baidu.com/api/gettemplatevariable?clienttype=0&app_id=${APP_ID}` +
        `&web=1&fields=${encodeURIComponent('["uk"]')}`,
      { Cookie: cookie, 'User-Agent': UA_WEB }
    )
    const json = Http.json(res)
    const uid = json && Number(json.errno ?? -1) === 0 ? String(json.result?.uk ?? '').trim() : ''
    const clean = uid === '' || uid === 'null' ? '' : uid
    cache.set(key, clean)
    return clean === '' ? null : clean
  }

  private async uinfo(cookie: string): Promise<string> {
    const key = `uinfo|${md5(cookie)}`
    const hit = cache.get(key)
    if (hit !== undefined) return hit

    const res = await Http.post(
      'https://pan.baidu.com/api/report/user',
      {
        Cookie: cookie,
        'User-Agent': UA_WEB,
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest'
      },
      `action=pc_uniyunguanjia_login&timestamp=${Math.floor(Date.now() / 1000)}`
    )
    const json = Http.json(res)
    const uinfo = json && Number(json.errno ?? -1) === 0 ? String(json.uinfo ?? '') : ''
    cache.set(key, uinfo)
    return uinfo
  }

  // ------------------------------------------------------------ 公共

  private cookie(account: Account | null): string {
    return account ? String(account.cookie ?? '').trim() : ''
  }

  /** 百度 errno → 可读提示 */
  private mapErrno(errno: number, showMsg: string): string {
    const map: Record<number, string> = {
      [-6]: '百度登录态已失效，请更新后台 Cookie',
      [-1]: '请求参数错误',
      2: '分享凭证缺失（需重新校验提取码）',
      [-9]: '提取码错误',
      [-12]: '该分享已失效或已被取消',
      [-21]: '分享文件不存在',
      112: '页面已过期，请重试',
      9019: '分享链接已失效',
      8001: '转存文件数超过限制'
    }
    if (errno in map) return `${map[errno]}（errno=${errno}）`
    const base = showMsg || '百度接口错误'
    return `${base}（errno=${errno}）`
  }
}
