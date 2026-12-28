/**
 * 夸克网盘驱动（对齐 YunX QuarkApi / QuarkResolveRepository）。
 *
 * 链路：
 *   1. sharepage/token   取 stoken（带提取码）
 *   2. sharepage/detail  列分享文件（fid / share_fid_token）
 *   3. 取直链（按策略）：
 *      - 登录态免转存：file/download 带 fids + fids_token + pwd_id + stoken
 *      - 登录态转存：  建临时目录 → sharepage/save → 轮询 task → file/download
 *      - 游客：        file/download 带分享参数（服务端限约 50MB）
 *
 * 直链防盗链必须带 Referer: https://pan.quark.cn/
 */

import type { Account, FileItem, LinkItem, ListResult, Session } from '~/types'
import type { Driver } from './types'
import * as Http from '../http'
import { boolConfig, strConfig } from '../config'

const API_BASE = 'https://drive-pc.quark.cn'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.12-a038f7b798 Safari/537.36 Channel/pckk_other_ch'
const REFERER = 'https://pan.quark.cn/'
/**
 * ★ Origin 必须是纯源（协议+主机+端口），**不能带尾斜杠或路径**。
 *   实测：带尾斜杠（https://pan.quark.cn/）会被服务端 CORS 校验拒绝，
 *   返回 403 "Invalid CORS request"。因此必须与 REFERER 分开定义。
 */
const ORIGIN = 'https://pan.quark.cn'
const TEMP_DIR = 'YunX临时转存'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * ★ 登录态直链的下载请求头必须带 Cookie，否则 CDN 直接 412。
 *
 * 夸克直链签名绑定「取链那一刻」的 Cookie：下载时若不带，或带的是过期那份，
 * CDN 一律 412 Precondition Failed（同类缺陷见 AlistGo/alist#830）。
 * 因此这里把登录 Cookie 与取链响应 Set-Cookie 里刷新的 __puus / __pugs 合并，
 * 用最新那份去下载。
 *
 * @param cookie 账号登录 Cookie
 * @param res    file/download 的响应（可能下发刷新的 __puus）
 */
function mergeDownloadCookie(cookie: string, res: Http.HttpResponse): string {
  const base = cookie.trim()
  const fresh = Http.setCookies(res)
  const overrides = ['__puus', '__pugs', '__puus_v', '__pugs_v']
    .filter((k) => fresh[k])
    .map((k) => `${k}=${fresh[k]}`)
  if (!overrides.length) return base

  // 去掉 base 里同名的旧值，再用响应里的新值覆盖，避免发两份 __puus
  const drop = new Set(overrides.map((o) => o.split('=')[0]!))
  const kept = base
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s && !drop.has(s.split('=')[0] ?? ''))
  return [...kept, ...overrides].join('; ')
}

export class QuarkDriver implements Driver {
  platform() {
    return 'kk'
  }

  name() {
    return '夸克网盘'
  }

  /** 游客可取链，但服务端限约 50MB；配置了账号则走登录态 */
  needAccount() {
    return false
  }

  // ------------------------------------------------------------ 会话

  async session(shareId: string, pwd: string, account: Account | null): Promise<Session> {
    const res = await Http.post(
      `${API_BASE}/1/clouddrive/share/sharepage/token?pr=ucpro&fr=pc`,
      this.headers(account),
      JSON.stringify({
        pwd_id: shareId,
        passcode: pwd,
        support_visit_limit_private_share: true
      })
    )
    const data = this.data(res, '获取分享信息失败')
    const stoken = String(data.stoken ?? '')
    if (!stoken) throw new Error('未获取到分享凭证（分享可能已失效）')

    return {
      share_id: shareId,
      token: stoken,
      title: String(data.title ?? ''),
      extra: { first_fid: String(data.first_fid ?? '') }
    }
  }

  // ------------------------------------------------------------ 列表

  async list(dirId: string, session: Session, account: Account | null): Promise<ListResult> {
    const dir = !dirId || dirId === '0' ? '0' : dirId
    const all: FileItem[] = []
    let page = 1
    const title = String(session.title ?? '')

    // 翻页：单页 100，封顶 20 页
    let batch: any[] = []
    do {
      const url =
        `${API_BASE}/1/clouddrive/share/sharepage/detail?pr=ucpro&fr=pc` +
        `&pwd_id=${encodeURIComponent(session.share_id)}` +
        `&stoken=${encodeURIComponent(session.token)}` +
        `&pdir_fid=${encodeURIComponent(dir)}` +
        `&ver=2&force=0` +
        `&_page=${page}&_size=100` +
        `&_fetch_banner=0&_fetch_share=0&fetch_relate_conversation=0&_fetch_total=1` +
        `&_sort=file_type:asc,file_name:asc`

      const res = await Http.get(url, {
        ...this.headers(account),
        Origin: ORIGIN,
        Referer: REFERER
      })
      const data = this.data(res, '获取文件列表失败')
      batch = Array.isArray(data.list) ? data.list : []

      for (const item of batch) {
        if (!item || typeof item !== 'object') continue
        all.push({
          fid: String(item.fid ?? ''),
          name: String(item.file_name ?? ''),
          size: Number(item.size ?? 0) || 0,
          is_dir: !!item.dir,
          pdir_fid: String(item.pdir_fid ?? dir),
          token: String(item.share_fid_token ?? ''),
          mtime: String(item.updated_at ?? '')
        })
      }
      page++
    } while (batch.length === 100 && page <= 20)

    return { title, files: all, next: '' }
  }

  // ------------------------------------------------------------ 直链

  async link(file: FileItem, session: Session, account: Account | null): Promise<LinkItem> {
    const fid = String(file.fid ?? '')
    const fidToken = String(file.token ?? '')
    if (!fid) throw new Error('文件 ID 缺失')

    const cookie = account ? String(account.cookie ?? '') : ''
    const strategy = (await strConfig('link_strategy', 'auto')).toLowerCase()

    // 1) 登录态免转存（首选：不占用网盘空间、不留临时目录）
    if (cookie && strategy !== 'transfer') {
      try {
        return await this.linkWithoutSave(fid, fidToken, session, cookie)
      } catch (e) {
        if (strategy === 'direct') throw e
        // auto：个别分享类型服务端仍要求先转存，回退转存链路
      }
    }

    // 2) 登录态转存
    if (cookie) return await this.linkViaTransfer(fid, fidToken, file, session, cookie)

    // 3) 游客直链（服务端限约 50MB）
    return await this.linkGuest(fid, fidToken, session)
  }

  /** 免转存取链（登录态） */
  private async linkWithoutSave(
    fid: string,
    fidToken: string,
    session: Session,
    cookie: string
  ): Promise<LinkItem> {
    const res = await Http.post(
      `${API_BASE}/1/clouddrive/file/download?pr=ucpro&fr=pc&sys=win32&ve=3.23.2`,
      this.headers({ cookie } as Account),
      JSON.stringify({
        fids: [fid],
        fids_token: [fidToken],
        pwd_id: session.share_id,
        stoken: session.token,
        speedup_session: '',
        token: ''
      })
    )
    const item = this.downloadItem(res, '获取直链失败')
    return {
      url: item.download_url,
      filename: item.filename,
      size: item.size,
      // ★ 必须带 Cookie：夸克 CDN 校验登录态，缺了直接 412（下载器表现为速度恒为 0）
      headers: {
        Referer: REFERER,
        'User-Agent': UA,
        Cookie: mergeDownloadCookie(cookie, res)
      },
      note: '登录态免转存'
    }
  }

  /** 转存后取链（登录态） */
  private async linkViaTransfer(
    fid: string,
    fidToken: string,
    file: FileItem,
    session: Session,
    cookie: string
  ): Promise<LinkItem> {
    const acc = { cookie } as Account
    const baseDir = await this.ensureTempDir(cookie)
    // 每次落到唯一子目录：to_pdir_fid 不同 → 绕开夸克转存去重
    // （否则二次取链返回已删 fid → 21001）
    const subName = `tr_${Math.floor(Date.now() / 1000)}_${Math.floor(100000 + Math.random() * 900000)}`
    const subFid = await this.createFolder(subName, baseDir, cookie)

    const taskId = await this.saveShareFile(session, file, subFid, cookie)
    const savedFid = await this.pollTask(taskId, cookie)

    const res = await Http.post(
      `${API_BASE}/1/clouddrive/file/download?pr=ucpro&fr=pc&sys=win32&ve=3.23.2`,
      this.headers(acc),
      JSON.stringify({ fids: [savedFid] })
    )
    const item = this.downloadItem(res, '获取直链失败')

    // 默认不删临时目录：直链下载期间 fid 需存活
    const cleanup = await boolConfig('cleanup_after_link', false)
    if (cleanup) await this.deleteFile(subFid, cookie)

    return {
      url: item.download_url,
      filename: item.filename,
      size: item.size,
      // ★ 同样必须带 Cookie（转存后取到的直链也是登录态签名）
      headers: {
        Referer: REFERER,
        'User-Agent': UA,
        Cookie: mergeDownloadCookie(cookie, res)
      },
      note: '登录态转存' + (cleanup ? '（已清理）' : `（临时文件保留于「${TEMP_DIR}」）`)
    }
  }

  /** 游客取链 */
  private async linkGuest(fid: string, fidToken: string, session: Session): Promise<LinkItem> {
    const res = await Http.post(
      `${API_BASE}/1/clouddrive/file/download?pr=ucpro&fr=pc&sys=win32&ve=3.23.2`,
      {
        'User-Agent': UA,
        'Content-Type': 'application/json',
        Referer: REFERER
      },
      JSON.stringify({
        fids: [fid],
        fids_token: [fidToken],
        pwd_id: session.share_id,
        stoken: session.token,
        speedup_session: '',
        token: ''
      })
    )
    // 游客直链必须回带本次响应下发的 __pugs（缺了 CDN 返回 412）
    const cookies = Http.setCookies(res)
    const pugs = cookies.__pugs ? `__pugs=${cookies.__pugs}` : ''

    const item = this.downloadItem(res, '游客取链失败')
    const headers: Record<string, string> = { Referer: REFERER, 'User-Agent': UA }
    if (pugs) headers.Cookie = pugs

    return {
      url: item.download_url,
      filename: item.filename,
      size: item.size,
      headers,
      note: '游客模式（夸克仅允许游客取单个图片文件，其余需在后台配置 Cookie）'
    }
  }

  // ------------------------------------------------------------ 转存辅助

  private async ensureTempDir(cookie: string): Promise<string> {
    const res = await Http.get(
      `${API_BASE}/1/clouddrive/file?pr=ucpro&fr=pc&pdir_fid=0&page=1&size=100`,
      this.headers({ cookie } as Account)
    )
    const data = this.data(res, '读取网盘目录失败')
    for (const item of data.list ?? []) {
      if (
        item &&
        typeof item === 'object' &&
        (!!item.dir || Number(item.isdir ?? 0) === 1) &&
        String(item.file_name ?? '') === TEMP_DIR
      ) {
        return String(item.fid)
      }
    }
    return await this.createFolder(TEMP_DIR, '0', cookie)
  }

  private async createFolder(name: string, parentFid: string, cookie: string): Promise<string> {
    const res = await Http.post(
      `${API_BASE}/1/clouddrive/file?pr=ucpro&fr=pc`,
      this.headers({ cookie } as Account),
      JSON.stringify({
        pdir_fid: parentFid,
        file_name: name,
        dir_path: '',
        dir_init_lock: false
      })
    )
    const data = this.data(res, '创建临时目录失败')
    const fid = String(data.fid ?? '')
    if (!fid) throw new Error('创建临时目录失败')
    return fid
  }

  private async saveShareFile(
    session: Session,
    file: FileItem,
    toDirFid: string,
    cookie: string
  ): Promise<string> {
    const res = await Http.post(
      `${API_BASE}/1/clouddrive/share/sharepage/save?pr=ucpro&fr=pc`,
      this.headers({ cookie } as Account),
      JSON.stringify({
        pwd_id: session.share_id,
        stoken: session.token,
        pdir_fid: String(file.pdir_fid ?? '0'),
        to_pdir_fid: toDirFid,
        fid_list: [String(file.fid)],
        fid_token_list: [String(file.token ?? '')],
        scene: 'link'
      })
    )
    const data = this.data(res, '转存失败')
    const taskId = String(data.task_id ?? '')
    if (!taskId) throw new Error('转存失败：未获取到任务号')
    return taskId
  }

  /** 轮询异步任务，返回转存后的新 fid（最多 10 次 × 1s） */
  private async pollTask(taskId: string, cookie: string): Promise<string> {
    const url =
      `${API_BASE}/1/clouddrive/task?pr=ucpro&fr=pc` +
      `&task_id=${encodeURIComponent(taskId)}&retry_index=0`

    for (let i = 0; i < 10; i++) {
      const res = await Http.get(url, this.headers({ cookie } as Account))
      const json = Http.json(res)
      if (json && Number(json.status ?? 0) === 200) {
        const data = json.data
        if (data && typeof data === 'object') {
          const finished =
            Number(data.finished_at ?? 0) > 0 ||
            Number(data.status ?? 0) === 2 ||
            Number(data.task_status ?? 0) === 2
          if (finished) {
            const fid = String(data.save_as?.save_as_top_fids?.[0] ?? '')
            if (fid) return fid
          }
        }
      }
      if (i < 9) await sleep(1000)
    }
    throw new Error('转存超时，请重试')
  }

  private async deleteFile(fid: string, cookie: string): Promise<void> {
    try {
      await Http.post(
        `${API_BASE}/1/clouddrive/file/delete?pr=ucpro&fr=pc&uc_param_str=`,
        this.headers({ cookie } as Account),
        JSON.stringify({ action_type: 2, filelist: [fid], exclude_fids: [] })
      )
    } catch (e: any) {
      console.warn('[yunpan] quark cleanup failed:', e?.message)
    }
  }

  // ------------------------------------------------------------ 公共

  private headers(account: Account | null): Record<string, string> {
    const h: Record<string, string> = {
      'User-Agent': UA,
      'Content-Type': 'application/json',
      Referer: REFERER
    }
    const cookie = account ? String(account.cookie ?? '').trim() : ''
    if (cookie) h.Cookie = cookie
    return h
  }

  /** 校验 status 并返回 data；失败时透传服务端 message */
  private data(res: Http.HttpResponse, fallback: string): any {
    const json = Http.json(res)
    if (json === null) {
      if (res.error) throw new Error(`${fallback}：${res.error}`)
      throw new Error(`${fallback}（HTTP ${res.status}，可能被风控拦截）`)
    }
    if (Number(json.status ?? 0) !== 200) {
      const msg = String(json.message ?? '').trim()
      throw new Error(msg || fallback)
    }
    const data = json.data
    return data && typeof data === 'object' ? data : {}
  }

  /** 解析 download 接口响应，取第一项 */
  private downloadItem(
    res: Http.HttpResponse,
    fallback: string
  ): { download_url: string; filename: string; size: number } {
    const json = Http.json(res)
    if (json === null) throw new Error(`${fallback}（HTTP ${res.status}）`)

    const code = Number(json.code ?? 0)
    if (Number(json.status ?? 0) !== 200 && code !== 0) {
      const rawMsg = String(json.message ?? '').trim()
      let msg: string
      if (code === 31001) {
        // ★ 实测（2026-12）夸克已收紧游客策略：pc web 游客仅允许取单个图片文件，
        //   其余一律 require login（message: "pc web guest only allows single image"）。
        //   因此列目录可游客，取直链必须在后台配 Cookie。
        msg =
          '夸克取直链需要登录态：请在后台「平台凭证」配置夸克 Cookie' +
          (rawMsg ? `（服务端：${rawMsg}）` : '')
      } else if (code === 23018) {
        msg = '该文件超出游客取链上限，请在后台配置夸克 Cookie'
      } else if (code === 21001) {
        msg = '文件不存在或已失效（分享可能已取消）'
      } else {
        msg = rawMsg || fallback
      }
      throw new Error(msg)
    }

    const list = json.data
    if (!Array.isArray(list) || list.length === 0) throw new Error(`${fallback}：响应缺少直链`)
    const item = list[0] ?? {}
    const url = String(item.download_url ?? '')
    if (!url) throw new Error(`${fallback}：直链为空`)

    return {
      download_url: url,
      filename: String(item.file_name ?? item.filename ?? ''),
      size: Number(item.size ?? 0) || 0
    }
  }
}
