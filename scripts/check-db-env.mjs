#!/usr/bin/env node
/**
 * 构建前置检查：生产环境必须配好 Upstash Redis 环境变量，否则**直接让部署失败**。
 *
 * 为什么要在构建期就拦：
 *   Serverless 环境下，缺数据库变量若静默降级成内存存储，站点能打开但配置 / 额度 /
 *   密钥 / 解析记录会在每次冷启动后全部丢失 —— 用户以为部署成功了，实则数据全丢。
 *   与其部署出一个「假能用」的站点，不如在构建阶段就失败，把引导信息直接打到
 *   Vercel 的 Build Logs 里，让人照着做。
 *
 * 触发条件：VERCEL=1 或 NODE_ENV=production。
 * 逃生口：ALLOW_MEMORY_STORE=1（明确知道自己在干什么时用）。
 * 本地 npm run dev / npm run build 不受影响，只打警告。
 */

const isProduction = !!process.env.VERCEL || process.env.NODE_ENV === 'production'
const escapeHatch = process.env.ALLOW_MEMORY_STORE === '1'

/** 两套命名都认：Vercel 侧边栏 Storage 创建的注入 KV_*；Marketplace 的 Upstash 注入 UPSTASH_REDIS_REST_* */
const PAIRS = [
  ['KV_REST_API_URL', 'KV_REST_API_TOKEN'],
  ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']
]

const clean = (v) => (v || '').trim()

const found = PAIRS.find(([u, t]) => clean(process.env[u]) && clean(process.env[t]))

const YELLOW = '\x1b[33m'
const RED = '\x1b[31m'
const GREEN = '\x1b[32m'
const DIM = '\x1b[2m'
const RESET = '\x1b[0m'

if (found) {
  console.log(`${GREEN}✓${RESET} 已检测到 Upstash Redis 配置：${found[0]} / ${found[1]}`)
  process.exit(0)
}

const anyUrl = PAIRS.some(([u]) => clean(process.env[u]))
const anyToken = PAIRS.some(([, t]) => clean(process.env[t]))
let missing = 'KV_REST_API_URL、KV_REST_API_TOKEN'
if (anyUrl && !anyToken) missing = 'KV_REST_API_TOKEN'
else if (!anyUrl && anyToken) missing = 'KV_REST_API_URL'
else if (anyUrl && anyToken) missing = 'URL 与 TOKEN 需来自同一套命名（别混用 KV_* 和 UPSTASH_REDIS_REST_*）'

const guide = [
  '',
  `${RED}╔══════════════════════════════════════════════════════════════════════╗${RESET}`,
  `${RED}║  部署中止：未检测到 Upstash Redis 环境变量                          ║${RESET}`,
  `${RED}╚══════════════════════════════════════════════════════════════════════╝${RESET}`,
  '',
  `缺少：${RED}${missing}${RESET}`,
  '',
  '本项目必须连接 Upstash Redis 才能运行 —— 站点配置、游客额度、密钥、解析记录',
  '全部存在 Redis 里。缺少这些变量时部署出来的站点每次冷启动都会丢光数据，',
  '所以这里选择直接让构建失败，而不是给你一个「看起来能用」的假站点。',
  '',
  `${YELLOW}解决步骤：${RESET}`,
  '  1. 打开 Vercel 项目 → 左侧菜单 Storage',
  '  2. 点 Create → 选 Upstash（Free 免费套餐足够用）',
  '  3. 创建完成后在该数据库页面点右上角「Connect to Project」，选中本项目',
  `     ${DIM}（会自动注入 KV_REST_API_URL / KV_REST_API_TOKEN 等变量）${RESET}`,
  '  4. 回到 Deployments → 右上角 Redeploy 重新部署',
  '',
  `${YELLOW}若你用的是别处自建的 Upstash 数据库：${RESET}`,
  '  Project Settings → Environment Variables 里手动加一对（注意成对，URL 要 https:// 开头）：',
  `    ${DIM}KV_REST_API_URL${RESET}    = https://xxx.upstash.io`,
  `    ${DIM}KV_REST_API_TOKEN${RESET}  = xxxxxxxxxxxxxxxx`,
  `  ${DIM}（或旧命名 UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN）${RESET}`,
  '',
  `${DIM}注意：同批注入的 REDIS_URL / KV_URL 是 redis:// 协议，REST 客户端用不了，别只配它们。${RESET}`,
  `${DIM}本地开发不需要配，npm run dev 会自动用内存存储。${RESET}`,
  ''
]

if (!isProduction) {
  console.warn(`${YELLOW}⚠${RESET} 未配置 Upstash Redis，本地构建将使用内存存储（仅开发用）。`)
  console.warn(`${DIM}  部署到 Vercel 时必须配置 KV_REST_API_URL / KV_REST_API_TOKEN。${RESET}`)
  process.exit(0)
}

if (escapeHatch) {
  console.warn(`${YELLOW}⚠${RESET} 未配置 Upstash Redis，但设置了 ALLOW_MEMORY_STORE=1，继续以内存存储构建。`)
  console.warn(`${YELLOW}  数据会在每次冷启动后丢失，仅用于临时调试。${RESET}`)
  process.exit(0)
}

console.error(guide.join('\n'))
process.exit(1)
