/**
 * 统一 API 封装：自动带上同源凭证，解析 402 / 401 等业务响应。
 */

export interface ApiResult<T = any> {
  ok: boolean
  status: number
  data: T
  message?: string
}

export async function apiFetch<T = any>(
  path: string,
  init: RequestInit = {}
): Promise<ApiResult<T>> {
  try {
    const res = await fetch(path, {
      credentials: 'same-origin',
      ...init,
      headers: {
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers || {})
      }
    })
    const data = await res.json().catch(() => ({}))
    return {
      ok: !!data.ok,
      status: res.status,
      data,
      message: data.message
    }
  } catch (e: any) {
    return {
      ok: false,
      status: 0,
      data: {} as T,
      message: `网络请求失败：${e?.message ?? '未知错误'}`
    }
  }
}

/** 复制文本（优先 Clipboard API，回退 execCommand） */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      /* 回退 */
    }
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  ta.remove()
  return ok
}

export function humanSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '-'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${(bytes / 1024 ** i).toFixed(i > 0 ? 2 : 0)} ${units[i]}`
}

export function fmtTime(ts: number): string {
  if (!ts) return '-'
  const d = new Date(ts * 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(
    d.getMinutes()
  )}:${p(d.getSeconds())}`
}
