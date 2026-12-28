/**
 * 分享链接识别（对齐 YunX 的 ShareLinkParser）。
 *
 * 支持从整段分享文案里抠出链接与提取码：
 *   夸克 https://pan.quark.cn/s/<pwd_id>
 *   百度 https://pan.baidu.com/s/1<surl>?pwd=xxxx   （surl 不含开头的 "1"）
 *   迅雷 https://pan.xunlei.com/s/<share_id>?pwd=xxxx
 */

import type { Platform } from '~/types'

export interface ParsedShare {
  platform: Platform
  share_id: string
  pwd: string
  link: string
  label: string
}

interface PlatformMeta {
  regex: RegExp
  label: string
  tpl: string
}

const URL_REGEX = /https?:\/\/[^\s<>"'　]+/i

const PLATFORMS: Record<Platform, PlatformMeta> = {
  kk: {
    regex: /pan\.quark\.cn\/s\/([A-Za-z0-9]+)/i,
    label: '夸克网盘',
    tpl: 'https://pan.quark.cn/s/%s'
  },
  xl: {
    regex: /pan\.xunlei\.com\/s\/([A-Za-z0-9_-]+)/i,
    label: '迅雷网盘',
    tpl: 'https://pan.xunlei.com/s/%s'
  },
  // 百度：surl 取 "1" 之后的部分（verify / list 接口用 1 后面的部分）
  bd: {
    regex: /pan\.baidu\.com\/s\/1([A-Za-z0-9_-]+)/i,
    label: '百度网盘',
    tpl: 'https://pan.baidu.com/s/1%s'
  }
}

const PLATFORM_ORDER: Platform[] = ['kk', 'xl', 'bd']

/** 提取码：?pwd=xxxx / 迅雷与夸克文案里的「提取码：xxxx」 */
const PWD_URL_REGEX = /[?&](?:pwd|passcode|password)=([A-Za-z0-9]{4,8})/i
const PWD_TEXT_REGEX = /(?:提取码|访问码|密码)\s*[：:]\s*([A-Za-z0-9]{4,8})/u

/** 解析文本，返回平台 / shareId / 提取码 / 规范化链接 */
export function parse(text: string): ParsedShare | null {
  const src = (text || '').trim()
  if (!src) return null

  const m = URL_REGEX.exec(src)
  if (!m) return null
  // 去掉中文标点等尾巴
  const url = m[0].replace(/[。，,；;)\]}】"']+$/, '')

  for (const platform of PLATFORM_ORDER) {
    const meta = PLATFORMS[platform]
    const mm = meta.regex.exec(url)
    if (!mm) continue

    const shareId = mm[1]!
    let pwd = ''
    const pm = PWD_URL_REGEX.exec(url)
    if (pm) {
      pwd = pm[1]!
    } else {
      const tm = PWD_TEXT_REGEX.exec(src)
      if (tm) pwd = tm[1]!
    }
    return {
      platform,
      share_id: shareId,
      pwd,
      link: meta.tpl.replace('%s', shareId) + (pwd ? `?pwd=${pwd}` : ''),
      label: meta.label
    }
  }
  return null
}

/** 平台展示名 */
export function label(platform: string): string {
  return PLATFORMS[platform as Platform]?.label ?? '未知平台'
}

/** 平台代码 → 大写标识（KK / BD / XL），用于前端展示 */
export function code(platform: string): string {
  return String(platform).toUpperCase()
}

/** 是否支持该平台 */
export function supported(platform: string): platform is Platform {
  return platform in PLATFORMS
}

export function all(): Array<{ key: Platform; code: string; label: string; tpl: string }> {
  return PLATFORM_ORDER.map((key) => ({
    key,
    code: key.toUpperCase(),
    label: PLATFORMS[key].label,
    tpl: PLATFORMS[key].tpl
  }))
}
