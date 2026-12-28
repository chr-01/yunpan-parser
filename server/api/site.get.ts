/**
 * GET /api/site —— 站点信息、平台列表、Turnstile 配置、当前额度。
 */

import { wrap, respond, VERSION } from '../utils/http-response'
import * as ShareLink from '../utils/sharelink'
import { intConfig, objConfig, strConfig } from '../utils/config'
import { clientIp, needResolvePassword, turnstileEnabled } from '../utils/guard'
import { Quota } from '../utils/quota'

export default wrap(async (event) => {
  const ip = await clientIp(event)
  const enabled = await objConfig<Record<string, boolean>>('platforms_enabled', {
    kk: true,
    bd: true,
    xl: true
  })

  const platforms = ShareLink.all().map((m) => ({
    code: m.code,
    key: m.key,
    label: m.label,
    enabled: enabled[m.key] !== false,
    pattern: m.tpl.replace('%s', 'xxx')
  }))

  const siteName = await strConfig('site_name', '闪链')
  const quota = await Quota.forGuest(ip)

  return respond(event, {
    site: {
      name: siteName,
      subtitle: await strConfig('site_subtitle', ''),
      description: await strConfig('site_description', ''),
      keywords: await strConfig('site_keywords', ''),
      footer: (await strConfig('footer_text', ''))
        .replace('{year}', String(new Date().getFullYear()))
        .replace('{site}', siteName),
      contact: await strConfig('contact_email', ''),
      version: VERSION,
      now: new Date().toISOString().replace('T', ' ').slice(0, 19)
    },
    platforms,
    turnstile: {
      enabled: await turnstileEnabled(),
      site_key: await strConfig('turnstile_site_key', '')
    },
    need_password: await needResolvePassword(),
    quota: quota.toJSON(),
    guest_quota: await intConfig('guest_daily_quota', 5)
  })
})
