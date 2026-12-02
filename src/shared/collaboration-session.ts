import { shallowRef } from 'vue'
import type { ReviewConnection } from './collaboration'

export const reviewConnection = shallowRef<ReviewConnection>()

export function reviewDeviceId() {
  const key = 'collaboration-device-id'
  const previous = localStorage.getItem(key)
  if (previous) return previous
  const created = crypto.randomUUID()
  localStorage.setItem(key, created)
  return created
}
