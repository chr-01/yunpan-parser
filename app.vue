<script setup lang="ts">
/**
 * 应用骨架：主题预置（避免首屏闪烁）+ NuxtPage + 全局 Toast。
 */
import { useTheme } from '~/composables/useTheme'

const { init } = useTheme()

useHead({
  htmlAttrs: { lang: 'zh-CN' },
  meta: [
    { charset: 'utf-8' },
    { name: 'viewport', content: 'width=device-width, initial-scale=1' },
    { name: 'color-scheme', content: 'light dark' },
    { name: 'referrer', content: 'no-referrer' }
  ]
})

onMounted(init)
</script>

<template>
  <NuxtPage />
  <ToastStack />
</template>
