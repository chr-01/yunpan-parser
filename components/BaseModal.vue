<script setup lang="ts">
/**
 * 通用模态框（替代浏览器原生弹窗）。
 * 用 v-model 控制显隐；遮罩点击可关闭（closable=false 时不可）。
 */
const props = withDefaults(
  defineProps<{
    modelValue: boolean
    title?: string
    icon?: string
    wide?: boolean
    closable?: boolean
    danger?: boolean
  }>(),
  { title: '', icon: '', wide: false, closable: true, danger: false }
)

const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void }>()

function close() {
  emit('update:modelValue', false)
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && props.closable) close()
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <Teleport to="body">
    <div
      class="modal-overlay"
      :class="{ show: modelValue }"
      @click.self="closable && close()"
    >
      <div
        class="modal"
        :class="{ wide }"
        role="dialog"
        aria-modal="true"
      >
        <div v-if="title || closable" class="modal-header">
          <span v-if="icon" class="modal-icon">{{ icon }}</span>
          <h3 class="modal-title" :class="{ danger }">{{ title }}</h3>
          <button
            v-if="closable"
            class="modal-close"
            type="button"
            aria-label="关闭"
            @click="close"
          >
            &times;
          </button>
        </div>
        <div class="modal-body">
          <slot />
        </div>
        <div class="modal-footer">
          <slot name="footer" :close="close" />
        </div>
      </div>
    </div>
  </Teleport>
</template>
