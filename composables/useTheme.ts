/**
 * 主题：light / dark，持久化到 localStorage。
 * 首屏闪烁由 app.vue 里的内联脚本处理。
 */

export function useTheme() {
  const theme = useState<'light' | 'dark'>('yp:theme', () => 'light')

  function apply(next: 'light' | 'dark') {
    theme.value = next
    if (import.meta.client) {
      document.documentElement.dataset.theme = next
      document.documentElement.style.colorScheme = next
      try {
        localStorage.setItem('yp_theme', next)
      } catch {
        /* ignore */
      }
    }
  }

  function init() {
    if (!import.meta.client) return
    let resolved: 'light' | 'dark' = 'light'
    try {
      const t = localStorage.getItem('yp_theme')
      resolved =
        t === 'dark' || t === 'light'
          ? t
          : window.matchMedia('(prefers-color-scheme: dark)').matches
            ? 'dark'
            : 'light'
    } catch {
      /* ignore */
    }
    apply(resolved)
  }

  function toggle() {
    apply(theme.value === 'dark' ? 'light' : 'dark')
  }

  return { theme, init, toggle, apply }
}
