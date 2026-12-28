<script setup lang="ts">
/**
 * 全局错误页（404 / 500）。
 *
 * ★ 纯 SPA（ssr:false）下，未匹配路由会 fallback 到首页 HTML 并返回 200，
 *   前端必须自己渲染 404 —— 否则扫路径的人看到的是空白页而不是「这里没有东西」。
 * ★ 页面内容刻意不透露任何后台信息：不说后台存在、不说后台路径。
 */
import { useTheme } from '~/composables/useTheme'

const props = defineProps<{ error: { statusCode?: number; message?: string } }>()

const { init } = useTheme()
onMounted(init)

const code = computed(() => props.error?.statusCode ?? 404)
const title = computed(() => (code.value === 404 ? '页面不存在' : '出错了'))
const desc = computed(() =>
  code.value === 404 ? '你访问的地址没有对应页面，请检查链接是否正确。' : '服务暂时不可用，请稍后再试。'
)

useHead({ title: `${code.value} · ${title.value}` })

function goHome() {
  clearError({ redirect: '/' })
}
</script>

<template>
  <div class="err-wrap">
    <div class="err-card">
      <div class="err-code">{{ code }}</div>
      <h1>{{ title }}</h1>
      <p class="text-sub">{{ desc }}</p>
      <button class="btn btn-primary" type="button" @click="goHome">返回首页</button>
    </div>
  </div>
</template>

<style scoped>
.err-wrap {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.err-card {
  width: 100%;
  max-width: 420px;
  text-align: center;
  padding: 40px 32px;
  border-radius: var(--radius);
  background: var(--card-bg);
  border: 1px solid var(--border);
  box-shadow: var(--shadow);
}
.err-code {
  font-size: 72px;
  font-weight: 800;
  line-height: 1;
  color: var(--primary);
  opacity: .9;
  margin-bottom: 12px;
  font-variant-numeric: tabular-nums;
}
.err-card h1 {
  font-size: 20px;
  margin: 0 0 8px;
}
.err-card .text-sub {
  margin: 0 0 24px;
  font-size: 14px;
  line-height: 1.7;
}
</style>
