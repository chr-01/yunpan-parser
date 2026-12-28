/**
 * 后台 API 封装：/api/admin/{action}
 */

export interface AdminResult<T = any> {
  ok: boolean
  status: number
  data: T
  message?: string
}

export async function adminApi<T = any>(
  action: string,
  opts: { method?: 'GET' | 'POST'; body?: Record<string, any>; query?: Record<string, any> } = {}
): Promise<AdminResult<T>> {
  const method = opts.method ?? (opts.body ? 'POST' : 'GET')
  let url = `/api/admin/${encodeURIComponent(action)}`

  if (opts.query) {
    const qs = Object.entries(opts.query)
      .filter(([, v]) => v !== '' && v !== null && v !== undefined)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&')
    if (qs) url += `?${qs}`
  }

  try {
    const res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: opts.body ? { 'Content-Type': 'application/json' } : {},
      body: opts.body ? JSON.stringify(opts.body) : undefined
    })
    const data = await res.json().catch(() => ({ ok: false, message: `HTTP ${res.status}` }))
    return { ok: !!data.ok, status: res.status, data, message: data.message }
  } catch (e: any) {
    return {
      ok: false,
      status: 0,
      data: {} as T,
      message: `网络请求失败：${e?.message ?? '未知错误'}`
    }
  }
}
