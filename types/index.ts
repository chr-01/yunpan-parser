/**
 * 共享类型定义。
 */

/** 平台代码 */
export type Platform = 'kk' | 'bd' | 'xl'

/** 额度主体信息 */
export interface QuotaInfo {
  subject: string
  limit: number
  used: number
  remaining: number
  guest: boolean
}

/** 目录/文件条目 */
export interface FileItem {
  fid: string
  name: string
  size: number
  is_dir: boolean
  pdir_fid: string
  token: string
  mtime: string
}

/** 直链结果 */
export interface LinkItem {
  url: string
  filename: string
  size: number
  headers: Record<string, string>
  note: string
}

/** 驱动会话 */
export interface Session {
  share_id: string
  token: string
  title: string
  extra: Record<string, any>
}

/** 账号凭证 */
export interface Account {
  id: number
  platform: Platform
  label: string
  cookie: string
  extra: Record<string, any>
  enabled: boolean
  fail_count: number
  last_used_at: number
  last_error: string
  created_at: number
}

/** 列表返回 */
export interface ListResult {
  title: string
  files: FileItem[]
  next: string
  meta?: Record<string, string>
}

/** 解析结果 */
export interface ResolveResult {
  platform: Platform
  code: string
  label: string
  share_id: string
  link: string
  title: string
  files: FileItem[]
  links: Array<LinkItem & { index: number }>
  dir_count: number
  file_count: number
  cost: number
  truncated: boolean
  link_errors: Record<number, string>
  guest: boolean
  account_label: string
  cost_ms: number
}

/** 前端展示行 */
export interface ResultRow {
  index: number
  name: string
  size: number
  size_h: string
  mtime: string
  url: string
  headers: Record<string, string>
  note: string
  error: string
}

/** 统一 API 响应 */
export interface ApiResponse<T = any> {
  ok: boolean
  message?: string
  data?: T
  [key: string]: any
}
