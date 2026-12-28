<script setup lang="ts">
/**
 * 前台首页。
 *
 * 参考 wpurl.cc 的卡片式布局：头部 → 平台导航卡 → 解析面板 → 结果区 → 页脚。
 * 全站不使用浏览器原生 alert / confirm / prompt。
 */

import { apiFetch } from '~/composables/useApi'
import { useToast } from '~/composables/useToast'
import { useTheme } from '~/composables/useTheme'
import type { DownloadTask } from '~/composables/useDownloader'

interface SiteInfo {
  site: {
    name: string
    subtitle: string
    description: string
    keywords: string
    footer: string
    contact: string
    version: string
  }
  platforms: Array<{ code: string; key: string; label: string; enabled: boolean; pattern: string }>
  turnstile: { enabled: boolean; site_key: string }
  need_password: boolean
  quota: any
  guest_quota: number
}

const toast = useToast()
const { theme, toggle: toggleTheme, init: initTheme } = useTheme()

const site = ref<SiteInfo | null>(null)
const quota = ref<any>(null)
const link = ref('')
const pwd = ref('')
const resolvePwd = ref('')
const cfToken = ref('')
const keyValue = ref('')
const platform = ref('')
const loading = ref(false)

const result = ref<any>(null)
const rows = ref<any[]>([])
const errorText = ref('')
const showResult = ref(false)

/** 正在解析直链的文件序号 */
const resolving = ref<number[]>([])
/** 批量解析进行中 */
const batchRunning = ref(false)
/** 额度不足时待重试的操作 */
const pendingAction = ref<null | (() => void)>(null)

const showKeyModal = ref(false)
const keyInput = ref('')
const keyTip = ref('每个密钥有独立额度，可向管理员索取。')
const keyTipErr = ref(false)

const showDisclaimer = ref(false)
const disclaimerAgreed = ref(false)

/** 「推送到下载器」弹窗：只放已取到直链的行 */
const showPushModal = ref(false)
const pushTasks = ref<Array<DownloadTask & { index: number }>>([])

/** 已取到直链的文件数 */
const readyCount = computed(() => rows.value.filter((r) => r.url).length)

function toPushTask(row: any): DownloadTask & { index: number } {
  return {
    index: row.index,
    url: String(row.url ?? ''),
    filename: String(row.name ?? ''),
    size: Number(row.size ?? 0) || 0,
    headers: (row.headers ?? {}) as Record<string, string>
  }
}

/** 推送全部已取到直链的文件 */
function openPushAll() {
  const list = rows.value.filter((r) => r.url).map(toPushTask)
  if (!list.length) {
    toast.warn('还没有可推送的直链，请先解析直链')
    return
  }
  pushTasks.value = list
  showPushModal.value = true
}

/** 只推送某一个文件 */
function openPushOne(index: number) {
  const row = rows.value.find((r) => r.index === index)
  if (!row || !row.url) {
    toast.warn('该文件还没有直链')
    return
  }
  pushTasks.value = [toPushTask(row)]
  showPushModal.value = true
}

const turnstileRef = ref<{ reset: () => void } | null>(null)

// ------------------------------------------------------------------ 时钟

const clock = ref('')
let clockTimer: ReturnType<typeof setInterval> | null = null

function tick() {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  const h = d.getHours()
  const period =
    h < 6 ? '凌晨' : h < 9 ? '早上' : h < 12 ? '上午' : h < 14 ? '中午' : h < 18 ? '下午' : h < 23 ? '晚上' : '深夜'
  clock.value = `现在是：${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${period} ${p(
    h
  )}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

// ------------------------------------------------------------------ 数据

async function loadSite() {
  const r = await apiFetch<SiteInfo>('/api/site')
  if (r.ok) {
    site.value = r.data
    quota.value = r.data.quota
    if (r.data.site?.name) useHead({ title: r.data.site.name })
  }
}

async function refreshQuota() {
  const url = '/api/quota' + (keyValue.value ? `?key=${encodeURIComponent(keyValue.value)}` : '')
  const r = await apiFetch(url)
  if (r.ok && r.data.quota) quota.value = r.data.quota
}

// ------------------------------------------------------------------ 解析

const cards = computed(() => {
  const map: Record<string, { code: string; name: string; hint: string }> = {
    kk: { code: 'KK', name: '夸克网盘', hint: 'pan.quark.cn/s/xxx' },
    bd: { code: 'BD', name: '百度网盘', hint: 'pan.baidu.com/s/1xxx' },
    xl: { code: 'XL', name: '迅雷网盘', hint: 'pan.xunlei.com/s/xxx' }
  }
  return (site.value?.platforms ?? []).map((p) => ({
    ...p,
    ...(map[p.key] ?? { code: p.code, name: p.label, hint: p.pattern })
  }))
})

function selectPlatform(p: { key: string; enabled: boolean; code: string; name: string }) {
  if (!p.enabled) {
    toast.warn('该平台暂未开放')
    return
  }
  platform.value = p.key
  const hints: Record<string, string> = {
    kk: '已选择夸克网盘（KK），请粘贴 pan.quark.cn/s/xxx 链接',
    bd: '已选择百度网盘（BD），请粘贴 pan.baidu.com/s/1xxx 链接',
    xl: '已选择迅雷网盘（XL），请粘贴 pan.xunlei.com/s/xxx 链接'
  }
  toast.ok(hints[p.key] ?? '已选择平台')
}

const resultTitle = computed(() => {
  if (loading.value) return '读取中'
  if (errorText.value) return '解析失败'
  if (!result.value) return '解析结果'
  return result.value.title || `${result.value.label} 分享内容`
})

const resultBadge = computed(() =>
  result.value ? `${result.value.code} · ${result.value.label}` : ''
)

const resultCount = computed(() => {
  if (!result.value) return ''
  const r = result.value
  const got = rows.value.filter((x) => x.url).length
  return (
    `${r.file_count} 个文件` +
    (r.dir_count > 0 ? ` / ${r.dir_count} 个文件夹` : '') +
    (got > 0 ? ` · 已取直链 ${got} 条` : '')
  )
})

/** 还没取到直链的文件序号 */
const pendingIndexes = computed(() =>
  rows.value.filter((r) => !r.url && !r.error).map((r) => r.index)
)

const canResolveAll = computed(() => pendingIndexes.value.length > 0 && !batchRunning.value)

const notices = computed(() => {
  const out: Array<{ type: 'warn' | 'ok' | 'err'; text: string }> = []
  const r = result.value
  if (!r) return out
  if (r.guest) {
    out.push({
      type: 'warn',
      text: '当前为游客模式：查询文件清单免费；取直链受各平台限制，未配置账号凭证时可能失败。'
    })
  }
  const got = rows.value.filter((x) => x.url).length
  const errCount = rows.value.filter((x) => x.error).length
  if (errCount > 0) {
    out.push({ type: 'warn', text: `有 ${errCount} 个文件未取到直链（已标注原因，不扣额度）。` })
  }
  if (got > 0 && got === rows.value.length) {
    out.push({ type: 'ok', text: '全部文件已取到直链，可直接复制到下载工具使用。' })
  }
  return out
})

/** 查询文件清单（免费） */
async function doParse() {
  const text = link.value.trim()
  if (!text) {
    toast.warn('请先粘贴分享链接')
    return
  }
  if (site.value?.turnstile.enabled && !cfToken.value) {
    toast.warn('请先完成人机验证')
    return
  }

  loading.value = true
  showResult.value = true
  errorText.value = ''
  result.value = null
  rows.value = []
  resolving.value = []
  batchRunning.value = false

  const r = await apiFetch('/api/parse', {
    method: 'POST',
    body: JSON.stringify({
      mode: 'list',
      link: text,
      pwd: pwd.value.trim(),
      resolve_password: resolvePwd.value,
      cf_token: cfToken.value
    })
  })

  loading.value = false
  const d = r.data ?? {}

  if (d.need_password) {
    toast.err('解析密码错误')
    return
  }
  if (d.need_turnstile) {
    toast.err(d.message || '人机验证未通过')
    turnstileRef.value?.reset()
    return
  }
  if (!r.ok) {
    errorText.value = d.message || r.message || '解析失败'
    toast.err(errorText.value)
    turnstileRef.value?.reset()
    return
  }

  result.value = d.result
  rows.value = d.rows ?? []
  turnstileRef.value?.reset()
  toast.ok(`已列出 ${rows.value.length} 个文件（免费），点击「解析直链」获取下载地址`)
}

/** 额度不足 → 弹「输入密钥」模态框（不用原生 prompt） */
function askForKey(retry: () => void, message: string) {
  if (message) toast.warn(message)
  keyInput.value = keyValue.value
  keyTip.value = '每个密钥有独立额度，可向管理员索取。'
  keyTipErr.value = false
  pendingAction.value = retry
  showKeyModal.value = true
}

/** 解析指定文件的直链（计费） */
async function resolveIndexes(indexes: number[], autoContinue = false) {
  if (!indexes.length) return
  if (!result.value) return

  resolving.value = [...new Set([...resolving.value, ...indexes])]

  const r = await apiFetch('/api/parse', {
    method: 'POST',
    body: JSON.stringify({
      mode: 'link',
      link: link.value.trim(),
      pwd: pwd.value.trim(),
      key: keyValue.value,
      resolve_password: resolvePwd.value,
      indexes
    })
  })

  resolving.value = resolving.value.filter((i) => !indexes.includes(i))
  const d = r.data ?? {}

  // 额度不足 → 弹密钥框，验证成功后自动续跑
  if (d.need_key) {
    if (d.quota) quota.value = d.quota
    batchRunning.value = false
    askForKey(() => {
      if (autoContinue) resolveAll()
      else if (indexes.length === 1) resolveIndexes(indexes, false)
    }, d.message || '解析额度不足')
    return
  }
  if (d.need_turnstile) {
    batchRunning.value = false
    toast.err(d.message || '人机验证已过期，请重新验证')
    turnstileRef.value?.reset()
    return
  }
  if (!r.ok) {
    batchRunning.value = false
    toast.err(d.message || r.message || '解析失败')
    return
  }

  if (d.quota) quota.value = d.quota

  // 回填直链与错误
  const linkMap = new Map<number, any>((d.links ?? []).map((l: any) => [l.index, l]))
  const errMap: Record<number, string> = d.errors ?? {}
  rows.value = rows.value.map((row) => {
    const l = linkMap.get(row.index)
    if (l) {
      // ★ headers 必须一起回填：网盘直链常校验 UA / Referer，
      //   推送到下载器时要用它构造 aria2 的 header 参数。
      return {
        ...row,
        url: String(l.url ?? ''),
        note: String(l.note ?? ''),
        error: '',
        headers: (l.headers ?? {}) as Record<string, string>,
        size: Number(l.size ?? row.size ?? 0) || 0
      }
    }
    if (errMap[row.index]) return { ...row, error: errMap[row.index] }
    return row
  })

  const got = (d.links ?? []).length
  const failed = Object.keys(errMap).length
  if (got > 0) toast.ok(`已取到 ${got} 条直链，消耗 ${d.cost ?? got} 个额度`)
  if (failed > 0) toast.err(`${failed} 个文件取链失败（未扣额度）`)

  // 额度用尽导致中途停止
  if (d.stopped && (d.skipped ?? []).length > 0) {
    batchRunning.value = false
    // 区分「额度不够」与「游客模式下取链本身被平台拒绝」
    const exhausted = quota.value
      ? quota.value.limit >= 0 && quota.value.used >= quota.value.limit
      : true
    if (exhausted) {
      askForKey(() => resolveAll(), `额度已用完，还有 ${d.skipped.length} 个文件未解析直链`)
    } else {
      toast.warn(`还有 ${d.skipped.length} 个文件未解析直链，可稍后单独重试`)
    }
  }
}

function resolveOne(index: number) {
  resolveIndexes([index], false)
}

/** 批量解析全部未取链的文件：按剩余额度逐批进行 */
async function resolveAll() {
  if (batchRunning.value || !result.value) return
  batchRunning.value = true

  const done = () =>
    rows.value.filter((r) => r.url || r.error).length

  while (true) {
    const pending = rows.value.filter((r) => !r.url && !r.error).map((r) => r.index)
    if (!pending.length) break

    const remain = quota.value
      ? quota.value.limit < 0
        ? pending.length
        : Math.max(0, quota.value.limit - quota.value.used)
      : pending.length
    if (remain <= 0) break

    const before = done()
    await resolveIndexes(pending.slice(0, Math.min(remain, 20)), true)
    // resolveIndexes 内部若弹了密钥框或出错，会把 batchRunning 置 false
    if (!batchRunning.value) return
    // 本批毫无进展（链接被改动导致索引对不上等）：停止，避免空转
    if (done() === before) break
  }
  batchRunning.value = false
}

// ------------------------------------------------------------------ 密钥

async function confirmKey() {
  const k = keyInput.value.trim()
  if (!k) {
    toast.warn('请输入密钥')
    return
  }
  const r = await apiFetch(`/api/quota?key=${encodeURIComponent(k)}`)
  if (!r.ok) {
    keyTip.value = r.message || '密钥无效'
    keyTipErr.value = true
    return
  }
  keyValue.value = k
  quota.value = r.data.quota
  showKeyModal.value = false
  keyTip.value = '每个密钥有独立额度，可向管理员索取。'
  keyTipErr.value = false

  const limit = Number(r.data.quota.limit)
  const left = Math.max(0, limit - Number(r.data.quota.used))
  toast.ok(`密钥有效，剩余 ${limit < 0 ? '∞' : left} 条直链额度`)

  // 验证成功后自动续跑刚才被打断的操作
  const retry = pendingAction.value
  pendingAction.value = null
  if (retry && (limit < 0 || left > 0)) retry()
}

async function clearKey() {
  keyValue.value = ''
  await refreshQuota()
  toast.ok('已切换回游客模式')
}

function clearAll() {
  link.value = ''
  pwd.value = ''
  resolvePwd.value = ''
  showResult.value = false
  result.value = null
  rows.value = []
  errorText.value = ''
  resolving.value = []
  batchRunning.value = false
}

// ------------------------------------------------------------------ 声明

function acceptDisclaimer() {
  try {
    localStorage.setItem('yp_disclaimer', '1')
  } catch {
    /* ignore */
  }
  showDisclaimer.value = false
}

const showRejectNotice = ref(false)

// ------------------------------------------------------------------ 生命周期

onMounted(async () => {
  initTheme()
  tick()
  clockTimer = setInterval(tick, 1000)

  try {
    if (localStorage.getItem('yp_disclaimer') !== '1') {
      setTimeout(() => (showDisclaimer.value = true), 400)
    }
  } catch {
    /* ignore */
  }

  await loadSite()
})

onBeforeUnmount(() => {
  if (clockTimer) clearInterval(clockTimer)
})
</script>

<template>
  <div class="container">
    <header>
      <div class="header-top">
        <h1>
          {{ site?.site.name || '闪链 - 云解析工具' }}
          <span v-if="site?.site.subtitle" class="subtitle">{{ site.site.subtitle }}</span>
        </h1>
        <div class="header-actions">
          <span class="time-display">{{ clock }}</span>
          <button class="icon-btn" type="button" title="切换主题" aria-label="切换主题" @click="toggleTheme">
            <svg
              width="17"
              height="17"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <circle cx="12" cy="12" r="4" />
              <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
            </svg>
          </button>
        </div>
      </div>

      <div class="separator-line"></div>

      <div class="features-section">
        <div class="features-text">
          <p>
            <strong>项目介绍：</strong>{{ site?.site.description || '免费云解析工具，支持夸克、百度、迅雷分享链接解析与直链获取。' }}
          </p>
          <p><strong>免责声明：</strong></p>
          <p>1：本工具仅供学习与个人用途使用，完全免费且不涉及任何商业化行为。用户在使用本工具时，必须严格遵守其所在地国家/地区的法律法规。任何利用本工具从事违法违规行为所引发的一切后果与法律责任，均应由用户自行承担。</p>
          <p>2：本工具提供的服务可能因网络、接口稳定性或不可抗力因素出现中断、延迟、错误等状况。我们无法保证服务的绝对连续性、及时性与准确性，也不对因此导致的任何直接、间接或偶然性损失承担法律责任。</p>
          <p>3：本工具不存储、不备份任何用户数据与个人信息，所有操作均通过各平台官方接口实时处理。用户须自行承担账号与数据安全责任。</p>
        </div>
      </div>
    </header>

    <!-- 平台导航卡 -->
    <div class="nav-grid">
      <div
        v-for="p in cards"
        :key="p.key"
        class="nav-card"
        :class="{ active: platform === p.key, off: !p.enabled }"
        :data-p="p.key"
        @click="selectPlatform(p)"
      >
        <div class="card-header">
          <div class="icon-container">{{ p.code }}</div>
          <div>
            <h2>{{ p.code }} - {{ p.name }}</h2>
            <div class="hint">{{ p.hint }}</div>
          </div>
        </div>
        <div class="status">
          <span class="status-dot" :class="{ off: !p.enabled }"></span>
          <span :class="p.enabled ? 'status-available' : 'status-unavailable'">
            {{ p.enabled ? '运行中...' : '暂未开放' }}
          </span>
        </div>
        <div class="action">
          <button class="btn btn-primary btn-block" type="button" :disabled="!p.enabled">
            选择此平台
          </button>
        </div>
      </div>
    </div>

    <!-- 解析面板 -->
    <div class="parse-panel">
      <div class="parse-title">
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
          <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
        </svg>
        粘贴分享链接或整段分享文案
        <span class="parse-hint">查询文件免费 · 解析直链按条计费</span>
      </div>

      <div class="input-row">
        <input
          v-model="link"
          class="input"
          type="text"
          autocomplete="off"
          spellcheck="false"
          placeholder="支持夸克 / 百度 / 迅雷分享链接，可直接粘贴整段文案"
          @keydown.enter="doParse"
        />
        <button class="btn btn-primary" type="button" :disabled="loading" @click="doParse">
          <span v-if="loading"><span class="spinner"></span> 读取中...</span>
          <span v-else>查询文件</span>
        </button>
      </div>

      <div class="pwd-row">
        <input
          v-model="pwd"
          class="input"
          type="text"
          autocomplete="off"
          placeholder="提取码（链接里带了可留空）"
          @keydown.enter="doParse"
        />
        <input
          v-if="site?.need_password"
          v-model="resolvePwd"
          class="input"
          type="password"
          autocomplete="off"
          placeholder="解析密码（必填）"
          @keydown.enter="doParse"
        />
        <button class="btn btn-ghost" type="button" @click="clearAll">清空</button>
      </div>

      <TurnstileWidget
        v-if="site?.turnstile.enabled && site.turnstile.site_key"
        ref="turnstileRef"
        v-model="cfToken"
        :site-key="site.turnstile.site_key"
        @error="toast.warn('人机验证加载失败，请刷新页面重试')"
      />

      <QuotaBar :quota="quota" @clear-key="clearKey" />
    </div>

    <!-- 结果区 -->
    <ResultPanel
      v-if="showResult"
      :title="resultTitle"
      :badge="resultBadge"
      :count-text="resultCount"
      :truncated="!!result?.truncated"
      :notices="notices"
      :rows="rows"
      :loading="loading"
      :error-text="errorText"
      :resolving="resolving"
      :batch-running="batchRunning"
      :can-resolve-all="canResolveAll"
      :ready-count="readyCount"
      @resolve="resolveOne"
      @resolve-all="resolveAll"
      @push-one="openPushOne"
      @push-all="openPushAll"
    />

    <footer>
      <p>{{ site?.site.footer || 'Copyright © 闪链' }}</p>
      <p v-if="site?.site.contact">
        <a :href="`mailto:${site.site.contact}`">{{ site.site.contact }}</a>
      </p>
    </footer>
  </div>

  <!-- 模态框：输入密钥（额度不足时） -->
  <BaseModal
    v-model="showKeyModal"
    title="额度不足，输入密钥继续解析"
    icon="🔑"
  >
    <p class="text-sub">
      查询文件清单始终免费；只有解析直链会消耗额度。输入密钥后可继续解析。
    </p>
    <div class="form-row">
      <label for="in-key">密钥</label>
      <input
        id="in-key"
        v-model="keyInput"
        class="input mono"
        type="text"
        autocomplete="off"
        spellcheck="false"
        placeholder="请输入后台发放的密钥"
        @keydown.enter="confirmKey"
      />
      <div class="tip" :style="keyTipErr ? 'color: var(--accent)' : ''">{{ keyTip }}</div>
    </div>
    <template #footer>
      <div class="spacer"></div>
      <button class="btn btn-ghost" type="button" @click="showKeyModal = false">取消</button>
      <button class="btn btn-primary" type="button" @click="confirmKey">验证并继续解析</button>
    </template>
  </BaseModal>

  <!-- 模态框：推送到下载器 -->
  <PushModal v-model="showPushModal" :tasks="pushTasks" />

  <!-- 模态框：使用声明 -->
  <BaseModal
    v-model="showDisclaimer"
    title="使用声明"
    icon="⚠️"
    wide
    :closable="false"
    danger
  >
    <p>欢迎使用本项目！请阅读并同意以下使用声明，使用本工具即表示您同意遵守所有相关法律法规。</p>
    <div class="modal-section">
      <div class="section-title"><span class="section-number">1</span>服务声明</div>
      <div class="section-content">本工具完全免费，不涉及任何商业化行为，所有技术方案均基于开源项目或合法第三方开发。</div>
    </div>
    <div class="modal-section">
      <div class="section-title"><span class="section-number">2</span>法律责任</div>
      <div class="section-content">
        本工具仅供学习与个人用途使用。用户必须严格遵守其所在地国家/地区的法律法规，任何利用本工具从事违法违规行为所引发的一切后果与法律责任，均由用户自行承担。
      </div>
    </div>
    <div class="modal-section">
      <div class="section-title"><span class="section-number">3</span>隐私保护</div>
      <div class="section-content">本工具不存储、不备份任何用户数据与个人信息，所有操作均通过各平台官方接口实时处理。用户须自行承担账号与数据安全责任。</div>
    </div>
    <div class="modal-section">
      <div class="section-title"><span class="section-number">4</span>使用限制</div>
      <div class="section-content">
        <ul>
          <li>本工具提供的服务可能存在中断、延迟或错误，不保证连续性、及时性或准确性。</li>
          <li>因使用本工具而导致的任何直接或间接损失，本工具概不承担责任。</li>
          <li>请勿利用本工具从事任何侵犯他人权益的行为。</li>
        </ul>
      </div>
    </div>
    <div class="modal-section">
      <div class="section-title"><span class="section-number">5</span>最终解释权</div>
      <div class="section-content">
        本声明的最终解释权归本站所有。修订日期：{{ new Date().toISOString().slice(0, 10).replace(/-/g, '/') }}
      </div>
    </div>
    <template #footer>
      <label class="checkbox">
        <input v-model="disclaimerAgreed" type="checkbox" /> 我已阅读并同意上述使用声明
      </label>
      <div class="spacer"></div>
      <button class="btn btn-ghost" type="button" @click="showRejectNotice = true">
        不同意
      </button>
      <button class="btn btn-primary" type="button" :disabled="!disclaimerAgreed" @click="acceptDisclaimer">
        同意并继续
      </button>
    </template>
  </BaseModal>

  <!-- 模态框：通用提示（替代 alert） -->
  <BaseModal v-model="showRejectNotice" title="无法继续" icon="🚫">
    <p>您未同意使用声明，无法使用本工具的服务。</p>
    <template #footer>
      <div class="spacer"></div>
      <button class="btn btn-primary" type="button" @click="showRejectNotice = false">知道了</button>
    </template>
  </BaseModal>
</template>

<style scoped>
.parse-hint {
  margin-left: auto;
  font-size: 12.5px;
  font-weight: 400;
  color: var(--text-sub);
}
</style>
