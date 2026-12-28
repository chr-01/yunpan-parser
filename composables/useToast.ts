/**
 * 全局 Toast（替代浏览器原生 alert）。
 * 全站禁用 alert / confirm / prompt，一律走这里与 BaseModal。
 */

export interface ToastItem {
  id: number
  message: string
  type: 'ok' | 'err' | 'warn'
  leaving?: boolean
}

let seq = 0

export function useToast() {
  const toasts = useState<ToastItem[]>('yp:toasts', () => [])

  function push(message: string, type: ToastItem['type'] = 'ok') {
    const id = ++seq
    toasts.value = [...toasts.value, { id, message, type }]
    setTimeout(() => {
      toasts.value = toasts.value.map((t) => (t.id === id ? { ...t, leaving: true } : t))
      setTimeout(() => {
        toasts.value = toasts.value.filter((t) => t.id !== id)
      }, 260)
    }, 3200)
  }

  return {
    toasts,
    ok: (m: string) => push(m, 'ok'),
    err: (m: string) => push(m, 'err'),
    warn: (m: string) => push(m, 'warn')
  }
}
