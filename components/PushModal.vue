<script setup lang="ts">
/**
 * 「推送到下载器」弹窗。
 *
 * Motrix / Aria2 / AriaNg / Aria2Android 等都内置 aria2，统一用 aria2.addUri 推送。
 * RPC 地址与密钥只存在浏览器 localStorage，不上传服务器。
 */
import {
  loadRpcConfig,
  saveRpcConfig,
  pingDownloader,
  pushTasks,
  isRpcConfirmed,
  markRpcConfirmed,
  validateMinSplitSize,
  RPC_PRESETS,
  DEFAULT_CONNECTIONS,
  type DownloadTask,
  type RpcConfig
} from '~/composables/useDownloader'
import { humanSize } from '~/composables/useApi'
import { useToast } from '~/composables/useToast'

const props = defineProps<{
  modelValue: boolean
  tasks: Array<DownloadTask & { index: number }>
}>()

const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void }>()

const toast = useToast()

const cfg = ref<RpcConfig>(loadRpcConfig())
const activePreset = ref('')

const testing = ref(false)
const testResult = ref<{ ok: boolean; text: string } | null>(null)

const pushing = ref(false)
const progress = ref({ done: 0, total: 0 })
const results = ref<Array<{ index: number; name: string; ok: boolean; text: string }>>([])

const showHelp = ref(false)

/** 是否首次使用（还没确认过配置）：必须先填好地址并通过测试才能推送 */
const firstTime = ref(false)
/** 首次使用时，用户是否已通过连接测试（通过才允许推送） */
const verified = ref(false)

/** 默认全选；每次打开弹窗重置状态 */
const picked = ref<Set<number>>(new Set())

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    cfg.value = loadRpcConfig()
    activePreset.value =
      RPC_PRESETS.find((p) => p.endpoint === cfg.value.endpoint)?.key ?? 'custom'
    picked.value = new Set(props.tasks.map((t) => t.index))
    results.value = []
    testResult.value = null
    progress.value = { done: 0, total: 0 }
    // ★ 首次推送前强制用户确认配置：没确认过就要求先测试连接
    firstTime.value = !isRpcConfirmed()
    verified.value = !firstTime.value
  }
)

// 任务列表变化（弹窗开着时又解析出了新直链）：新任务默认勾上
watch(
  () => props.tasks,
  (list) => {
    const next = new Set(picked.value)
    for (const t of list) if (!results.value.some((r) => r.index === t.index)) next.add(t.index)
    picked.value = next
  },
  { deep: true }
)

function usePreset(key: string) {
  activePreset.value = key
  const p = RPC_PRESETS.find((x) => x.key === key)
  if (p) {
    cfg.value.endpoint = p.endpoint
    testResult.value = null
    if (firstTime.value) verified.value = false
  }
}

function togglePick(index: number) {
  const next = new Set(picked.value)
  if (next.has(index)) next.delete(index)
  else next.add(index)
  picked.value = next
}

const pickedTasks = computed(() => props.tasks.filter((t) => picked.value.has(t.index)))

/** 选中的任务里，有没有还没直链的 */
const missingLink = computed(() => props.tasks.filter((t) => !t.url).length)

/** 最小分片填错时的提示（空串表示没问题） */
const minSplitError = computed(() => validateMinSplitSize(cfg.value.minSplitSize))

/** 改了地址/密钥后，首次使用需重新测试 */
function onEndpointChange() {
  activePreset.value = 'custom'
  testResult.value = null
  if (firstTime.value) verified.value = false
}

async function onTest() {
  if (!cfg.value.endpoint.trim()) {
    toast.warn('请先填写 RPC 地址')
    return
  }
  testing.value = true
  testResult.value = null
  const r = await pingDownloader(cfg.value.endpoint, cfg.value.token)
  testing.value = false
  if (r.ok) {
    testResult.value = { ok: true, text: `连接成功，下载器 ${r.product || 'aria2'} ${r.version || ''}`.trim() }
    saveRpcConfig(cfg.value)
    verified.value = true
  } else {
    testResult.value = { ok: false, text: r.hint ? `${r.error}（${r.hint}）` : r.error }
    verified.value = false
  }
}

async function onPush() {
  if (!cfg.value.endpoint.trim()) {
    toast.warn('请先填写 RPC 地址')
    return
  }
  if (firstTime.value && !verified.value) {
    toast.warn('首次使用请先点「测试连接」确认下载器可用')
    return
  }
  if (minSplitError.value) {
    toast.warn(`最小分片${minSplitError.value}`)
    return
  }
  if (!pickedTasks.value.length) {
    toast.warn('请至少勾选一个文件')
    return
  }

  pushing.value = true
  results.value = []
  progress.value = { done: 0, total: pickedTasks.value.length }

  const out = await pushTasks(pickedTasks.value, cfg.value, (done, total) => {
    progress.value = { done, total }
  })

  results.value = out.map(({ task, outcome }) => ({
    index: task.index,
    name: task.filename,
    ok: outcome.ok,
    text: outcome.ok ? '已推送' : outcome.hint ? `${outcome.error}（${outcome.hint}）` : outcome.error
  }))

  pushing.value = false
  // 推送成功过就把配置记下来，下次不再强制填写
  if (out.some((x) => x.outcome.ok)) {
    saveRpcConfig(cfg.value)
    markRpcConfirmed()
    firstTime.value = false
  }

  const okCount = results.value.filter((r) => r.ok).length
  const failCount = results.value.length - okCount
  if (okCount > 0) toast.ok(`已推送 ${okCount} 个任务到下载器`)
  if (failCount > 0) toast.err(`${failCount} 个任务推送失败`)
}

function close() {
  if (pushing.value) return
  emit('update:modelValue', false)
}
</script>

<template>
  <BaseModal
    :model-value="modelValue"
    title="推送到下载器（aria2 / Motrix）"
    icon="🚀"
    wide
    @update:model-value="close"
  >
    <p class="text-sub">
      支持 Rayburst、Motrix、Aria2、AriaNg、Aria2Android 等所有内置 aria2 的下载器。配置只保存在你的浏览器里，不会上传。
    </p>

    <!-- 首次使用提示 -->
    <div v-if="firstTime" class="notice warn">
      <span>⚠</span>
      <span>首次推送前请先确认下载器配置：填好 RPC 地址与密钥后，点下方「测试连接」通过即可推送。</span>
    </div>

    <!-- 下载器预设 -->
    <div class="form-row">
      <label>选择下载器</label>
      <div class="preset-row">
        <button
          v-for="p in RPC_PRESETS"
          :key="p.key"
          class="chip"
          :class="{ on: activePreset === p.key }"
          type="button"
          @click="usePreset(p.key)"
        >
          {{ p.label }}
        </button>
        <button
          class="chip"
          :class="{ on: activePreset === 'custom' }"
          type="button"
          @click="activePreset = 'custom'"
        >
          自定义
        </button>
      </div>
    </div>

    <div class="form-row">
      <label for="rpc-url">RPC 地址 <span class="req">*</span></label>
      <input
        id="rpc-url"
        v-model="cfg.endpoint"
        class="input mono"
        type="text"
        autocomplete="off"
        spellcheck="false"
        placeholder="ws://localhost:29100/jsonrpc"
        @input="onEndpointChange"
      />
      <div class="tip">
        在下载器「设置 → RPC」里查看<b>监听端口</b>。常见默认：Rayburst
        <code>29100</code>、Motrix <code>16800</code>、裸 aria2 <code>6800</code>。只填
        <code>localhost:端口</code> 也可以，会自动补全。
      </div>
    </div>

    <div class="grid-2">
      <div class="form-row">
        <label for="rpc-token">RPC 密钥</label>
        <input
          id="rpc-token"
          v-model="cfg.token"
          class="input mono"
          type="password"
          autocomplete="off"
          placeholder="下载器没设密钥就留空"
          @input="onEndpointChange"
        />
        <div class="tip">
          即下载器的「RPC 密钥 / 授权密钥」。多数下载器默认<b>必须</b>填，留空会连不上。
        </div>
      </div>

      <div class="form-row">
        <label for="rpc-conn">线程数</label>
        <input
          id="rpc-conn"
          v-model.number="cfg.connections"
          class="input"
          type="number"
          min="0"
          max="1024"
        />
        <div class="tip">
          单任务并发连接数，默认 <b>{{ DEFAULT_CONNECTIONS }}</b>。填 0 表示用下载器自己的设置。
        </div>
      </div>
    </div>

    <div class="form-row">
      <label for="rpc-split">最小分片</label>
      <input
        id="rpc-split"
        v-model="cfg.minSplitSize"
        class="input mono"
        type="text"
        autocomplete="off"
        spellcheck="false"
        placeholder="留空则跟随下载器（默认 1M）"
        :class="{ invalid: !!minSplitError }"
      />
      <div v-if="minSplitError" class="tip err-tip">✕ 最小分片{{ minSplitError }}</div>
      <div class="tip">
        <b>实际连接数由它决定，不是线程数。</b>aria2 的连接数不会超过分片数，而分片数取决于最小分片：下载器默认
        <code>1M</code>，实测一个 28MB 文件只跑出 11 个连接；改成 <code>256K</code> 能跑到 50 个。
        留空即跟随下载器设置。
      </div>
      <div class="tip warn-tip">
        <b>⚠ 改小可能被网盘 CDN 拒绝。</b>网盘直链的 CDN 不一定支持任意粒度的 Range
        请求，分片切太碎可能返回 416、忽略 Range 直接给全量，甚至下载失败或更慢。
        <b>留空最稳</b>；确实需要更多连接时，先小范围试用确认该网盘能接受。
      </div>
      <div class="tip">
        可填范围 <code>16K</code> ~ <code>1G</code>（aria2 实测下限与上限）。
      </div>
    </div>

    <div class="form-row">
      <label for="rpc-dir">下载目录</label>
      <input
        id="rpc-dir"
        v-model="cfg.dir"
        class="input mono"
        type="text"
        autocomplete="off"
        placeholder="留空则由下载器决定"
      />
      <div class="tip">
        留空就下到下载器自己设置的目录（推荐）。填了则强制下到该目录，例如
        <code>D:\Downloads</code>。
      </div>
    </div>

    <!-- 连接测试结果 -->
    <div v-if="testResult" class="notice" :class="testResult.ok ? 'ok' : 'err'">
      <span>{{ testResult.ok ? '✓' : '✕' }}</span>
      <span>{{ testResult.text }}</span>
    </div>

    <!-- 待推送列表 -->
    <div class="form-row">
      <label>
        待推送文件
        <span class="text-sub">（已选 {{ pickedTasks.length }} / {{ tasks.length }}）</span>
      </label>
      <div v-if="missingLink > 0" class="notice warn">
        <span>⚠</span>
        <span>有 {{ missingLink }} 个文件还没解析直链，先解析才能推送。</span>
      </div>
      <div class="push-list">
        <label v-for="t in tasks" :key="t.index" class="push-item" :class="{ off: !t.url }">
          <input
            type="checkbox"
            :checked="picked.has(t.index)"
            :disabled="!t.url || pushing"
            @change="togglePick(t.index)"
          />
          <span class="push-name" :title="t.filename">{{ t.filename }}</span>
          <span class="push-size">{{ humanSize(t.size || 0) }}</span>
          <span v-if="results.find((r) => r.index === t.index)" class="push-state">
            {{ results.find((r) => r.index === t.index)!.ok ? '✓' : '✕' }}
          </span>
        </label>
      </div>
    </div>

    <!-- 推送结果明细 -->
    <div v-if="results.length" class="push-result">
      <div
        v-for="r in results.filter((x) => !x.ok)"
        :key="r.index"
        class="notice err"
      >
        <span>✕</span>
        <span><b>{{ r.name }}</b>：{{ r.text }}</span>
      </div>
    </div>

    <!-- 配置教程 -->
    <div class="form-row">
      <button class="link-btn" type="button" @click="showHelp = !showHelp">
        {{ showHelp ? '收起配置教程 ▴' : '不会配？查看各下载器的设置步骤 ▾' }}
      </button>
      <div v-if="showHelp" class="help-box">
        <div class="help-item">
          <div class="help-title">Rayburst / Aria2 Next</div>
          <ol>
            <li>打开下载器设置，找到「RPC」分组。</li>
            <li>把「RPC 监听端口」填进上方 RPC 地址，格式 <code>ws://localhost:端口/jsonrpc</code>。</li>
            <li>点密钥框右侧的眼睛图标显示「RPC 密钥」，复制填进密钥框。</li>
            <li>点「测试连接」显示成功即可推送。</li>
          </ol>
        </div>
        <div class="help-item">
          <div class="help-title">Motrix</div>
          <ol>
            <li>前往 <a href="https://motrix.app/" target="_blank" rel="noopener noreferrer">motrix.app</a> 下载安装并启动。</li>
            <li>打开「设置 → 高级」，记下 <b>RPC 端口</b> 与 <b>RPC 密钥</b>。</li>
            <li>上方选「Motrix」预设，端口与密钥填进去，点「测试连接」。</li>
          </ol>
        </div>
        <div class="help-item">
          <div class="help-title">Aria2（Windows）</div>
          <ol>
            <li>启动 aria2（<code>aria2c --enable-rpc --rpc-allow-origin-all</code>）。</li>
            <li>RPC 地址填 <code>ws://localhost:6800/jsonrpc</code>。</li>
            <li>若启动时加了 <code>--rpc-secret</code>，把值填进密钥框。</li>
          </ol>
        </div>
        <div class="help-item">
          <div class="help-title">远程 / NAS / 安卓下载器</div>
          <ol>
            <li>把地址里的 <code>localhost</code> 换成设备 IP，如 <code>ws://192.168.1.20:29100/jsonrpc</code>。</li>
            <li>远程下载器需监听非回环地址，并设好 RPC 密钥。</li>
            <li>本页面与下载器要在同一网络，且下载器未拦截跨域请求。</li>
          </ol>
        </div>
      </div>
    </div>

    <template #footer>
      <button class="btn btn-ghost" type="button" :disabled="testing || pushing" @click="onTest">
        <span v-if="testing"><span class="spinner"></span> 测试中</span>
        <span v-else>测试连接</span>
      </button>
      <div class="spacer"></div>
      <span v-if="pushing" class="text-sub">推送中 {{ progress.done }} / {{ progress.total }}</span>
      <button class="btn btn-ghost" type="button" :disabled="pushing" @click="close">关闭</button>
      <button
        class="btn btn-primary"
        type="button"
        :disabled="pushing || !pickedTasks.length || (firstTime && !verified) || !!minSplitError"
        :title="firstTime && !verified ? '首次使用请先测试连接' : minSplitError ? `最小分片${minSplitError}` : ''"
        @click="onPush"
      >
        <span v-if="pushing"><span class="spinner"></span> 推送中…</span>
        <span v-else>推送 {{ pickedTasks.length }} 个任务</span>
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.req {
  color: var(--accent);
  font-weight: 700;
}
.input.invalid {
  border-color: var(--accent);
}
.err-tip {
  color: var(--accent) !important;
  font-weight: 600;
}
.warn-tip {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: rgba(224, 138, 0, 0.1);
  border: 1px solid rgba(224, 138, 0, 0.3);
  color: var(--warn) !important;
}
.preset-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.chip {
  padding: 6px 14px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: transparent;
  color: var(--text-sub);
  font-size: 13px;
  cursor: pointer;
  transition: all 0.15s;
}
.chip:hover {
  color: var(--primary);
  border-color: var(--primary);
}
.chip.on {
  background: var(--primary-soft);
  color: var(--primary);
  border-color: var(--primary);
  font-weight: 600;
}
.grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0 14px;
}
code {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--code-bg);
  font-family: ui-monospace, Menlo, Consolas, monospace;
  font-size: 12px;
}
.push-list {
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  max-height: 210px;
  overflow-y: auto;
}
.push-item {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--line);
  font-size: 13.5px;
  cursor: pointer;
  margin: 0;
  font-weight: 400;
}
.push-item:last-child {
  border-bottom: none;
}
.push-item:hover {
  background: var(--code-bg);
}
.push-item.off {
  opacity: 0.5;
  cursor: not-allowed;
}
.push-item input {
  width: 15px;
  height: 15px;
  accent-color: var(--primary);
  flex-shrink: 0;
}
.push-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text);
}
.push-size {
  color: var(--text-sub);
  font-size: 12.5px;
  flex-shrink: 0;
}
.push-state {
  flex-shrink: 0;
  font-weight: 700;
  color: var(--ok);
}
.push-item .push-state:has(+ *) {
  color: var(--accent);
}
.link-btn {
  border: none;
  background: transparent;
  color: var(--primary);
  font-size: 13px;
  cursor: pointer;
  padding: 0;
}
.link-btn:hover {
  text-decoration: underline;
}
.help-box {
  margin-top: 10px;
  padding: 14px 16px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--code-bg);
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px 18px;
}
.help-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
  margin-bottom: 4px;
}
.help-box ol {
  margin: 0 0 0 18px;
  padding: 0;
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--text-sub);
}
.help-box a {
  color: var(--primary);
}
@media (max-width: 640px) {
  .grid-2,
  .help-box {
    grid-template-columns: 1fr;
  }
}
</style>
