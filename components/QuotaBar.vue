<script setup lang="ts">
/**
 * 额度条：外显今日剩余额度（像 BD 站点那样明写出来）。
 * ★ 查询文件免费，只有「解析直链」按条消耗额度。
 * 密钥模式下额外显示「切换回游客」按钮。
 */
const props = defineProps<{
  quota: {
    subject: string
    limit: number
    used: number
    remaining: number
    guest: boolean
  } | null
}>()

const emit = defineEmits<{ (e: 'clearKey'): void }>()

const unlimited = computed(() => !!props.quota && props.quota.limit < 0)
const remain = computed(() => {
  if (!props.quota) return 0
  return unlimited.value ? -1 : Math.max(0, props.quota.limit - props.quota.used)
})
const pct = computed(() => {
  if (!props.quota) return 0
  if (unlimited.value) return 100
  if (props.quota.limit <= 0) return 0
  return Math.max(0, Math.min(100, (remain.value / props.quota.limit) * 100))
})
const isZero = computed(() => !unlimited.value && remain.value === 0)
</script>

<template>
  <div class="quota-bar">
    <span class="q-text">今日剩余额度</span>
    <span class="q-num" :class="{ zero: isZero }">{{ unlimited ? '∞' : remain }}</span>
    <span class="q-text">/ {{ quota?.limit ?? 0 }} 条直链</span>
    <div class="quota-track">
      <div
        class="quota-fill"
        :class="{ zero: isZero, low: !isZero && pct <= 30 }"
        :style="{ width: pct + '%' }"
      ></div>
    </div>
    <span class="q-key">
      <template v-if="quota && !quota.guest">
        当前使用密钥 · 剩余 {{ unlimited ? '∞' : remain }} 条
        <button class="btn btn-ghost btn-sm" type="button" @click="emit('clearKey')">
          切换回游客
        </button>
      </template>
      <template v-else>查询文件免费 · 仅解析直链按条计费</template>
    </span>
  </div>
</template>
