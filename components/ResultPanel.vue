<script setup lang="ts">
/**
 * 结果面板：文件清单（免费查询）+ 逐个/批量解析直链（计费）。
 *
 * ★ 交互模型：
 *   - 解析后先免费列出全部文件（不消耗额度）；
 *   - 每行「解析直链」按钮单独取该文件的直链（消耗 1 个额度）；
 *   - 顶部「解析全部直链」批量处理，按剩余额度逐个进行，额度不足时自动停止；
 *   - 全程不用浏览器原生弹窗。
 */
import { copyText } from '~/composables/useApi'
import { useToast } from '~/composables/useToast'

export interface ResultRowItem {
  index: number
  name: string
  size_h: string
  note: string
  url: string
  error: string
  size?: number
  headers?: Record<string, string>
}

defineProps<{
  title: string
  badge: string
  countText: string
  truncated: boolean
  notices: Array<{ type: 'warn' | 'ok' | 'err'; text: string }>
  rows: ResultRowItem[]
  loading: boolean
  errorText: string
  /** 正在取直链的文件序号集合 */
  resolving: number[]
  /** 批量取链是否进行中 */
  batchRunning: boolean
  /** 是否还有可解析的文件（用于「解析全部」按钮） */
  canResolveAll: boolean
  /** 已取到直链的文件数（用于「推送到下载器」按钮） */
  readyCount: number
}>()

const emit = defineEmits<{
  (e: 'resolve', index: number): void
  (e: 'resolve-all'): void
  (e: 'push-one', index: number): void
  (e: 'push-all'): void
}>()

const toast = useToast()
const copiedIndex = ref<number | null>(null)

async function onCopy(index: number, url: string) {
  const ok = await copyText(url)
  if (ok) {
    copiedIndex.value = index
    setTimeout(() => {
      if (copiedIndex.value === index) copiedIndex.value = null
    }, 1400)
    toast.ok('直链已复制到剪贴板')
  } else {
    toast.err('浏览器拒绝了剪贴板访问，请手动选中链接复制')
  }
}
</script>

<template>
  <div class="result-panel show">
    <div class="result-head">
      <h3>{{ title }}</h3>
      <span v-if="badge" class="badge">{{ badge }}</span>
      <span v-if="countText" class="badge gray">{{ countText }}</span>
      <span v-if="truncated" class="badge warn">文件过多，已截断显示</span>
      <span class="spacer"></span>
      <button
        v-if="readyCount > 0"
        class="btn btn-ghost btn-sm"
        type="button"
        @click="emit('push-all')"
      >
        推送到下载器
      </button>
      <button
        v-if="canResolveAll"
        class="btn btn-primary btn-sm"
        type="button"
        :disabled="batchRunning"
        @click="emit('resolve-all')"
      >
        {{ batchRunning ? '解析中…' : '解析全部直链' }}
      </button>
    </div>

    <div v-if="notices.length">
      <div v-for="(n, i) in notices" :key="i" class="notice" :class="n.type">
        <span>{{ n.type === 'ok' ? '✓' : n.type === 'err' ? '✕' : '⚠' }}</span>
        <span>{{ n.text }}</span>
      </div>
    </div>

    <div v-if="errorText" class="notice err">
      <span>✕</span><span>{{ errorText }}</span>
    </div>

    <div v-if="loading" class="file-list">
      <div class="loading-box">
        <span class="spinner"></span>
        <span>正在读取文件清单，请稍候…</span>
      </div>
    </div>

    <div v-else-if="rows.length" class="file-list">
      <div v-for="row in rows" :key="row.index" class="file-item">
        <div class="file-icon">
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
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
          </svg>
        </div>
        <div class="file-main">
          <div class="file-name" :title="row.name">{{ row.name }}</div>
          <div class="file-meta">
            {{ row.size_h }}<template v-if="row.note"> · {{ row.note }}</template>
          </div>
          <div v-if="row.error" class="file-err">✕ {{ row.error }}</div>
        </div>
        <div class="file-actions">
          <template v-if="row.url">
            <button
              class="btn btn-primary btn-sm"
              type="button"
              @click="onCopy(row.index, row.url)"
            >
              {{ copiedIndex === row.index ? '已复制' : '复制直链' }}
            </button>
            <button
              class="btn btn-ghost btn-sm"
              type="button"
              title="推送到 Motrix / Aria2 等下载器"
              @click="emit('push-one', row.index)"
            >
              推送
            </button>
            <a
              class="btn btn-ghost btn-sm"
              :href="row.url"
              target="_blank"
              rel="noopener noreferrer"
            >
              下载
            </a>
          </template>
          <button
            v-else
            class="btn btn-ghost btn-sm"
            type="button"
            :disabled="resolving.includes(row.index)"
            @click="emit('resolve', row.index)"
          >
            <span v-if="resolving.includes(row.index)"><span class="spinner"></span> 解析中</span>
            <span v-else>解析直链</span>
          </button>
        </div>
      </div>
    </div>

    <div v-else-if="!errorText" class="file-list">
      <div class="loading-box"><span>没有可展示的文件</span></div>
    </div>
  </div>
</template>

<style scoped>
.result-head .spacer {
  flex: 1;
}
</style>
