<script setup lang="ts">
/**
 * 站点配置：基础信息 / 解析与额度 / Turnstile / 限流与网络 + 连通性自检。
 */
import { adminApi } from '~/composables/useAdminApi'
import { useToast } from '~/composables/useToast'

const toast = useToast()

const cfg = ref<Record<string, any>>({})
const rpwd = ref('')
const tsSecret = ref('')
const ipBlack = ref('')
const ipWhite = ref('')
const saving = ref(false)
const probes = ref<any[] | null>(null)
const probing = ref(false)

const rpwdTip = computed(() =>
  cfg.value.resolve_password ? '当前已设置解析密码（留空不修改）' : '当前未启用解析密码'
)
const tsTip = computed(() =>
  cfg.value.turnstile_secret_set
    ? `已配置：${cfg.value.turnstile_secret_key}（留空不修改）`
    : '尚未配置 Secret Key'
)

async function load() {
  const r = await adminApi('config_get')
  if (!r.ok) {
    toast.err(r.message || '加载失败')
    return
  }
  const c = r.data.config ?? {}
  cfg.value = c
  ipBlack.value = (c.ip_blacklist ?? []).join('\n')
  ipWhite.value = (c.ip_whitelist ?? []).join('\n')
  rpwd.value = ''
  tsSecret.value = ''
}

async function save() {
  saving.value = true
  const body: Record<string, any> = {
    site_name: cfg.value.site_name,
    site_subtitle: cfg.value.site_subtitle,
    site_description: cfg.value.site_description,
    site_keywords: cfg.value.site_keywords,
    footer_text: cfg.value.footer_text,
    contact_email: cfg.value.contact_email,
    guest_daily_quota: Number(cfg.value.guest_daily_quota) || 0,
    key_quota_mode: cfg.value.key_quota_mode,
    key_default_quota: Number(cfg.value.key_default_quota) || 0,
    max_files_per_parse: Number(cfg.value.max_files_per_parse) || 1,
    link_strategy: cfg.value.link_strategy,
    cleanup_after_link: !!cfg.value.cleanup_after_link,
    turnstile_enabled: !!cfg.value.turnstile_enabled,
    turnstile_site_key: cfg.value.turnstile_site_key,
    rate_limit_per_minute: Number(cfg.value.rate_limit_per_minute) || 0,
    http_timeout: Number(cfg.value.http_timeout) || 1,
    connect_timeout: Number(cfg.value.connect_timeout) || 1,
    platforms_enabled: {
      kk: !!cfg.value.platforms_enabled?.kk,
      bd: !!cfg.value.platforms_enabled?.bd,
      xl: !!cfg.value.platforms_enabled?.xl
    },
    ip_blacklist: ipBlack.value,
    ip_whitelist: ipWhite.value,
    resolve_password: rpwd.value,
    turnstile_secret_key: tsSecret.value
  }
  const r = await adminApi('config_save', { body })
  saving.value = false
  if (r.ok) {
    toast.ok(r.message || '配置已保存')
    await load()
  } else {
    toast.err(r.message || '保存失败')
  }
}

async function runProbe() {
  probing.value = true
  probes.value = []
  const r = await adminApi('probe')
  probing.value = false
  if (!r.ok) {
    toast.err(r.message || '检测失败')
    probes.value = null
    return
  }
  probes.value = r.data.probes ?? []
}

onMounted(load)
defineExpose({ load })
</script>

<template>
  <div>
    <div class="card">
      <h3>基础信息</h3>
      <div class="form-grid">
        <div class="form-row">
          <label>站点名称</label>
          <input v-model="cfg.site_name" class="input" />
        </div>
        <div class="form-row">
          <label>副标题</label>
          <input v-model="cfg.site_subtitle" class="input" />
        </div>
        <div class="form-row full">
          <label>站点描述（SEO）</label>
          <textarea v-model="cfg.site_description"></textarea>
        </div>
        <div class="form-row full">
          <label>关键词（逗号分隔）</label>
          <input v-model="cfg.site_keywords" class="input" />
        </div>
        <div class="form-row full">
          <label>页脚文案（{year} 年份，{site} 站名）</label>
          <input v-model="cfg.footer_text" class="input" />
        </div>
        <div class="form-row">
          <label>联系邮箱</label>
          <input v-model="cfg.contact_email" class="input" placeholder="可留空" />
        </div>
      </div>
    </div>

    <div class="card">
      <h3>解析与额度</h3>
      <div class="form-grid">
        <div class="form-row">
          <label>游客每日额度（按直链条数）</label>
          <input v-model.number="cfg.guest_daily_quota" class="input" type="number" min="0" />
          <div class="tip">
            前台外显。查询文件清单免费；每成功解析 1 条直链消耗 1 个额度，取链失败不扣。
          </div>
        </div>
        <div class="form-row">
          <label>密钥额度模式</label>
          <select v-model="cfg.key_quota_mode">
            <option value="fixed">固定额度（用完即止）</option>
            <option value="daily">每日重置</option>
          </select>
        </div>
        <div class="form-row">
          <label>新建密钥默认额度</label>
          <input v-model.number="cfg.key_default_quota" class="input" type="number" min="0" />
        </div>
        <div class="form-row">
          <label>解析密码（留空=不启用）</label>
          <input v-model="rpwd" class="input" type="password" placeholder="留空表示不修改" />
          <div class="tip">{{ rpwdTip }}</div>
        </div>
        <div class="form-row">
          <label>单次解析文件数上限</label>
          <input v-model.number="cfg.max_files_per_parse" class="input" type="number" min="1" />
          <div class="tip">超大目录按此上限截断，避免打爆额度与内存。</div>
        </div>
        <div class="form-row">
          <label>取链策略</label>
          <select v-model="cfg.link_strategy">
            <option value="auto">自动（优先免转存，失败回退转存）</option>
            <option value="direct">仅免转存</option>
            <option value="transfer">仅转存</option>
          </select>
        </div>
        <div class="form-row">
          <label class="checkbox">
            <input v-model="cfg.cleanup_after_link" type="checkbox" /> 取链后立即删除临时转存文件
          </label>
          <div class="tip">夸克直链下载期间需保留文件，建议保持关闭。</div>
        </div>
        <div class="form-row">
          <label>平台开关</label>
          <div class="plat-switch">
            <label class="checkbox">
              <input v-model="cfg.platforms_enabled.kk" type="checkbox" /> 夸克 KK
            </label>
            <label class="checkbox">
              <input v-model="cfg.platforms_enabled.bd" type="checkbox" /> 百度 BD
            </label>
            <label class="checkbox">
              <input v-model="cfg.platforms_enabled.xl" type="checkbox" /> 迅雷 XL
            </label>
          </div>
        </div>
      </div>
    </div>

    <div class="card">
      <h3>人机验证（Cloudflare Turnstile）</h3>
      <div class="form-grid">
        <div class="form-row">
          <label class="checkbox">
            <input v-model="cfg.turnstile_enabled" type="checkbox" /> 启用 Turnstile 人机验证
          </label>
        </div>
        <div class="form-row">
          <label>Site Key</label>
          <input v-model="cfg.turnstile_site_key" class="input mono" placeholder="0x4AAAAAA..." />
        </div>
        <div class="form-row">
          <label>Secret Key</label>
          <input
            v-model="tsSecret"
            class="input mono"
            type="password"
            placeholder="留空表示不修改"
          />
          <div class="tip">{{ tsTip }}</div>
        </div>
      </div>
    </div>

    <div class="card">
      <h3>限流与网络</h3>
      <div class="form-grid">
        <div class="form-row">
          <label>单 IP 每分钟解析上限</label>
          <input v-model.number="cfg.rate_limit_per_minute" class="input" type="number" min="0" />
          <div class="tip">0 表示不限。</div>
        </div>
        <div class="form-row">
          <label>请求超时（秒）</label>
          <input v-model.number="cfg.http_timeout" class="input" type="number" min="1" />
        </div>
        <div class="form-row">
          <label>连接超时（秒）</label>
          <input v-model.number="cfg.connect_timeout" class="input" type="number" min="1" />
        </div>
      </div>
    </div>

    <div class="sticky-save">
      <button class="btn btn-primary" type="button" :disabled="saving" @click="save">
        {{ saving ? '保存中...' : '保存全部配置' }}
      </button>
      <button class="btn btn-ghost" type="button" :disabled="probing" @click="runProbe">
        连通性自检
      </button>
    </div>

    <div v-if="probing || probes" class="card mt-16">
      <h3>连通性自检</h3>
      <div v-if="probing" class="loading-box">
        <span class="spinner"></span><span>正在检测…</span>
      </div>
      <div v-else>
        <div v-for="p in probes" :key="p.name" class="probe-item">
          <span class="name">{{ p.name }}</span>
          <span class="pill" :class="p.ok ? 'ok' : 'err'">
            {{ p.ok ? `可达 HTTP ${p.status}` : p.error || '不可达' }}
          </span>
          <span class="url mono">{{ p.url }}</span>
        </div>
      </div>
    </div>
  </div>
</template>
