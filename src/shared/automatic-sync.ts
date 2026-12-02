import { onBeforeUnmount, onMounted } from 'vue'

export function useAutomaticSync(run: (id: string, manual: boolean) => Promise<void>, foreground: () => void) {
  const pending = new Map<string, { at: number; manual: boolean }>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let stopped = false

  function arm() {
    clearTimeout(timer)
    if (stopped || running || !pending.size) return
    const next = Math.min(...[...pending.values()].map(({ at }) => at))
    timer = setTimeout(() => { void drain() }, Math.max(0, next - Date.now()))
  }

  async function drain() {
    const next = [...pending].find(([, entry]) => entry.at <= Date.now())
    if (!next || running || stopped) { arm(); return }
    const [id, { manual }] = next
    pending.delete(id)
    running = true
    try { await run(id, manual) }
    finally { running = false; arm() }
  }

  function schedule(id: string | undefined, delay = 100, manual = false) {
    if (!id || stopped) return
    const previous = pending.get(id)
    if (previous?.manual && !manual) return
    pending.set(id, { at: Date.now() + delay, manual })
    arm()
  }

  function visible() { if (document.visibilityState === 'visible') foreground() }
  onMounted(() => {
    window.addEventListener('online', foreground)
    window.addEventListener('focus', foreground)
    document.addEventListener('visibilitychange', visible)
  })
  onBeforeUnmount(() => {
    stopped = true
    clearTimeout(timer)
    window.removeEventListener('online', foreground)
    window.removeEventListener('focus', foreground)
    document.removeEventListener('visibilitychange', visible)
  })
  return schedule
}
