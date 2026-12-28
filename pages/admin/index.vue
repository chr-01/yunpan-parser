<script setup lang="ts">
/**
 * 后台主页面：登录守卫 + 侧栏导航 + 7 个 Tab 面板 + 全局确认模态框。
 *
 * 约定：
 *  - 各 Tab 组件通过 defineExpose({ load }) 暴露刷新方法，切换 Tab 时调用；
 *  - 各 Tab 的破坏性操作统一 emit('confirm', {title, body, okText, onOk})，
 *    由本页的 BaseModal 承接（禁用浏览器原生弹窗）。
 */
import { adminApi } from '~/composables/useAdminApi'
import { useToast } from '~/composables/useToast'
import { useTheme } from '~/composables/useTheme'

import OverviewTab from '~/components/admin/OverviewTab.vue'
import ConfigTab from '~/components/admin/ConfigTab.vue'
import AccountsTab from '~/components/admin/AccountsTab.vue'
import KeysTab from '~/components/admin/KeysTab.vue'
import LogsTab from '~/components/admin/LogsTab.vue'
import AccessTab from '~/components/admin/AccessTab.vue'
import SecurityTab from '~/components/admin/SecurityTab.vue'

const router = useRouter()
const toast = useToast()
const { theme, init: initTheme, toggle: toggleTheme } = useTheme()
const { public: pub } = useRuntimeConfig()
// ★ 后台路径由构建期 ADMIN_PATH 决定（默认 admin），跳转一律走它，不能硬编码 '/admin'
const adminBase = computed(() => '/' + (pub.adminPath || 'admin'))

const ready = ref(false)
const user = ref('')
const defaultPassword = ref(false)
const db = ref<{ persistent?: boolean; driver?: string }>({})
const menuOpen = ref(false)

interface TabDef {
  key: string
  label: string
  comp: any
}
const TABS: TabDef[] = [
  { key: 'overview', label: '概览', comp: OverviewTab },
  { key: 'config', label: '站点配置', comp: ConfigTab },
  { key: 'accounts', label: '平台凭证', comp: AccountsTab },
  { key: 'keys', label: '密钥管理', comp: KeysTab },
  { key: 'logs', label: '解析记录', comp: LogsTab },
  { key: 'access', label: '访问控制', comp: AccessTab },
  { key: 'security', label: '安全设置', comp: SecurityTab }
]

const active = ref('overview')
const current = computed(() => TABS.find((t) => t.key === active.value) ?? TABS[0]!)
const pane = ref<any>(null)

useHead({ title: '后台管理' })

// ------------------------------------------------------------------ 登录守卫

async function guard() {
  const r = await adminApi('session')
  if (!r.ok) {
    if (r.status === 401 || r.data?.need_login) {
      await router.replace(adminBase.value + '/login')
      return
    }
    toast.err(r.message || '后台初始化失败')
  } else {
    user.value = r.data.user ?? ''
    defaultPassword.value = !!r.data.default_password
    db.value = r.data.db ?? {}
  }
  ready.value = true
}

onMounted(async () => {
  initTheme()
  await guard()
})

// ------------------------------------------------------------------ Tab 切换

async function switchTab(key: string) {
  if (key === active.value) {
    menuOpen.value = false
    return
  }
  active.value = key
  menuOpen.value = false
  await nextTick()
  pane.value?.load?.()
}

function refresh() {
  pane.value?.load?.()
}

// ------------------------------------------------------------------ 确认框

interface ConfirmPayload {
  title: string
  body: string
  okText: string
  onOk: () => void | Promise<void>
}
const showConfirm = ref(false)
const confirmPayload = ref<ConfirmPayload | null>(null)
const confirming = ref(false)

function onConfirm(payload: ConfirmPayload) {
  confirmPayload.value = payload
  showConfirm.value = true
}

async function doConfirm() {
  const p = confirmPayload.value
  if (!p) return
  confirming.value = true
  try {
    await p.onOk()
  } catch (e: any) {
    toast.err(e?.message || '操作失败')
  } finally {
    confirming.value = false
    showConfirm.value = false
  }
}

// ------------------------------------------------------------------ 其他

function onLoaded(payload: { user: string; defaultPassword: boolean; db: any }) {
  user.value = payload.user
  defaultPassword.value = payload.defaultPassword
  db.value = payload.db ?? {}
}

function onPasswordChanged() {
  defaultPassword.value = false
}

async function logout() {
  await adminApi('logout', { body: {} })
  await router.replace(adminBase.value + '/login')
}

function goSecurity() {
  switchTab('security')
}
</script>

<template>
  <div class="admin-layout">
    <!-- 移动端遮罩 -->
    <div v-if="menuOpen" class="menu-mask" @click="menuOpen = false"></div>

    <aside class="sidebar" :class="{ open: menuOpen }">
      <div class="sidebar-head">
        <span class="logo">YP</span>
        <span>网盘解析后台</span>
      </div>
      <nav class="menu">
        <button
          v-for="t in TABS"
          :key="t.key"
          class="menu-item"
          :class="{ active: active === t.key }"
          type="button"
          @click="switchTab(t.key)"
        >
          {{ t.label }}
        </button>
      </nav>
      <div class="sidebar-foot">
        <button class="menu-item" type="button" @click="logout">退出登录</button>
      </div>
    </aside>

    <div class="main">
      <header class="topbar">
        <button id="btn-menu" class="btn btn-ghost btn-sm" type="button" @click="menuOpen = !menuOpen">
          菜单
        </button>
        <h2>{{ current.label }}</h2>
        <span class="spacer"></span>
        <span class="text-sub">管理员：{{ user || 'admin' }}</span>
        <button class="btn btn-ghost btn-sm" type="button" @click="toggleTheme">
          {{ theme === 'dark' ? '浅色' : '深色' }}
        </button>
        <button class="btn btn-ghost btn-sm" type="button" @click="refresh">刷新</button>
        <NuxtLink class="btn btn-ghost btn-sm" to="/">前台</NuxtLink>
      </header>

      <div v-if="defaultPassword" class="warn-banner">
        <span>
          当前仍在使用默认密码 <code class="mono">admin123</code>，请立即修改以避免后台被他人登录。
        </span>
        <button class="btn btn-danger btn-sm" type="button" @click="goSecurity">去修改</button>
      </div>

      <div v-if="db.persistent === false" class="warn-banner">
        <span>
          当前为内存存储（仅适合本地开发）。部署到 Vercel 时构建会检查数据库变量，
          缺少 <code class="mono">KV_REST_API_URL</code> /
          <code class="mono">KV_REST_API_TOKEN</code> 会直接构建失败。
        </span>
      </div>

      <main class="content">
        <div v-if="!ready" class="loading-box">
          <span class="spinner"></span><span>正在校验登录状态…</span>
        </div>
        <KeepAlive v-else>
          <component
            :is="current.comp"
            ref="pane"
            @confirm="onConfirm"
            @loaded="onLoaded"
            @password-changed="onPasswordChanged"
          />
        </KeepAlive>
      </main>
    </div>

    <BaseModal
      v-model="showConfirm"
      :title="confirmPayload?.title || '请确认'"
      icon="!"
      danger
    >
      <p>{{ confirmPayload?.body }}</p>
      <template #footer="{ close }">
        <span class="spacer"></span>
        <button class="btn btn-ghost" type="button" @click="close">取消</button>
        <button class="btn btn-danger" type="button" :disabled="confirming" @click="doConfirm">
          {{ confirming ? '处理中...' : confirmPayload?.okText || '确定' }}
        </button>
      </template>
    </BaseModal>
  </div>
</template>

<style src="~/assets/css/admin.css"></style>

<style scoped>
.menu-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, .35);
  z-index: 90;
}
.sidebar-head .logo {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: 9px;
  background: var(--primary);
  color: #fff;
  font-size: 13px;
  font-weight: 700;
  letter-spacing: .5px;
}
.topbar a.btn {
  text-decoration: none;
}
</style>
