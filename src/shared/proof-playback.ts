import { onBeforeUnmount, ref } from 'vue'
import type { ProofVoice } from './proof-voice'

type State = 'idle' | 'preparing' | 'playing' | 'paused'
type VoiceUnit<T> = { text: string; target: T }

export function useProofPlayback<T>(voice: ProofVoice, onPlaying: (target: T) => void) {
  const state = ref<State>('idle')
  const error = ref('')
  const isPaused = () => state.value === 'paused'
  let session: { context: AudioContext; source?: AudioBufferSourceNode; release?: () => void } | undefined

  function stop() {
    const current = session
    if (!current) return
    session = undefined
    state.value = 'idle'
    if (current.source) {
      current.source.onended = null
      current.source.stop()
    }
    current.release?.()
    void current.context.close().catch(() => {})
    void voice.stop().catch(() => {})
  }

  async function start(units: Iterable<VoiceUnit<T>>) {
    stop()
    error.value = ''
    let context: AudioContext
    try { context = new AudioContext() }
    catch { error.value = '此设备暂时无法播放系统语音。'; return }
    const current: NonNullable<typeof session> = { context }
    session = current
    state.value = 'preparing'
    try {
      await context.resume()
      if (session !== current) return
      const queue = units[Symbol.iterator]()
      const prepare = () => {
        const next = queue.next()
        if (next.done) return
        const unit = next.value
        const buffer = voice.synthesize(unit.text).then((audio) => {
          if (session !== current) return
          return context.decodeAudioData(Uint8Array.from(atob(audio), (char) => char.charCodeAt(0)).buffer)
        }).catch(() => undefined)
        return { target: unit.target, buffer }
      }
      for (let next = prepare(); next && session === current;) {
        const target = next.target
        const buffer = await next.buffer
        if (session !== current) return
        if (!buffer) throw new Error('语音合成未完成。')
        if (isPaused()) {
          await new Promise<void>((finish) => { current.release = finish })
          current.release = undefined
        }
        if (session !== current) return
        const ended = new Promise<void>((finish) => {
          const source = context.createBufferSource()
          current.source = source
          current.release = finish
          source.buffer = buffer
          source.connect(context.destination)
          source.onended = () => {
            current.source = undefined
            current.release = undefined
            finish()
          }
          source.start()
          if (!isPaused()) state.value = 'playing'
          onPlaying(target)
        })
        // 播放当前段时预备下一段，下一段仍等实际播放结束再更新位置。
        next = prepare()
        await ended
      }
      if (session === current) stop()
    } catch {
      if (session !== current) return
      error.value = '系统中文语音未能完成。可以继续阅读或重试听校。'
      stop()
    }
  }

  function pause() {
    if (!session || isPaused()) return
    state.value = 'paused'
    void session.context.suspend().catch(() => {})
  }

  function resume() {
    if (!session || !isPaused()) return
    state.value = session.source ? 'playing' : 'preparing'
    void session.context.resume().catch(() => {})
    if (!session.source) session.release?.()
  }

  onBeforeUnmount(stop)
  return { state, error, start, stop, pause, resume }
}
