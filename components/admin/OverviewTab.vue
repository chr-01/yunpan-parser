<script setup lang="ts">
/**
 * 概览：统计卡 + 近 7 天趋势 + 平台凭证状态。
 */
import { adminApi } from '~/composables/useAdminApi'

const emit = defineEmits<{
  (e: 'loaded', payload: { user: string; defaultPassword: boolean; db: any }): void
}>()

const stats = ref<any>(null)
const accounts = ref<Record<string, number>>({})

async function load() {
  const r = await adminApi('overview')
  if (!r.ok) return
  stats.value = r.data.stats
  accounts.value = r.data.accounts ?? {}
  emit('loaded', {
    user: r.data.user ?? '',
    defaultPassword: !!r.data.default_password,
    db: r.data.db ?? {}
  })
}

onMounted(load)
defineExpose({ load })

const cards = computed(() => {
  const s = stats.value ?? {}
  return [
    { label: '今日解析', value: s.today ?? 0, sub: `成功 ${s.ok_today ?? 0} 次`, cls: 'primary' },
    { label: '今日列出文件', value: s.files_today ?? 0, sub: '查询免费，不计费', cls: '' },
    { label: '今日消耗额度', value: s.quota_today ?? 0, sub: '按直链条数计', cls: 'warn' },
    { label: '累计解析', value: s.total ?? 0, sub: `保留最近 ${s.kept ?? 0} 条`, cls: '' }
  ]
})

const trend = computed<Array<{ day: string; count: number }>>(() => stats.value?.trend ?? [])
const trendMax = computed(() => Math.max(1, ...trend.value.map((t) => t.count)))

const platNames: Record<string, string> = { kk: '夸克 KK', bd: '百度 BD', xl: '迅雷 XL' }
</script>

<template>
  <div>
    <div class="stat-grid">
      <div v-for="c in cards" :key="c.label" class="stat">
        <div class="label">{{ c.label }}</div>
        <div class="value" :class="c.cls">{{ c.value }}</div>
        <div class="sub">{{ c.sub }}</div>
      </div>
    </div>

    <div class="card">
      <h3>近 7 天解析趋势</h3>
      <div class="trend">
        <div v-for="t in trend" :key="t.day" class="trend-col">
          <div
            class="trend-bar"
            :style="{ height: Math.max(3, Math.round((t.count / trendMax) * 100)) + '%' }"
          >
            <span class="tip-num">{{ t.count }}</span>
          </div>
          <div class="trend-label">{{ t.day.slice(5) }}</div>
        </div>
      </div>
    </div>

    <div class="card">
      <h3>平台凭证状态</h3>
      <div class="acct-status">
        <div v-for="k in ['kk', 'bd', 'xl']" :key="k" class="acct-item">
          <span class="dot" :class="(accounts[k] || 0) > 0 ? 'ok' : 'none'"></span>
          <span class="name">{{ platNames[k] }}</span>
          <span class="cnt">
            {{ (accounts[k] || 0) > 0 ? `${accounts[k]} 个可用凭证` : '未配置（游客模式）' }}
          </span>
        </div>
      </div>
    </div>
  </div>
</template>
