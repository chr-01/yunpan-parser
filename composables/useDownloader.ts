/**
 * 推送直链到下载器（aria2 JSON-RPC 2.0）。
 *
 * Motrix / Motrix Next / AriaNg / Aria2Android 等都内置 aria2，所以同一个
 * `aria2.addUri` 就能通吃；用户只要填自己的 RPC 地址即可。
 *
 * ★ 为什么在浏览器里直连而不是走服务器：
 *   RPC 地址基本都是用户本机的 localhost（127.0.0.1:6800 / 16800），
 *   服务器在境外，根本够不着本机回环地址；浏览器端 fetch 才能打到用户自己机器。
 *
 * ★ 传输协议：aria2 的 RPC 有 HTTP 和 WebSocket 两种。
 *   - 浏览器发 HTTP POST 到 localhost，**必须**由 aria2 侧放开跨域：
 *     `rpc-allow-origin-all=true`（Motrix 默认开，裸 aria2 默认不开）。
 *   - WebSocket（ws://）不受同源策略约束，是最稳的路子，所以默认走 WS。
 *   - 填 http:// 时会自动尝试转 ws://，转不通再退回 HTTP POST。
 */

export interface DownloadTask {
  url: string
  filename: string
  size?: number
  /** 直链要求的请求头（UA / Referer / Cookie 等），aria2 用 header 数组 */
  headers?: Record<string, string>
}

export interface RpcConfig {
  /** RPC 地址，如 ws://localhost:16800/jsonrpc */
  endpoint: string
  /** RPC 密钥（aria2 的 --rpc-secret），可留空 */
  token: string
  /** 下载目录，留空用下载器默认 */
  dir: string
  /** 单任务线程数，0 表示不指定 */
  connections: number
  /**
   * 最小分片大小，留空跟随下载器。
   *
   * ★ 这才是连接数的真正闸门：aria2 的连接数 ≤ 分片数，而分片数由
   *   min-split-size 与 piece-length 决定。实测（aria2-next 3.1.5，28MB 文件）：
   *     min-split-size=1M   → 峰值 11 连接
   *     min-split-size=256K → 峰值 50 连接
   *   下载器出厂默认 1M，所以线程数填 256 实际只用得上 10 个左右。
   *
   * ★ 留空是刻意的默认值：网盘直链 CDN 不一定支持任意粒度的 Range，
   *   分片切太碎可能被服务端拒绝（返回 416 / 忽略 Range 直接给全量），
   *   反而导致下载失败或速度更慢。要改请自行确认目标 CDN 的容忍度。
   */
  minSplitSize: string
  /** 覆盖 UA（有些网盘直链必须指定 UA 才给下载） */
  userAgent: string
}

export type PushOutcome =
  | { ok: true; gid: string }
  | { ok: false; error: string; hint?: string }

export const RPC_PRESETS: Array<{ key: string; label: string; endpoint: string; note: string }> = [
  { key: 'motrix', label: 'Motrix', endpoint: 'ws://localhost:16800/jsonrpc', note: 'Motrix 桌面版默认端口' },
  { key: 'aria2', label: 'Aria2', endpoint: 'ws://localhost:6800/jsonrpc', note: '裸 aria2 默认端口' },
  { key: 'motrix-next', label: 'Motrix Next', endpoint: 'ws://localhost:12589/jsonrpc', note: 'Motrix Next 常见端口' },
  { key: 'rayburst', label: 'Rayburst', endpoint: 'ws://localhost:29100/jsonrpc', note: 'Rayburst / Aria2 Next 默认端口' }
]

const STORE_KEY = 'yp_rpc_cfg'
/** 标记「用户已确认过配置」，用于首次强制填写 */
const CONFIRMED_KEY = 'yp_rpc_confirmed'

/** 默认线程数：实测 aria2-next 3.1.5 接受 256 */
export const DEFAULT_CONNECTIONS = 256

export function defaultRpcConfig(): RpcConfig {
  return {
    endpoint: RPC_PRESETS[0]!.endpoint,
    token: '',
    dir: '',
    connections: DEFAULT_CONNECTIONS,
    minSplitSize: '',
    userAgent: ''
  }
}

/** 用户是否已经确认过下载器配置（首次推送前为 false，需强制填写） */
export function isRpcConfirmed(): boolean {
  try {
    return localStorage.getItem(CONFIRMED_KEY) === '1'
  } catch {
    return false
  }
}

export function markRpcConfirmed(): void {
  try {
    localStorage.setItem(CONFIRMED_KEY, '1')
  } catch {
    /* 隐私模式忽略 */
  }
}

export function loadRpcConfig(): RpcConfig {
  const fallback = defaultRpcConfig()
  try {
    const raw = localStorage.getItem(STORE_KEY)
    if (!raw) return fallback
    const p = JSON.parse(raw)
    if (!p || typeof p !== 'object') return fallback
    return {
      endpoint: String(p.endpoint ?? fallback.endpoint),
      token: String(p.token ?? ''),
      dir: String(p.dir ?? ''),
      connections: Number(p.connections ?? DEFAULT_CONNECTIONS) || 0,
      minSplitSize: String(p.minSplitSize ?? ''),
      userAgent: String(p.userAgent ?? '')
    }
  } catch {
    return fallback
  }
}

export function saveRpcConfig(cfg: RpcConfig): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(cfg))
  } catch {
    /* 隐私模式下 localStorage 不可写，忽略即可 */
  }
}

/** 把用户填的地址规整成 { ws, http } 两个候选端点（ws 优先） */
function endpoints(raw: string): { ws: string; http: string } | null {
  const v = raw.trim()
  if (!v) return null

  // 只写了「localhost:6800」这种裸地址：补全协议与路径
  let u = v
  if (!/^(wss?|https?):\/\//i.test(u)) u = `ws://${u}`
  if (!/\/jsonrpc\b/i.test(u)) u = u.replace(/\/+$/, '') + '/jsonrpc'

  let parsed: URL
  try {
    parsed = new URL(u)
  } catch {
    return null
  }

  const http = `http${parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? 's' : ''}://${
    parsed.host
  }${parsed.pathname}${parsed.search}`

  // ws → http 时保留协议安全级别；http → ws 同理
  const ws = `ws${parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? 's' : ''}://${
    parsed.host
  }${parsed.pathname}${parsed.search}`

  return { ws, http }
}

/**
 * 校验最小分片写法。
 *
 * ★ 边界全部是实测出来的（aria2-next 3.1.5，逐个 addUri 试 + getOption 复核）：
 *   下界 = 16384（16K）：15K / 16383 拒绝，16384 / 16K 接受
 *   上界 = 1073741824（1G）：1073741825 / 2G 拒绝
 *   接受写法：16K / 256K / 1M / 1G / 1024K / 1.5M（带单位），
 *             16384 / 1000000（纯字节数，只要 ≥ 16384）
 *   拒绝写法：1K / 2K / 8K（低于下界）、1024 / 2048 / 8192（无单位且低于下界）、
 *             abc / 1MB / 2G
 * 填错会让 addUri 整个失败，所以在推送前先拦一道，给出可读提示。
 */
const MIN_SPLIT_LOWER = 16 * 1024 // 16K，实测下界
const MIN_SPLIT_UPPER = 1024 * 1024 * 1024 // 1G，实测上界

export function validateMinSplitSize(raw: string): string {
  const v = raw.trim()
  if (!v) return '' // 留空合法：跟随下载器

  // aria2 支持 <数字>[K|M|G] 与纯字节数，也接受小数（1.5M）；允许空格（"1 M"）
  const m = /^(\d+(?:\.\d+)?)\s*([KMGkmg])?$/.exec(v)
  if (!m) return '格式不对，应类似 1M、256K、20M'

  const num = Number(m[1])
  const unit = (m[2] || '').toUpperCase()
  const bytes =
    unit === 'G' ? num * 1024 ** 3 : unit === 'M' ? num * 1024 ** 2 : unit === 'K' ? num * 1024 : num

  if (bytes < MIN_SPLIT_LOWER) return '不能小于 16K（aria2 实测下限）'
  if (bytes > MIN_SPLIT_UPPER) return '不能大于 1G（aria2 实测上限）'
  return ''
}

/** 构造 aria2.addUri 参数 */
function addUriParams(task: DownloadTask, cfg: RpcConfig): Record<string, any> {
  const headers: string[] = []
  const h = task.headers ?? {}
  for (const [k, v] of Object.entries(h)) {
    if (!v) continue
    headers.push(`${k}: ${v}`)
  }
  // 用户在配置里指定了 UA 覆盖驱动返回的 UA
  if (cfg.userAgent.trim()) {
    const idx = headers.findIndex((x) => /^user-agent:/i.test(x))
    if (idx >= 0) headers[idx] = `User-Agent: ${cfg.userAgent.trim()}`
    else headers.push(`User-Agent: ${cfg.userAgent.trim()}`)
  }

  const options: Record<string, any> = {}
  if (task.filename) options.out = task.filename
  if (cfg.dir.trim()) options.dir = cfg.dir.trim()
  if (cfg.connections > 0) {
    options['max-connection-per-server'] = cfg.connections
    // split 一起给：只设 max-connection-per-server 时 aria2 仍按全局 split 切分
    options.split = cfg.connections
  }
  // 最小分片：留空则不传，跟随下载器自己的设置（默认 1M）
  if (cfg.minSplitSize.trim()) options['min-split-size'] = cfg.minSplitSize.trim()
  if (headers.length) options.header = headers
  // 直链通常带签名且不支持续传探测，关掉分段冲突检测更稳
  options.continue = true

  const params: any[] = []
  // ★ aria2 规定 RPC 密钥必须是 params 的**第一个**元素（"token:xxx"），
  //   放在 uri 后面会被判参数错误。
  if (cfg.token.trim()) params.push(`token:${cfg.token.trim()}`)
  // ★ 第一个业务参数是 **uris 字符串数组**，不是单个字符串。
  //   实测 aria2-next 3.1.5 传单个字符串直接报 "expected an array of strings"。
  params.push([task.url])
  params.push(options)
  return { params }
}

let rpcSeq = 0

/** 通过 WebSocket 打一次 aria2 RPC */
function callWs(endpoint: string, method: string, params: any[], timeoutMs = 8000): Promise<any> {
  return new Promise((resolve, reject) => {
    let ws: WebSocket
    try {
      ws = new WebSocket(endpoint)
    } catch (e: any) {
      reject(new Error(`WebSocket 地址无效：${e?.message ?? endpoint}`))
      return
    }

    const id = `yp-${Date.now()}-${++rpcSeq}`
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        ws.close()
      } catch {
        /* ignore */
      }
      reject(new Error('连接下载器超时，请确认下载器已启动且 RPC 地址正确'))
    }, timeoutMs)

    const fail = (msg: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        ws.close()
      } catch {
        /* ignore */
      }
      reject(new Error(msg))
    }

    ws.onopen = () => {
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    }
    ws.onmessage = (ev) => {
      if (settled) return
      let data: any
      try {
        data = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (!data || String(data.id) !== id) return
      settled = true
      clearTimeout(timer)
      try {
        ws.close()
      } catch {
        /* ignore */
      }
      if (data.error) {
        reject(new Error(String(data.error.message || '下载器返回错误')))
        return
      }
      resolve(data.result)
    }
    ws.onerror = () => fail('无法连接下载器，请检查 RPC 地址与下载器是否已启动')
    ws.onclose = () => fail('与下载器的连接被关闭')
  })
}

/** 通过 HTTP POST 打一次 aria2 RPC（需要下载器放开跨域） */
async function callHttp(endpoint: string, method: string, params: any[], timeoutMs = 8000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: `yp-${Date.now()}`, method, params }),
      signal: ctrl.signal
    })
    const data: any = await res.json().catch(() => null)
    if (!data) throw new Error(`下载器返回了非 JSON 响应（HTTP ${res.status}）`)
    if (data.error) throw new Error(String(data.error.message || '下载器返回错误'))
    return data.result
  } finally {
    clearTimeout(timer)
  }
}

/** 探活：aria2.getVersion */
export async function pingDownloader(
  endpoint: string,
  token = ''
): Promise<PushOutcome & { version?: string; product?: string }> {
  const eps = endpoints(endpoint)
  if (!eps) return { ok: false, error: 'RPC 地址格式不正确' }

  const params: any[] = []
  if (token.trim()) params.push(`token:${token.trim()}`)
  const pick = (r: any) => ({
    ok: true as const,
    gid: '',
    version: String(r?.version ?? ''),
    // aria2-next / Rayburst 会带 product 字段（如 "aria2-next"）
    product: String(r?.product ?? '')
  })
  try {
    return pick(await callWs(eps.ws, 'aria2.getVersion', params, 6000))
  } catch (e: any) {
    const wsErr = String(e?.message ?? e)
    try {
      return pick(await callHttp(eps.http, 'aria2.getVersion', params, 6000))
    } catch (e2: any) {
      const httpErr = String(e2?.message ?? e2)
      // 密钥错 / 未授权要单独点出来，否则用户只会看到「连不上」
      const authErr = /Unauthorized|unauthorized|1 Unauthorized/.test(wsErr)
      return {
        ok: false,
        error: authErr ? 'RPC 密钥不正确或未填写' : wsErr,
        hint: authErr
          ? '该下载器要求 RPC 密钥，请在下载器「RPC 密钥」里复制后填到 Token 框'
          : `WebSocket 与 HTTP 两种方式都没连上。HTTP 侧报错：${httpErr}`
      }
    }
  }
}

/** 推送单个任务 */
export async function pushTask(task: DownloadTask, cfg: RpcConfig): Promise<PushOutcome> {
  if (!task.url) return { ok: false, error: '该文件还没有直链，请先解析直链' }

  const eps = endpoints(cfg.endpoint)
  if (!eps) return { ok: false, error: 'RPC 地址格式不正确' }

  // 最小分片填错会让 addUri 直接失败，先拦一道
  const splitErr = validateMinSplitSize(cfg.minSplitSize)
  if (splitErr) return { ok: false, error: `最小分片${splitErr}` }

  const { params } = addUriParams(task, cfg)

  try {
    const gid = await callWs(eps.ws, 'aria2.addUri', params)
    return { ok: true, gid: String(gid ?? '') }
  } catch (e: any) {
    const wsErr = String(e?.message ?? e)
    // WS 不通时退回 HTTP：裸 aria2 只监听 HTTP 但可能开了 rpc-allow-origin-all
    try {
      const gid = await callHttp(eps.http, 'aria2.addUri', params)
      return { ok: true, gid: String(gid ?? '') }
    } catch (e2: any) {
      return {
        ok: false,
        error: wsErr,
        hint: /Failed to fetch|NetworkError|load failed/i.test(String(e2?.message))
          ? 'HTTP 方式被浏览器跨域拦截：裸 aria2 需在启动参数里加 --rpc-allow-origin-all=true，或改用 ws:// 地址'
          : String(e2?.message ?? e2)
      }
    }
  }
}

/** 批量推送：返回逐条结果 */
export async function pushTasks(
  tasks: DownloadTask[],
  cfg: RpcConfig,
  onProgress?: (done: number, total: number) => void
): Promise<Array<{ task: DownloadTask; outcome: PushOutcome }>> {
  const out: Array<{ task: DownloadTask; outcome: PushOutcome }> = []
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i]!
    out.push({ task, outcome: await pushTask(task, cfg) })
    onProgress?.(i + 1, tasks.length)
  }
  return out
}
