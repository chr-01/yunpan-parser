/**
 * Nitro 服务端插件：启动自检 + 首次启动时确保管理员密码已初始化。
 *
 * 数据库自检是「运行时兜底」：正常情况下 scripts/check-db-env.mjs 已在构建期
 * 拦下缺变量的部署（prebuild）；这里再兜一层，防止有人改了 buildCommand
 * 或用别的方式绕过构建检查，导致站点带着内存存储上线、每次冷启动丢光数据。
 */

import { ensureAdminPassword } from '../utils/auth'
import { MissingDatabaseEnvError, useStore, dbEnvSource, missingDbEnv } from '../utils/store'

export default defineNitroPlugin(async () => {
  // ---------------------------------------------------------------- 数据库自检
  try {
    useStore()
    const src = dbEnvSource()
    if (src === '未配置') {
      console.warn(
        '[yunpan] ⚠ 未配置 Upstash Redis，当前使用内存存储（仅限本地开发）。' +
          '部署到 Vercel 必须配置 KV_REST_API_URL / KV_REST_API_TOKEN。'
      )
    } else {
      console.log(`[yunpan] 数据库已连接（环境变量来源：${src}）`)
    }
  } catch (e: any) {
    if (e instanceof MissingDatabaseEnvError || e?.name === 'MissingDatabaseEnvError') {
      console.error('\n' + e.message + '\n')
      console.error(`[yunpan] 缺失变量：${(missingDbEnv() || []).join('、')}`)
      // 不在此处抛出：让每个接口各自返回可读的 503，避免整个站点 500 白屏
      return
    }
    console.error('[yunpan] 数据库初始化失败：', e?.stack || e)
    return
  }

  // ---------------------------------------------------------------- 管理员密码
  try {
    await ensureAdminPassword()
  } catch (e: any) {
    console.warn('[yunpan] 初始化管理员密码失败：', e?.message)
  }
})
