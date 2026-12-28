<script setup lang="ts">
/**
 * 平台凭证管理：新增 / 启停 / 删除（删除走自定义确认框）。
 */
import { adminApi } from '~/composables/useAdminApi'
import { useToast } from '~/composables/useToast'
import { fmtTime } from '~/composables/useApi'

const emit = defineEmits<{ (e: 'confirm', payload: { title: string; body: string; okText: string; onOk: () => void }): void }>()

const toast = useToast()

const rows = ref<any[]>([])
const platform = ref<'kk' | 'bd' | 'xl'>('kk')
const label = ref('')
const cookie = ref('')
const extra = ref('')
const saving = ref(false)

const AC_TIPS: Record<string, { label: string; tip: string; ph: string }> = {
  kk: {
    label: 'Cookie（需含 __pus 与 __puus）',
    tip: '在夸克网页版登录后，从浏览器开发者工具 → Network → 任意请求的 Request Headers 里复制整条 Cookie。',
    ph: '__pus=xxx; __puus=xxx; ...'
  },
  bd: {
    label: 'Cookie（需含 BDUSS，建议含 STOKEN）',
    tip: '在百度网盘网页版登录后复制整条 Cookie。缺少 STOKEN 会导致接口返回 errno=-6。',
    ph: 'BDUSS=xxx; STOKEN=xxx; ...'
  },
  xl: {
    label: 'access_token',
    tip: '迅雷填 access_token（Bearer 后面的部分）。下方附加信息可填 device_id / refresh_token。',
    ph: 'eyJhbGciOi...'
  }
}

const meta = computed(() => AC_TIPS[platform.value] ?? AC_TIPS.kk!)
const names: Record<string, string> = { kk: '夸克 KK', bd: '百度 BD', xl: '迅雷 XL' }

async function load() {
  const r = await adminApi('accounts_list')
  if (!r.ok) {
    toast.err(r.message || '加载失败')
    return
  }
  rows.value = r.data.accounts ?? []
}

function parseExtra(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of (text || '').split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    const i = t.indexOf('=')
    if (i <= 0) continue
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim()
  }
  return out
}

async function save() {
  saving.value = true
  const r = await adminApi('account_save', {
    body: {
      platform: platform.value,
      label: label.value,
      cookie: cookie.value,
      extra: parseExtra(extra.value),
      enabled: true
    }
  })
  saving.value = false
  toast[r.ok ? 'ok' : 'err'](r.message || (r.ok ? '已保存' : '保存失败'))
  if (r.ok) {
    cookie.value = ''
    extra.value = ''
    label.value = ''
    await load()
  }
}

async function toggle(row: any) {
  const r = await adminApi('account_toggle', { body: { id: row.id, enabled: !row.enabled } })
  toast[r.ok ? 'ok' : 'err'](r.message || '已更新')
  await load()
}

function askDelete(row: any) {
  emit('confirm', {
    title: '删除凭证',
    body: '删除后该平台的解析将回退为游客模式，确定删除吗？',
    okText: '删除',
    onOk: async () => {
      const r = await adminApi('account_delete', { body: { id: row.id } })
      toast[r.ok ? 'ok' : 'err'](r.message || '已删除')
      await load()
    }
  })
}

onMounted(load)
defineExpose({ load })
</script>

<template>
  <div>
    <div class="card">
      <h3>添加 / 更新凭证</h3>
      <div class="form-grid">
        <div class="form-row">
          <label>平台</label>
          <select v-model="platform">
            <option value="kk">夸克 KK</option>
            <option value="bd">百度 BD</option>
            <option value="xl">迅雷 XL</option>
          </select>
        </div>
        <div class="form-row">
          <label>备注（可选）</label>
          <input v-model="label" class="input" placeholder="如：主号 / 备用号" />
        </div>
        <div class="form-row full">
          <label>{{ meta.label }}</label>
          <textarea v-model="cookie" :placeholder="meta.ph"></textarea>
          <div class="tip">{{ meta.tip }}</div>
        </div>
        <div v-if="platform === 'xl'" class="form-row full">
          <label>附加信息（每行一个：device_id=xxx / refresh_token=xxx / captcha_token=xxx）</label>
          <textarea v-model="extra" placeholder="device_id=&#10;refresh_token="></textarea>
          <div class="tip">迅雷需要 access_token（填在上方）；device_id 留空会自动生成。</div>
        </div>
        <div class="form-row full">
          <button class="btn btn-primary" type="button" :disabled="saving" @click="save">
            {{ saving ? '保存中...' : '保存凭证' }}
          </button>
        </div>
      </div>
    </div>

    <div class="card">
      <h3>已有凭证</h3>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>ID</th>
              <th>平台</th>
              <th>备注</th>
              <th>凭证</th>
              <th>状态</th>
              <th>失败</th>
              <th>最近使用</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!rows.length">
              <td colspan="8" class="empty">
                尚未配置任何凭证。当前前台以游客模式运行：三家均可正常列目录，但<b>取直链需登录态</b>
                （夸克游客仅允许取单个图片文件，迅雷取链必须登录）。
              </td>
            </tr>
            <tr v-for="r in rows" :key="r.id">
              <td>{{ r.id }}</td>
              <td>{{ names[r.platform] || r.platform }}</td>
              <td class="cell-name" :title="r.label">{{ r.label || '-' }}</td>
              <td class="mono" :title="r.cookie_mask">{{ r.cookie_mask || '（空）' }}</td>
              <td>
                <span class="pill" :class="r.enabled ? 'ok' : 'gray'">
                  {{ r.enabled ? '启用' : '停用' }}
                </span>
              </td>
              <td class="cell-name" :title="r.last_error">
                <span v-if="r.fail_count > 0" class="pill warn">失败 {{ r.fail_count }}</span>
                <span v-else class="text-sub">{{ r.last_error || '-' }}</span>
              </td>
              <td>{{ fmtTime(r.last_used_at) }}</td>
              <td>
                <div class="actions">
                  <button class="btn btn-ghost btn-sm" type="button" @click="toggle(r)">
                    {{ r.enabled ? '停用' : '启用' }}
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
