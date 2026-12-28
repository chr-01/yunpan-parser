/**
 * 解析驱动统一接口。
 *
 * 每个平台实现三个能力：
 *   session()  建立分享会话（校验提取码 / 拿凭证）
 *   list()     列指定目录
 *   link()     取单个文件直链
 * 另有 needAccount() 告诉上层「取直链是否必须登录」。
 */

import type { Account, FileItem, LinkItem, ListResult, Session } from '~/types'

export interface Driver {
  /** 平台代码：kk / bd / xl */
  platform(): string
  /** 展示名 */
  name(): string
  /** 取直链是否必须账号凭证 */
  needAccount(): boolean

  /**
   * 建立分享会话。
   * @param shareId 分享短码（百度为去掉开头 1 的 surl）
   * @param pwd     提取码，无则空串
   * @param account 凭证（null = 游客）
   * @throws Error 提取码错误 / 分享失效等，message 直接面向用户
   */
  session(shareId: string, pwd: string, account: Account | null): Promise<Session>

  /**
   * 列出目录内容。
   * @param dirId 目录标识（根目录传 '' 或 '0'）
   */
  list(dirId: string, session: Session, account: Account | null): Promise<ListResult>

  /** 取单个文件直链 */
  link(file: FileItem, session: Session, account: Account | null): Promise<LinkItem>
}

/** 从 Cookie 串里取某个字段值 */
export function cookieValue(cookie: string, name: string): string {
  for (const part of (cookie || '').split(';')) {
    const p = part.trim()
    if (p.startsWith(`${name}=`)) return p.slice(name.length + 1)
  }
  return ''
}

/** Cookie 串里是否含某个字段 */
export function hasCookie(cookie: string, name: string): boolean {
  return new RegExp(`(?:^|[;\\s])${name}\\s*=`).test(cookie || '')
}
