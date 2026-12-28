<script setup lang="ts">
/**
 * Cloudflare Turnstile 组件。
 * ★ Turnstile 是**浏览器端**验证：前端渲染 widget 拿 token，服务端只核对 token。
 */
const props = defineProps<{ siteKey: string; modelValue: string }>()
const emit = defineEmits<{
  (e: 'update:modelValue', v: string): void
  (e: 'error'): void
}>()

const container = ref<HTMLElement | null>(null)
let widgetId: string | null = null

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, opt: Record<string, any>) => string
      reset: (id?: string) => void
      remove: (id?: string) => void
    }
  }
}

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

function loadScript(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (window.turnstile) return resolve()
    const existing = document.querySelector(`script[src^="${SCRIPT_SRC.split('?')[0]}"]`)
    if (existing) {
      existing.addEventListener('load', () => resolve())
      existing.addEventListener('error', () => reject(new Error('load failed')))
      return
    }
    const s = document.createElement('script')
    s.src = SCRIPT_SRC
    s.async = true
    s.defer = true
    s.onload = () => resolve()
    s.onerror = () => reject(new Error('load failed'))
    document.head.appendChild(s)
  })
}

async function render() {
  if (!container.value || !props.siteKey) return
  try {
    await loadScript()
    if (!window.turnstile || !container.value) return
    widgetId = window.turnstile.render(container.value, {
      sitekey: props.siteKey,
      theme: 'auto',
      callback: (token: string) => emit('update:modelValue', token || ''),
      'expired-callback': () => emit('update:modelValue', ''),
      'error-callback': () => {
        emit('update:modelValue', '')
        emit('error')
      }
    })
  } catch {
    emit('error')
  }
}

function reset() {
  emit('update:modelValue', '')
  try {
    if (window.turnstile && widgetId) window.turnstile.reset(widgetId)
  } catch {
    /* ignore */
  }
}

onMounted(render)
onBeforeUnmount(() => {
  try {
    if (window.turnstile && widgetId) window.turnstile.remove(widgetId)
  } catch {
    /* ignore */
  }
})

defineExpose({ reset })
</script>

<template>
  <div class="turnstile-wrap">
    <div ref="container"></div>
  </div>
</template>
