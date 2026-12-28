<script setup lang="ts">
/**
 * 访问控制：IP 黑 / 白名单 + 今日各 IP 额度消耗排行 + 一键加黑 / 移出。
 */
import { adminApi } from '~/composables/useAdminApi'
import { useToast } from '~/composables/useToast'

const toast = useToast()

const rows = ref<Array<{ ip: string; used: number; blocked: boolean }>>([])
const black = ref('')
const white = ref('')
const loading = ref(false)
const saving = ref(false)

const blackList = computed(() =>
  black.value
    .split(/[\r\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
)

async function load() {
  loading.value = true
  const [stats, cfg] = await Promise.all([adminApi('ip_stats'), adminApi('config_get')])
  loading.value = false

  if (!stats.ok) {
    toast.err(stats.message || '加载失败')
    return
  }
  rows.value = stats.data.ips ?? []
  const c = cfg.data.config ?? {}
  black.value = (c.ip_blacklist ?? []).join('\n')
  white.value = (c.ip_whitelist ?? []).join('\n')
}

async function saveLists(tip = '访问控制已保存') {
  saving.value = true
  const r = await adminApi('config_save', {
    body: { ip_blacklist: black.value, ip_whitelist: white.value }
  })
  saving.value = false
  if (!r.ok) {
    toast.err(r.message || '保存失败')
    return false
  }
  toast.ok(tip)
  return true
}

/** 一键加黑 / 移出黑名单（写回配置后刷新列表） */
async function toggleBlock(row: { ip: string; blocked: boolean }) {
  const set = new Set(blackList.value)
  if (row.blocked) set.delete(row.ip)
  else set.add(row.ip)
  black.value = [...set].join('\n')

  const ok = await saveLists(row.blocked ? `已移出黑名单：${row.ip}` : `已加入黑名单：${row.ip}`)
  if (ok) await load()
}

onMounted(load)
defineExpose({ load })
</script>

<template>
  <div>
    <div class="card">
      <h3>今日额度消耗排行</h3>
      <div v-if="loading" class="loading-box">
        <span class="spinner"></span><span>加载中…</span>
      </div>
      <div v-else class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>#</th>
              <th>IP</th>
              <th>今日消耗（直链条数）</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!rows.length">
              <td colspan="5" class="empty">今日暂无额度消耗记录</td>
            </tr>
            <tr v-for="(r, i) in rows" :key="r.ip">
              <td>{{ i + 1 }}</td>
              <td class="mono">{{ r.ip }}</td>
              <td>
                <span class="mono">{{ r.used }}</span>
                <span class="pill" :class="r.used > 0 ? 'primary' : 'gray'">{{ r.used }} 条直链</span>
              </td>
              <td>
                <span class="pill" :class="r.blocked ? 'err' : 'ok'">
                  {{ r.blocked ? '已拉黑' : '正常' }}
                </span>
              </td>
              <td>
                <div class="actions">
                  <button class="btn btn-ghost btn-sm" type="button" @click="toggleBlock(r)">
                    {{ r.blocked ? '移出黑名单' : '加入黑名单' }}
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="tip mt-8">
        统计来源为解析记录（最近 2000 条），仅统计今日；查询文件免费，消耗只统计成功解析的直链条数。
      </div>
    </div>

    <div class="card">
      <h3>IP 名单</h3>
      <div class="form-grid">
        <div class="form-row">
          <label>黑名单（每行一个，支持 IPv4 与 CIDR）</label>
          <textarea v-model="black" placeholder="1.2.3.4&#10;5.6.7.0/24"></textarea>
          <div class="tip">命中黑名单的 IP 直接拒绝解析（HTTP 403）。</div>
        </div>
        <div class="form-row">
          <label>白名单（每行一个，支持 IPv4 与 CIDR）</label>
          <textarea v-model="white" placeholder="留空表示不限制"></textarea>
          <div class="tip">白名单非空时，仅名单内 IP 可解析。</div>
        </div>
      </div>
      <div class="mt-16">
        <button class="btn btn-primary" type="button" :disabled="saving" @click="saveLists()">
          {{ saving ? '保存中...' : '保存名单' }}
        </button>
      </div>
    </div>
  </div>
</template>
