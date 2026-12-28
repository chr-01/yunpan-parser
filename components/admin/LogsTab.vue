<script setup lang="ts">
/**
 * 解析记录：多维筛选 + 分页 + 单条删除 + 清空。
 */
import { adminApi } from '~/composables/useAdminApi'
import { useToast } from '~/composables/useToast'
import { fmtTime } from '~/composables/useApi'

const emit = defineEmits<{
  (e: 'confirm', payload: { title: string; body: string; okText: string; onOk: () => void }): void
}>()

const toast = useToast()

const rows = ref<any[]>([])
const total = ref(0)
const page = ref(1)
const pages = ref(1)
const pageSize = ref(20)
const loading = ref(false)

const filter = reactive({
  platform: '',
  status: '',
  ip: '',
  keyword: '',
  date_from: '',
  date_to: ''
})

const platNames: Record<string, string> = { kk: '夸克', bd: '百度', xl: '迅雷' }
const statusMeta: Record<string, { text: string; cls: string }> = {
  ok: { text: '成功', cls: 'ok' },
  partial: { text: '部分成功', cls: 'warn' },
  fail: { text: '失败', cls: 'err' }
}

async function load(p = page.value) {
  loading.value = true
  const r = await adminApi('logs', {
    query: {
      ...filter,
      page: p,
      page_size: pageSize.value
    }
  })
  loading.value = false
  if (!r.ok) {
    toast.err(r.message || '加载失败')
    return
  }
  rows.value = r.data.rows ?? []
  total.value = r.data.total ?? 0
  page.value = r.data.page ?? 1
  pages.value = r.data.pages ?? 1
}

function search() {
  load(1)
}

function reset() {
  filter.platform = ''
  filter.status = ''
  filter.ip = ''
  filter.keyword = ''
  filter.date_from = ''
  filter.date_to = ''
  load(1)
}

async function removeRow(row: any) {
  const r = await adminApi('log_delete', { body: { id: row.id } })
  toast[r.ok ? 'ok' : 'err'](r.message || '已删除')
  await load()
}

function askClear() {
  emit('confirm', {
    title: '清空解析记录',
    body: '将删除全部解析记录（含统计趋势来源），此操作不可恢复。确定清空吗？',
    okText: '清空',
    onOk: async () => {
      const r = await adminApi('logs_clear')
      toast[r.ok ? 'ok' : 'err'](r.message || '已清空')
      await load(1)
    }
  })
}

function go(p: number) {
  if (p < 1 || p > pages.value || p === page.value) return
  load(p)
}

const pageNums = computed(() => {
  const list: number[] = []
  const start = Math.max(1, page.value - 2)
  const end = Math.min(pages.value, start + 4)
  for (let i = start; i <= end; i++) list.push(i)
  return list
})

onMounted(() => load(1))
defineExpose({ load: () => load(1) })
</script>

<template>
  <div>
    <div class="card">
      <h3>解析记录</h3>

      <div class="filter-bar">
        <select v-model="filter.platform" @change="search">
          <option value="">全部平台</option>
          <option value="kk">夸克 KK</option>
          <option value="bd">百度 BD</option>
          <option value="xl">迅雷 XL</option>
        </select>
        <select v-model="filter.status" @change="search">
          <option value="">全部状态</option>
          <option value="ok">成功</option>
          <option value="partial">部分成功</option>
          <option value="fail">失败</option>
        </select>
        <input v-model="filter.ip" class="input" placeholder="IP（支持片段）" @keyup.enter="search" />
        <input v-model="filter.keyword" class="input" placeholder="文件名 / 分享 ID / 链接" @keyup.enter="search" />
        <input v-model="filter.date_from" class="input" type="date" @change="search" />
        <input v-model="filter.date_to" class="input" type="date" @change="search" />
        <button class="btn btn-primary btn-sm" type="button" @click="search">查询</button>
        <button class="btn btn-ghost btn-sm" type="button" @click="reset">重置</button>
        <span class="spacer"></span>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="loading" @click="load()">
          刷新
        </button>
        <button class="btn btn-danger btn-sm" type="button" @click="askClear">清空记录</button>
      </div>

      <div v-if="loading" class="loading-box">
        <span class="spinner"></span><span>加载中…</span>
      </div>

      <div v-else class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>ID</th>
              <th>时间</th>
              <th>平台</th>
              <th>标题</th>
              <th>文件 / 消耗</th>
              <th>状态</th>
              <th>主体</th>
              <th>IP</th>
              <th>耗时</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!rows.length">
              <td colspan="10" class="empty">暂无符合条件的记录</td>
            </tr>
            <tr v-for="r in rows" :key="r.id">
              <td>{{ r.id }}</td>
              <td class="nowrap">{{ fmtTime(r.created_at) }}</td>
              <td>{{ platNames[r.platform] || r.platform || '-' }}</td>
              <td class="cell-name" :title="r.title || r.link">
                <div>{{ r.title || '（无标题）' }}</div>
                <div class="text-sub mono ellipsis">{{ r.share_id || r.link }}</div>
              </td>
              <td>
                <span class="mono">{{ r.file_count }} 个</span>
                <span class="pill" :class="r.cost > 0 ? 'primary' : 'gray'">-{{ r.cost }}</span>
              </td>
              <td>
                <span class="pill" :class="(statusMeta[r.status] || statusMeta.ok).cls">
                  {{ (statusMeta[r.status] || statusMeta.ok).text }}
                </span>
              </td>
              <td class="mono">{{ r.subject === 'guest' ? '游客' : r.subject }}</td>
              <td class="mono">{{ r.ip }}</td>
              <td class="mono">{{ r.cost_ms ? `${r.cost_ms} ms` : '-' }}</td>
              <td>
                <div class="actions">
                  <button class="btn btn-ghost btn-sm" type="button" @click="removeRow(r)">删除</button>
                </div>
                <div v-if="r.message" class="text-sub ellipsis log-msg" :title="r.message">
                  {{ r.message }}
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="pager">
        <button class="btn btn-ghost btn-sm" type="button" :disabled="page <= 1" @click="go(1)">
          «
        </button>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="page <= 1" @click="go(page - 1)">
          上一页
        </button>
        <button
          v-for="n in pageNums"
          :key="n"
          class="btn btn-sm"
          :class="n === page ? 'btn-primary' : 'btn-ghost'"
          type="button"
          @click="go(n)"
        >
          {{ n }}
        </button>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="page >= pages" @click="go(page + 1)">
          下一页
        </button>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="page >= pages" @click="go(pages)">
          »
        </button>
        <span>共 {{ total }} 条 · 第 {{ page }}/{{ pages }} 页</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.nowrap {
  white-space: nowrap;
}
.ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 240px;
}
.log-msg {
  max-width: 200px;
  font-size: 12px;
  margin-top: 4px;
}
</style>
