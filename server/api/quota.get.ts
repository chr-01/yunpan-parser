/**
 * GET /api/quota?key=xxx —— 查询额度（有密钥查密钥额度，否则查游客额度）。
 */

import { getQuery } from 'h3'
import { wrap, respond, fail } from '../utils/http-response'
import { clientIp } from '../utils/guard'
import { Quota } from '../utils/quota'

export default wrap(async (event) => {
  const ip = await clientIp(event)
  const key = String(getQuery(event).key ?? '').trim()

  let quota: Quota
  try {
    quota = key ? await Quota.requireKey(key, ip) : await Quota.forGuest(ip)
  } catch (e: any) {
    fail(e?.message ?? '密钥无效', 400, { need_key: true })
  }

  return respond(event, { quota: quota.toJSON() })
})
