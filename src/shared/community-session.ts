import { shallowRef } from 'vue'
import type { CommunitySettings, Room } from './community'

type Session = { id: string; connection: string; started: number; paused: boolean;
  chapters: Map<string, { start: number; current: number }> }
export const roomSession = shallowRef<Session>()

export const communityIdentity = ({ endpoint, account }: CommunitySettings) => JSON.stringify([endpoint, account])

export function enterRoom(connection: CommunitySettings, room: Room) {
  const previous = roomSession.value
  const identity = communityIdentity(connection)
  if (previous?.id === room.id && previous.connection === identity) return
  roomSession.value = { id: room.id, connection: identity, started: Date.now(), paused: false, chapters: new Map() }
}

export function trackCommunityCount(chapter: string, count: number) {
  const session = roomSession.value
  if (!session) return
  const previous = session.chapters.get(chapter)
  if (previous?.current === count) return
  session.chapters.set(chapter, { start: previous?.start ?? count, current: count })
  roomSession.value = { ...session }
}

export function localProgress(room: Room | undefined, now: number) {
  const session = roomSession.value
  if (!room || session?.id !== room.id) return 0
  if (room.goal.unit === 'minutes') return Math.max(0, Math.floor((now - session.started) / 60_000))
  return Math.max(0, [...session.chapters.values()].reduce((sum, count) => sum + count.current - count.start, 0))
}
