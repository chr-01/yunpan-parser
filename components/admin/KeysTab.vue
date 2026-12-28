<script setup lang="ts">
/**
 * 密钥（额度卡）管理：创建 / 调整额度 / 重置已用 / 启停 / 删除。
 * 删除走上层确认框。
 */
import { adminApi } from '~/composables/useAdminApi'
import { useToast } from '~/composables/useToast'
import { copyText, fmtTime } from '~/composables/useApi'

const emit = defineEmits<{
  (e: 'confirm', payload: { title: string; body: string; okText: string; onOk: () => void }): void
}>()

const toast = useToast()

const rows = ref<any[]>([])
const mode = ref('fixed')
const loading = ref(false)

const note = ref('')
const quota = ref<number>(100)
const days = ref<number>(0)
const customKey = ref('')
const creating = ref(false)
const newKey = ref('')

async function load() {
  loading.value = true
  const r = await adminApi('keys_list')
  loading.value = false
  if (!r.ok) {
    toast.err(r.message || '加载失败')
    return
  }
  rows.value = r.data.keys ?? []
  mode.value = r.data.mode ?? 'fixed'
}

async function create() {
  creating.value = true
  const r = await adminApi('key_create', {
    body: {
      note: note.value,
      quota: Number(quota.value) || 0,
      days: Number(days.value) || 0,
      key_value: customKey.value.trim()
    }
  })
  creating.value = false
  if (!r.ok) {
    toast.err(r.message || '创建失败')
    return
  }
  newKey.value = r.data.key ?? ''
  toast.ok('密钥已创建')
  note.value = ''
  customKey.value = ''
  await load()
}

async function copyKey(text: string) {
  const ok = await copyText(text)
  toast[ok ? 'ok' : 'err'](ok ? '密钥已复制' : '复制失败，请手动选中复制')
}

async function patch(row: any, body: Record<string, any>, tip: string) {
  const r = await adminApi('key_update', { body: { id: row.id, ...body } })
  toast[r.ok ? 'ok' : 'err'](r.ok ? tip : r.message || '操作失败')
  await load()
}

/** 直接改额度：点「改额度」后行内输入 */
const editingId = ref(0)
const editingQuota = ref(0)
function startEdit(row: any) {
  editingId.value = row.id
  editingQuota.value = row.quota_total
}
async function commitEdit(row: any) {
  editingId.value = 0
  await patch(row, { quota: Number(editingQuota.value) || 0 }, '额度已更新')
}

function askReset(row: any) {
  emit('confirm', {
    title: '重置已用额度',
    body: `将「${row.note || row.key_mask}」的已用额度清零，当前剩余 ${row.remaining}，重置后恢复为 ${row.quota_total}。`,
    okText: '重置',
    onOk: () => patch(row, { reset_used: true }, '已用额度已清零')
  })
}

function askDelete(row: any) {
  emit('confirm', {
    title: '删除密钥',
    body: `删除后使用该密钥的用户将无法继续解析，且无法恢复。确定删除「${row.note || row.key_mask}」吗？`,
    okText: '删除',
    onOk: async () => {
      const r = await adminApi('key_delete', { body: { id: row.id } })
      toast[r.ok ? 'ok' : 'err'](r.message || '已删除')
      await load()
    }
  })
}

function stateOf(row: any): { text: string; cls: string } {
  if (!row.enabled) return { text: '已禁用', cls: 'gray' }
  if (row.expired) return { text: '已过期', cls: 'err' }
  if (row.remaining <= 0) return { text: '额度耗尽', cls: 'warn' }
  return { text: '可用', cls: 'ok' }
}

onMounted(load)
defineExpose({ load })
</script>

<template>
  <div>
    <div class="card">
      <h3>创建密钥</h3>
      <div class="form-grid">
        <div class="form-row">
          <label>备注</label>
          <input v-model="note" class="input" placeholder="如：朋友 A / 测试用" />
        </div>
        <div class="form-row">
          <label>额度（{{ mode === 'daily' ? '每日重置' : '固定，用完即止' }}）</label>
          <input v-model.number="quota" class="input" type="number" min="0" />
        </div>
        <div class="form-row">
          <label>有效天数（0 = 永久）</label>
          <input v-model.number="days" class="input" type="number" min="0" />
        </div>
        <div class="form-row">
          <label>自定义密钥（留空自动生成）</label>
          <input v-model="customKey" class="input mono" placeholder="8-64 位，字母数字 _ -" />
        </div>
        <div class="form-row full">
          <button class="btn btn-primary" type="button" :disabled="creating" @click="create">
            {{ creating ? '创建中...' : '创建密钥' }}
          </button>
        </div>
      </div>

      <div v-if="newKey" class="newkey-box">
        <div class="newkey-label">新密钥已生成，请立即复制保存（列表中仅显示脱敏形式）：</div>
        <div class="newkey-row">
          <code class="mono">{{ newKey }}</code>
          <button class="btn btn-ghost btn-sm" type="button" @click="copyKey(newKey)">复制</button>
          <button class="btn btn-ghost btn-sm" type="button" @click="newKey = ''">收起</button>
        </div>
      </div>
    </div>

    <div class="card">
      <h3>已有密钥</h3>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>ID</th>
              <th>密钥</th>
              <th>备注</th>
              <th>已用 / 总额</th>
              <th>状态</th>
              <th>过期</th>
              <th>最近使用</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!rows.length">
              <td colspan="8" class="empty">
                还没有任何密钥。游客额度用尽后，用户需要输入密钥才能继续解析。
              </td>
            </tr>
            <tr v-for="r in rows" :key="r.id">
              <td>{{ r.id }}</td>
              <td class="mono">
                <span :title="r.key_value">{{ r.key_mask }}</span>
                <button class="btn btn-ghost btn-sm ml-6" type="button" @click="copyKey(r.key_value)">
                  复制
                </button>
              </td>
              <td class="cell-name" :title="r.note">{{ r.note || '-' }}</td>
              <td>
                <template v-if="editingId === r.id">
                  <span class="inline-edit">
                    <input
                      v-model.number="editingQuota"
                      class="input input-sm"
                      type="number"
                      min="0"
                    />
                    <button class="btn btn-primary btn-sm" type="button" @click="commitEdit(r)">
                      确定
                    </button>
                    <button class="btn btn-ghost btn-sm" type="button" @click="editingId = 0">
                      取消
                    </button>
                  </span>
                </template>
                <template v-else>
                  <span class="mono">{{ r.quota_used }} / {{ r.quota_total }}</span>
                  <span class="pill" :class="r.remaining > 0 ? 'primary' : 'warn'">
                    余 {{ r.remaining }}
                  </span>
                </template>
              </td>
              <td>
                <span class="pill" :class="stateOf(r).cls">{{ stateOf(r).text }}</span>
              </td>
              <td>{{ r.expire_at ? fmtTime(r.expire_at) : '永久' }}</td>
              <td>
                <div class="cell-name" :title="r.last_ip">
                  {{ r.last_used_at ? fmtTime(r.last_used_at) : '-' }}
                </div>
                <div v-if="r.last_ip" class="text-sub mono">{{ r.last_ip }}</div>
              </td>
              <td>
                <div class="actions">
                  <button class="btn btn-ghost btn-sm" type="button" @click="startEdit(r)">
                    改额度
                  </button>
                  <button class="btn btn-ghost btn-sm" type="button" @click="askReset(r)">
                    重置已用
                  </button>
                  <button class="btn btn-ghost btn-sm" type="button" @click="patch(r, { enabled: !r.enabled }, r.enabled ? '已禁用' : '已启用')">
                    {{ r.enabled ? '禁用' : '启用' }}
                  </button>
                  <button class="btn btn-ghost btn-sm" type="button" @click="askDelete(r)">
                    删除
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped>
.newkey-box {
  margin-top: 16px;
  padding: 14px 16px;
  border-radius: var(--radius-sm);
  background: var(--primary-soft);
  border: 1px solid var(--line);
}
.newkey-label {
  font-size: 13px;
  color: var(--text-sub);
  margin-bottom: 8px;
}
.newkey-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.newkey-row code {
  font-size: 15px;
  font-weight: 600;
  color: var(--primary);
  word-break: break-all;
  flex: 1;
  min-width: 180px;
}
.inline-edit {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.input-sm {
  width: 96px;
  padding: 5px 8px;
  font-size: 13px;
}
.ml-6 {
  margin-left: 6px;
}
</style>
