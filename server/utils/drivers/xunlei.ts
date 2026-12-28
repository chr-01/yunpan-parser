/**
 * 迅雷网盘驱动（对齐 YunX XunleiApi / XunleiResolveRepository）。
 *
 * 链路：
 *   1. GET /drive/v1/share          分享详情 + 提取码状态 + pass_code_token（**游客可用**）
 *   2. GET /drive/v1/share/detail   子目录列表（游客可用）
 *   3. 取直链（**必须登录**）：
 *      POST /drive/v1/share/restore 转存（同步返回 trace_file_ids 映射）
 *      → GET /drive/v1/files/{id}   文件详情里的 links.application/octet-stream.url
 *      → POST /drive/v1/files:batchDelete 清理临时文件
 *
 * 关键点（踩过的坑）：
 *   - 游客模式**不带** Authorization 头：带上空 Bearer 反而被服务端判 unauthenticated。
 *   - 分享接口三种提取码状态（PASS_CODE_EMPTY / _ERROR / _NEED）都返回 HTTP 200 + 空 files，
 *     必须显式识别，否则会被误判成「目录为空」。
 *   - requests 需要 X-Device-Id 与 X-Captcha-Token（网页版 captcha_sign，9 盐算法）。
 *   - ★ 临时目录接口 `POST /drive/v1/files` 已被风控封死（实测 2026-12：无论 action 写成
 *     哪种形式、请求体怎么变体，一律返回 captcha_invalid / error_code 9）。
 *     因此转存改为「优先建临时目录，失败即回退到**网盘根目录**（parent_id 传空串）」，
 *     取到直链后立刻 batchDelete 清理。同名冲突迅雷会自动改名（如 xxx(1).zip）。
 */

import { createHash, randomBytes } from 'node:crypto'
import type { Account, FileItem, LinkItem, ListResult, Session } from '~/types'
import type { Driver } from './types'
import * as Http from '../http'

const PAN_BASE = 'https://api-pan.xunlei.com'
const WEB_CLIENT_ID = 'Xqp0kJBXWhwaTpB6'
const WEB_CLIENT_VERSION = '1.93.10'
const WEB_SIGN_HOST = 'pan.xunlei.com'

/** 网页版 captcha 盐（9 条，顺序敏感，约 20 天轮换一次） */
const WEB_CAPTCHA_SALTS = [
  'DVM8BRQfJWDsIE0JbH5GCUM0z0jU1yGymBTj4Eyloazv1F+w0G7ig',
  'T',
  'a1fUxfjOO1/dW++DpGupRgw9P93L',
  'aktKbp+/lQc3MvlMHIupt65LjAgJOL6ttMFvTKK+7+WKubSf9rT',
  'SB/ne9FQUnQmWz4Wuv9KqKfGOBOCUubpHpECxOHfD4hNoMclYA2Yq',
  'sOZFBQ8IMFy3OFjAIf/eA65iqFvS9TIKzLyrhiT6',
  'ZhJdLgL7MGh2GanboB0yk',
  'Osf',
  'v'
]

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const SEC_CH_UA = '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"'
const TEMP_DIR = 'YunX临时转存'

const md5 = (s: string) => createHash('md5').update(s, 'utf8').digest('hex')

/** captcha_token 进程内缓存（服务端 expires_in=300s，保守取 240s） */
const captchaCache = new Map<string, { token: string; exp: number }>()

/** 游客设备号（进程内固定，Serverless 每次冷启动会换，够用） */
let guestDevice: string | null = null

/**
 * 登录态设备号：按账号 id 固定（进程内）。
 *
 * ★ 不能每次请求都新生成：device_id 与 captcha_token 强绑定，频繁换设备号会被风控
 *   判为异常（实测 captcha/init 直接不返回 token，全链路 captcha_invalid）。
 * ★ 也不能直接用 Cookie 里的 `wdi10.` 前缀格式 —— 网页版接口不认该格式。
 */
const accountDevices = new Map<string, string>()

export class XunleiDriver implements Driver {
  platform() {
    return 'xl'
  }

  name() {
    return '迅雷网盘'
  }

  /** 取直链必须登录（转存需要网盘空间）；游客仅能列目录 */
  needAccount() {
    return true
  }

  // ------------------------------------------------------------ 会话

  async session(shareId: string, pwd: string, account: Account | null): Promise<Session> {
    const url =
      `${PAN_BASE}/drive/v1/share` +
      `?share_id=${encodeURIComponent(shareId)}` +
      `&pass_code=${encodeURIComponent(pwd)}` +
      `&limit=100&page_token=&thumbnail_size=SIZE_SMALL`

    const data = await this.pan(url, account, null, 'GET:/drive/v1/share')

    // 三种提取码状态都返回 HTTP 200 + 空 files，必须显式识别，
    // 否则会被误判成「目录为空」。
    const status = String(data.share_status ?? '')
    if (status === 'PASS_CODE_ERROR') throw new Error('提取码错误，请核对后重试')
    if (status === 'PASS_CODE_EMPTY' || status === 'PASS_CODE_NEED') {
      throw new Error('该分享需要提取码，请补充提取码')
    }

    return {
      share_id: shareId,
      token: String(data.pass_code_token ?? ''),
      title: String(data.title ?? ''),
      extra: { pass_code: pwd }
    }
  }

  // ------------------------------------------------------------ 列表

  async list(dirId: string, session: Session, account: Account | null): Promise<ListResult> {
    const isRoot = !dirId || dirId === '0'
    const all: FileItem[] = []
    let pageToken = ''
    let pages = 0
    let title = String(session.title ?? '')

    do {
      let data: any
      if (isRoot) {
        const url =
          `${PAN_BASE}/drive/v1/share` +
          `?share_id=${encodeURIComponent(session.share_id)}` +
          `&pass_code=${encodeURIComponent(String(session.extra?.pass_code ?? ''))}` +
          `&limit=100&page_token=${encodeURIComponent(pageToken)}` +
          `&thumbnail_size=SIZE_SMALL`
        data = await this.pan(url, account, null, 'GET:/drive/v1/share')
        if (!title) title = String(data.title ?? '')
      } else {
        const url =
          `${PAN_BASE}/drive/v1/share/detail` +
          `?share_id=${encodeURIComponent(session.share_id)}` +
          `&parent_id=${encodeURIComponent(dirId)}` +
          `&pass_code_token=${encodeURIComponent(session.token)}` +
          `&limit=100&page_token=${encodeURIComponent(pageToken)}` +
          `&thumbnail_size=SIZE_SMALL`
        data = await this.pan(url, account, null, 'GET:/drive/v1/share/detail')
      }

      const files = Array.isArray(data.files) ? data.files : []
      for (const item of files) {
        if (!item || typeof item !== 'object') continue
        all.push({
          fid: String(item.id ?? ''),
          name: String(item.name ?? ''),
          size: Number(item.size ?? 0) || 0,
          is_dir: String(item.kind ?? '') === 'drive#folder',
          pdir_fid: String(item.parent_id ?? ''),
          token: '',
          mtime: String(item.modified_time ?? '')
        })
      }
      pageToken = String(data.next_page_token ?? '')
      pages++
    } while (pageToken !== '' && pages < 20)

    return { title, files: all, next: '' }
  }

  // ------------------------------------------------------------ 直链

  async link(file: FileItem, session: Session, account: Account | null): Promise<LinkItem> {
    if (!account || !String(account.cookie ?? '').trim()) {
      throw new Error('迅雷取直链需要登录态，请在后台配置迅雷 Token')
    }
    const fid = String(file.fid ?? '')
    if (!fid) throw new Error('文件 ID 缺失')

    // 1) 尝试准备临时目录；失败（接口被风控封死）则回退到网盘根目录
    const dirId = await this.ensureTempDir(account)

    // 2) 转存（同步返回 trace_file_ids 映射）。dirId 为空串表示直接转存到根目录
    const savedId = await this.restore(session, [fid], dirId, account)

    // 3) 取文件详情直链
    const url =
      `${PAN_BASE}/drive/v1/files/${encodeURIComponent(savedId)}` +
      `?_magic=2021&usage=PLAY&thumbnail_size=SIZE_LARGE` +
      `&with=hdr10&with=subtitle_files&with=task&with=public_share_tag`
    const data = await this.pan(url, account, null, `GET:/drive/v1/files/${savedId}`)

    let link = String(data.links?.['application/octet-stream']?.url ?? '')
    if (!link) link = String(data.web_content_link ?? '')
    if (!link) {
      // 没拿到直链也要清理掉刚转存的文件，避免污染用户网盘
      await this.batchDelete([savedId], account, String(data.space ?? ''))
      throw new Error('未获取到直链')
    }

    // 4) 清理临时文件（直链自带签名，删除不影响下载）
    await this.batchDelete([savedId], account, String(data.space ?? ''))

    return {
      url: link,
      filename: String(data.name ?? file.name ?? ''),
      size: Number(data.size ?? file.size ?? 0) || 0,
      headers: { 'User-Agent': DESKTOP_UA },
      note: dirId ? '登录态转存' : '登录态转存（根目录）'
    }
  }

  // ------------------------------------------------------------ 辅助

  /**
   * 准备转存目标目录。
   *
   * 返回空串表示「直接转存到网盘根目录」。
   * 临时目录接口 `POST /drive/v1/files` 自 2026-12 起被风控封死（captcha_invalid），
   * 因此这里只做一次尝试，失败立刻降级，不再阻断整个取链流程。
   */
  private async ensureTempDir(account: Account): Promise<string> {
    try {
      const res = await this.pan(
        `${PAN_BASE}/drive/v1/files`,
        account,
        { kind: 'drive#folder', name: TEMP_DIR, parent_id: '', space: '' },
        'POST:/drive/v1/files'
      )
      const id = String(res?.id ?? '')
      if (id) return id
      console.warn('[yunpan] xunlei temp dir: 创建返回空 id，降级为根目录转存')
    } catch (e: any) {
      console.warn(
        `[yunpan] xunlei temp dir 不可用（${e?.message || e}），降级为根目录转存`
      )
    }
    return ''
  }

  private async restore(
    session: Session,
    fileIds: string[],
    parentId: string,
    account: Account
  ): Promise<string> {
    const res = await this.pan(
      `${PAN_BASE}/drive/v1/share/restore`,
      account,
      {
        share_id: session.share_id,
        pass_code_token: session.token,
        parent_id: parentId,
        ancestor_ids: [],
        file_ids: fileIds,
        specify_parent_id: true
      },
      'POST:/drive/v1/share/restore'
    )

    // params.trace_file_ids 是 JSON 字符串：{"分享文件id":"转存后新id"}
    const trace = String(res.params?.trace_file_ids ?? '')
    if (trace) {
      try {
        const map = JSON.parse(trace)
        if (map && typeof map === 'object') {
          for (const old of fileIds) {
            const v = (map as any)[old]
            if (typeof v === 'string' && v) return v
          }
        }
      } catch {
        /* ignore */
      }
    }

    const fallback = String(res.file_id ?? '')
    if (!fallback) throw new Error('转存失败：未获取到新文件')
    return fallback
  }

  private async batchDelete(ids: string[], account: Account, space = ''): Promise<void> {
    if (!ids.length) return
    // 实测 space 必须是字符串；根目录文件详情返回的 space 为 "SPACE_SAFE"。
    // 先按文件实际 space 删，失败再退回空串重试一次，两种都被风控拦下才记警告。
    const candidates = space ? [space, ''] : ['']
    for (const sp of candidates) {
      try {
        await this.pan(
          `${PAN_BASE}/drive/v1/files:batchDelete`,
          account,
          { ids, space: sp },
          'POST:/drive/v1/files:batchDelete'
        )
        return
      } catch (e: any) {
        console.warn(`[yunpan] xunlei cleanup failed (space="${sp}"):`, e?.message)
      }
    }
  }

  // ------------------------------------------------------------ 请求

  /**
   * 打 pan 接口并解析。
   *
   * ★ 风控要求（实测 2026-12）：所有 /drive/v1/* 接口（含游客模式）都强制要求
   *   X-Captcha-Token，缺失直接返回 captcha_invalid（detail: captcha_token is empty）。
   *   且 captcha_token 与 client_id / client_version 强绑定 —— 请求头必须与
   *   captcha/init 时完全一致（都用网页版 WEB_CLIENT_ID + WEB_CLIENT_VERSION），
   *   混用 App 端版本会报 client_id not match。
   */
  private async pan(
    url: string,
    account: Account | null,
    body: Record<string, any> | null,
    action: string
  ): Promise<any> {
    const token = account ? String(account.cookie ?? '').trim() : ''
    const deviceId = account ? this.accountDeviceId(account) : this.guestDeviceId()

    const headers: Record<string, string> = {
      'User-Agent': DESKTOP_UA,
      Accept: 'application/json;charset=UTF-8',
      'X-Device-Id': deviceId,
      'X-Client-Id': WEB_CLIENT_ID,
      'X-Client-Version': WEB_CLIENT_VERSION,
      'Sec-Ch-Ua': SEC_CH_UA,
      'Sec-Ch-Ua-Mobile': '?0',
      'Content-Type': 'application/json',
      Origin: 'https://pan.xunlei.com',
      Referer: 'https://pan.xunlei.com/'
    }

    if (token) headers.Authorization = `Bearer ${token}`

    // 登录态与游客态都要带 captcha_token
    const captcha = await this.captchaToken(deviceId, action, account)
    if (captcha) headers['X-Captcha-Token'] = captcha

    const payload = body === null ? null : JSON.stringify(body)
    const res = body === null ? await Http.get(url, headers) : await Http.post(url, headers, payload)

    const json = Http.json(res)
    if (json === null) {
      if (res.error) throw new Error(`迅雷接口请求失败：${res.error}`)
      throw new Error(`迅雷接口返回异常（HTTP ${res.status}）`)
    }

    // 迅雷错误结构（实测两种）：
    //   A) {"error":{"code":"PASS_CODE_ERROR","message":"..."}}
    //   B) {"error":"invalid_argument","error_code":3,"error_description":"请求参数错误","error_details":[...]}
    //   另有 {"error_code":"...","message":"..."}
    if (json.error !== undefined && json.error !== null) {
      const err = json.error
      let code: string
      let msg: string
      if (typeof err === 'object') {
        code = String(err.code ?? '')
        msg = String(err.message ?? '')
      } else {
        // 形态 B：error 本身就是错误码，可读描述在 error_description
        code = String(err)
        msg = String(json.error_description ?? json.message ?? '')
        // error_details 里的 detail 往往最具体（如 share_id can not be empty）
        let detail = ''
        for (const d of json.error_details ?? []) {
          if (d && typeof d === 'object' && d.detail) {
            detail = String(d.detail)
            break
          }
        }
        if (detail) msg = msg ? `${msg}：${detail}` : detail
      }
      throw new Error(this.mapError(code, msg))
    }

    if (json.error_code !== undefined && String(json.error_code) !== '' && String(json.error_code) !== '0') {
      throw new Error(this.mapError(String(json.error_code), String(json.message ?? '')))
    }

    return json
  }

  private mapError(code: string, msg: string): string {
    switch (code) {
      case 'PASS_CODE_ERROR':
        return '提取码错误，请核对后重试'
      case 'PASS_CODE_NEED':
      case 'PASS_CODE_EMPTY':
        return '该分享需要提取码'
      case 'UNAUTHENTICATED':
      case '401':
        return '迅雷登录态已失效，请更新后台 Token'
      case 'CAPTCHA_INVALID':
        return '迅雷风控校验未通过，请稍后重试'
      case 'invalid_argument':
        return '分享链接无效或已失效，请检查链接是否完整'
      default:
        return msg || `迅雷接口错误${code ? `（${code}）` : ''}`
    }
  }

  // ------------------------------------------------------------ captcha

  /** 取（并缓存）网页版 captcha_token */
  private async captchaToken(
    deviceId: string,
    action: string,
    account: Account | null
  ): Promise<string> {
    // 账号里若已预先存了 token（后台可填）优先使用
    const preset = account ? String(account.extra?.captcha_token ?? '').trim() : ''
    if (preset) return preset

    const cacheKey = `${deviceId}|${action}`
    const nowSec = Math.floor(Date.now() / 1000)
    const hit = captchaCache.get(cacheKey)
    if (hit && hit.exp > nowSec) return hit.token

    const ts = String(Date.now())
    const body = {
      action,
      captcha_token: '',
      client_id: WEB_CLIENT_ID,
      device_id: deviceId,
      meta: {
        client_version: WEB_CLIENT_VERSION,
        package_name: WEB_SIGN_HOST,
        timestamp: ts,
        captcha_sign: this.captchaSign(deviceId, ts)
      }
    }

    const res = await Http.post(
      'https://xluser-ssl.xunlei.com/v1/shield/captcha/init',
      {
        'User-Agent': DESKTOP_UA,
        Accept: 'application/json;charset=UTF-8',
        'Content-Type': 'application/json',
        'X-Client-Id': WEB_CLIENT_ID,
        'X-Device-Id': deviceId,
        // ★ 必须与 pan() 的请求头一致（网页版），否则服务端报 client_id not match
        'X-Client-Version': WEB_CLIENT_VERSION,
        'Sec-Ch-Ua': SEC_CH_UA,
        'Sec-Ch-Ua-Mobile': '?0',
        Origin: 'https://pan.xunlei.com',
        Referer: 'https://pan.xunlei.com/'
      },
      JSON.stringify(body)
    )

    const json = Http.json(res)
    const token = json ? String(json.captcha_token ?? '') : ''
    if (!token) {
      // 拿不到验证码令牌：降级为不带该头（部分 GET 接口仍可用），不阻断流程
      console.warn(
        `[yunpan] xunlei captcha init failed: HTTP ${res.status} ${res.body.slice(0, 200)}`
      )
      return ''
    }
    captchaCache.set(cacheKey, { token, exp: nowSec + 240 })
    return token
  }

  /** 网页版 captcha_sign：raw = client_id + version + host + device_id + ts → 9 层 md5(raw+salt)，前缀 "1." */
  private captchaSign(deviceId: string, tsMs: string): string {
    let h = WEB_CLIENT_ID + WEB_CLIENT_VERSION + WEB_SIGN_HOST + deviceId + tsMs
    for (const salt of WEB_CAPTCHA_SALTS) h = md5(h + salt)
    return '1.' + h
  }

  // ------------------------------------------------------------ 设备

  private guestDeviceId(): string {
    if (!guestDevice) guestDevice = this.newDeviceId()
    return guestDevice
  }

  /**
   * 登录态设备号。
   *
   * 优先用后台显式配置的 device_id（必须是 32 位 hex）；`wdi10.` 前缀的网页版 Cookie
   * deviceid 不被接口接受，直接丢弃，退回进程内按账号固定的随机 32 位 hex。
   */
  private accountDeviceId(account: Account): string {
    const key = String((account as any).id ?? account.cookie ?? 'default')
    const cached = accountDevices.get(key)
    if (cached) return cached

    const preset = String(account.extra?.device_id ?? '').trim()
    const id = /^[0-9a-f]{32}$/i.test(preset) ? preset.toLowerCase() : this.newDeviceId()
    accountDevices.set(key, id)
    return id
  }

  private newDeviceId(): string {
    return randomBytes(16).toString('hex')
  }
}
