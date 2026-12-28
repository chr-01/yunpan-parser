<script setup lang="ts">
/**
 * 后台登录页。
 * 后台使用管理员密码确认后登录；登录成功跳后台主页。
 *
 * ★ 后台路径由构建期 ADMIN_PATH 决定（默认 admin）。本页自身路由已被 nuxt.config
 *   的 pages:extend 改名，所有跳转都必须走 adminBase，不能硬编码 '/admin'。
 * ★ 前台首页不含任何指向后台的链接。
 */
import { adminApi } from '~/composables/useAdminApi'
import { useTheme } from '~/composables/useTheme'

const { init } = useTheme()
const router = useRouter()
const { public: pub } = useRuntimeConfig()
const adminBase = computed(() => '/' + (pub.adminPath || 'admin'))

const username = ref('admin')
const password = ref('')
const msg = ref('')
const loading = ref(false)

useHead({ title: '后台登录' })

onMounted(init)

async function submit() {
  msg.value = ''
  loading.value = true
  const r = await adminApi('login', {
    body: { username: username.value, password: password.value }
  })
  loading.value = false
  if (r.ok) {
    await router.push(adminBase.value)
    return
  }
  msg.value = r.message || '登录失败'
}
</script>

<template>
  <div class="login-wrap">
    <div class="login-card">
      <h1>后台管理</h1>
      <p class="text-sub">请输入管理员账号密码</p>
      <form autocomplete="off" @submit.prevent="submit">
        <div class="form-row">
          <label for="lg-user">账号</label>
          <input
            id="lg-user"
            v-model="username"
            class="input"
            type="text"
            autocomplete="username"
            required
          />
        </div>
        <div class="form-row">
          <label for="lg-pass">密码</label>
          <input
            id="lg-pass"
            v-model="password"
            class="input"
            type="password"
            autocomplete="current-password"
            required
          />
        </div>
        <button class="btn btn-primary btn-block" type="submit" :disabled="loading">
          {{ loading ? '登录中...' : '登录' }}
        </button>
        <div class="login-msg">{{ msg }}</div>
      </form>
      <div class="login-foot"><NuxtLink to="/">← 返回首页</NuxtLink></div>
    </div>
  </div>
</template>

<style src="~/assets/css/admin.css"></style>
