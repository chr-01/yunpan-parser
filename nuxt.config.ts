// https://nuxt.com/docs/api/configuration/nuxt-config

/**
 * 后台路径（构建期决定）。
 *  - 默认 'admin'，即 /admin 与 /admin/login
 *  - 部署时设 ADMIN_PATH=自定义串（如 mgr-7f3a9c）即可把后台藏到 /mgr-7f3a9c，
 *    原 /admin 会直接 404。★ 必须写在 Vercel 的 Environment Variables 里（构建期读取）。
 */
const ADMIN_PATH = (process.env.ADMIN_PATH || 'admin').trim().replace(/^\/+|\/+$/g, '') || 'admin'

export default defineNuxtConfig({
  compatibilityDate: '2025-01-01',
  devtools: { enabled: false },

  // Vercel 部署：Nitro 的 vercel preset 自动识别，无需额外配置
  // （nitro 配置类型未暴露 preset 字段，这里断言一下）
  nitro: {
    preset: process.env.VERCEL ? 'vercel' : 'node-server'
  } as any,

  // 把 pages/admin/* 的路由整体改名到 ADMIN_PATH，源码目录不用动
  hooks: {
    'pages:extend'(pages) {
      const prefix = '/admin'
      for (const p of pages) {
        if (p.path === prefix || p.path.startsWith(prefix + '/')) {
          p.path = '/' + ADMIN_PATH + p.path.slice(prefix.length)
        }
      }
    }
  },

  css: ['~/assets/css/main.css'],
  runtimeConfig: {
    // ---- 服务端私有（仅 server/ 可读）----
    // 敏感配置加密主密钥：留空则自动生成并写入 Redis
    secretKey: process.env.SECRET_KEY || '',
    // 管理员账号：留空则首次启动使用 admin / admin123 并提示修改
    adminUsername: process.env.ADMIN_USERNAME || 'admin',
    adminPasswordHash: process.env.ADMIN_PASSWORD_HASH || '',

    // ---- 公开（前后端都可读）----
    public: {
      siteName: process.env.NUXT_PUBLIC_SITE_NAME || '闪链 - 云解析工具',
      siteSubtitle: process.env.NUXT_PUBLIC_SITE_SUBTITLE || '免费云解析工具',
      version: '1.0.0',
      // 后台路径：仅供后台页面自身做跳转用，前台页面不引用
      adminPath: ADMIN_PATH
    }
  },

  app: {
    head: {
      htmlAttrs: { lang: 'zh-CN' },
      meta: [
        { charset: 'utf-8' },
        { name: 'viewport', content: 'width=device-width, initial-scale=1' },
        { name: 'referrer', content: 'no-referrer' }
      ],
      link: [{ rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' }]
    }
  },

  // 服务端渲染关闭：纯 API + SPA，Vercel 上冷启动更快、体积更小
  ssr: false
})
