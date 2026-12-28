<script setup lang="ts">
/**
 * 安全设置：修改管理员密码 / 数据清理 / 存储状态。
 */
import { adminApi } from '~/composables/useAdminApi'
import { useToast } from '~/composables/useToast'

const emit = defineEmits<{
  (e: 'confirm', payload: { title: string; body: string; okText: string; onOk: () => void }): void
  (e: 'password-changed'): void
}>()

const toast = useToast()

const db = ref<{ persistent?: boolean; driver?: string }>({})
const oldPw = ref('')
const newPw = ref('')
const newPw2 = ref('')
const pwMsg = ref('')
const pwSaving = ref(false)

const pruneDays = ref(30)
const pruning = ref(false)
const pruneResult = ref<{ scanned: number; removed: number } | null>(null)

async function load() {
  const r = await adminApi('overview')
  if (!r.ok) return
  db.value = r.data.db ?? {}
}

async function savePassword() {
  pwMsg.value = ''
  if (!oldPw.value) {
    pwMsg.value = '请输入当前密码'
    return
  }
  if (newPw.value.length < 8) {
    pwMsg.value = '新密码至少 8 位'
    return
  }
  if (newPw.value !== newPw2.value) {
    pwMsg.value = '两次输入的新密码不一致'
    return
  }
  pwSaving.value = true
  const r = await adminApi('change_password', {
    body: { old: oldPw.value, new: newPw.value }
  })
  pwSaving.value = false
  if (!r.ok) {
    pwMsg.value = r.message || '修改失败'
    return
  }
  oldPw.value = ''
  newPw.value = ''
  newPw2.value = ''
  toast.ok(r.message || '密码已修改，其他设备的登录会话已失效')
  emit('password-changed')
}

function askPrune() {
  const days = Math.max(1, Number(pruneDays.value) || 30)
  emit('confirm', {
    title: '清理历史记录',
    body: `将删除 ${days} 天前的全部解析记录，此操作不可恢复。确定继续吗？`,
    okText: '清理',
    onOk: async () => {
      pruning.value = true
      const r = await adminApi('cleanup', { body: { days } })
      pruning.value = false
      if (!r.ok) {
        toast.err(r.message || '清理失败')
        return
      }
      pruneResult.value = r.data.detail ?? null
      toast.ok(
        pruneResult.value
          ? `清理完成：扫描 ${pruneResult.value.scanned} 条，删除 ${pruneResult.value.removed} 条`
          : '清理完成'
      )
    }
  })
}

onMounted(load)
defineExpose({ load })
</script>

<template>
  <div>
    <div class="card">
      <h3>修改管理员密码</h3>
      <div class="form-grid">
        <div class="form-row">
          <label>当前密码</label>
          <input v-model="oldPw" class="input" type="password" autocomplete="current-password" />
        </div>
        <div class="form-row">
          <label>新密码（至少 8 位）</label>
          <input v-model="newPw" class="input" type="password" autocomplete="new-password" />
        </div>
        <div class="form-row">
          <label>确认新密码</label>
          <input v-model="newPw2" class="input" type="password" autocomplete="new-password" />
        </div>
      </div>
      <div class="tip mt-8">
        修改后当前会话保留，其他所有已登录设备会被强制下线。
      </div>
      <div class="mt-16">
        <button class="btn btn-primary" type="button" :disabled="pwSaving" @click="savePassword">
          {{ pwSaving ? '提交中...' : '保存新密码' }}
        </button>
      </div>
      <div v-if="pwMsg" class="form-msg">{{ pwMsg }}</div>
    </div>

    <div class="card">
      <h3>数据清理</h3>
      <p class="text-sub">
        解析记录自带 30 天 TTL，上限 2000 条；这里可按需提前清理更早的记录。
      </p>
      <div class="form-grid">
        <div class="form-row">
          <label>清理 N 天前的记录</label>
          <input v-model.number="pruneDays" class="input" type="number" min="1" />
        </div>
      </div>
      <div class="mt-16">
        <button class="btn btn-danger" type="button" :disabled="pruning" @click="askPrune">
          {{ pruning ? '清理中...' : '立即清理' }}
        </button>
      </div>
      <div v-if="pruneResult" class="tip mt-8">
        上次清理：扫描 {{ pruneResult.scanned }} 条，删除 {{ pruneResult.removed }} 条。
      </div>
    </div>

    <div class="card">
      <h3>存储状态</h3>
      <div class="acct-status">
        <div class="acct-item">
          <span class="dot" :class="db.persistent ? 'ok' : 'none'"></span>
          <span class="name">持久化存储</span>
          <span class="cnt">{{ db.driver || '未知' }}</span>
        </div>
      </div>
      <div v-if="db.persistent === false" class="warn-inline">
        当前使用内存存储，仅适合本地开发。部署到 Vercel 时构建会检查数据库变量，
        缺少 <code class="mono">KV_REST_API_URL</code> /
        <code class="mono">KV_REST_API_TOKEN</code> 会直接构建失败。
      </div>
    </div>
  </div>
</template>

<style scoped>
.form-msg {
  margin-top: 12px;
  font-size: 13px;
  color: var(--accent);
}
.warn-inline {
  margin-top: 14px;
  padding: 12px 14px;
  border-radius: var(--radius-sm);
  background: rgba(224, 138, 0, .1);
  border: 1px solid rgba(224, 138, 0, .35);
  color: var(--warn);
  font-size: 13px;
  line-height: 1.8;
}
</style>
