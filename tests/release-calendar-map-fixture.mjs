import { manuscriptPreview } from '../src/shared/collaboration.ts'
import { newPlotRecord } from '../src/shared/plot.ts'
import { captureCleanCopy } from '../src/shared/publication.ts'
import { readStoryRoute } from '../src/shared/story-route.ts'
import { readSnapshot } from '../src/shared/work-snapshot.ts'

const id = (n) => `a4110012-0000-4000-8000-${String(n).padStart(12, '0')}`
export const phrase = '暗号'
export const setup = '老许交代暗号是“回潮”。'
export const payoff = '阿岚说出暗号“回潮”，守桥人打开闸门。'
export const original = '西渡的潮水已经涨到石阶。'
export const manuscript = '我在西渡等船。老许把暗号写成“长明”。'
export const chapters = Array.from({ length: 35 }, (_, i) => ({
  id: id(i + 11), title: `渡口纪事 ${i + 1}`, body: `船上的第 ${i + 1} 次记事。\n风朝北吹。`,
}))
const w20 = chapters[19], w21 = chapters[20], w22 = chapters[21], w35 = chapters[34]
w20.body = manuscript
w21.body = '这是本机第 21 章的正文。只有本地文本提到暗号。'
w35.body = payoff
const copy = (i, chapter, body, at) =>
  captureCleanCopy(manuscriptPreview([{ ...chapter, body }], 'submission', false, chapter.id), id(i), at)
const mark = (i, destination, chapter, version, at) =>
  ({ id: id(i), kind: 'sent', chapterId: chapter.id, copyId: version?.id ?? null, destinationId: destination.id, at })
const first = copy(101, w20, original, 100), revision = copy(102, w20, original + setup, 400)
const earlierNode = copy(103, w22, w22.body, 300), laterNode = copy(104, w35, payoff, 500)
export const north = { id: id(110), kind: 'destination', name: '北岸书站', startId: w20.id }
export const south = { id: id(111), kind: 'destination', name: '南埠书站', startId: w20.id }
export const firstMark = mark(121, north, w20, first, 200)
export const revisionMark = mark(122, north, w20, revision, 450)
export const unknownMark = mark(123, north, w21, null, 260)
const earlierMark = mark(124, north, w22, earlierNode, 350)
const laterMark = mark(125, north, w35, laterNode, 560)
const southFirst = mark(126, south, w20, first, 220)
const southNode = mark(127, south, w35, laterNode, 570)
export const [west, east, pier] = ['西渡', '东闸', '南埠会馆'].map((name, i) =>
  ({ id: id(201 + i), name, kind: 'place', aliases: [], description: `${name}的原地点资料。` }))
export const [start, arrival, meeting, unresolved] = ['西渡开船', '船抵东闸', '会馆相会', '未定的回程'].map((name, i) =>
  ({ ...newPlotRecord('event', name, id(220 + i), w20.id), evidence: null, storyOrder: i + 1, storyTime: '原故事时间待校' }))
export const oldWork = readSnapshot(JSON.stringify({ version: 24, id: id(1), title: '回潮记',
  volumes: [{ id: id(2), title: '卷一 · 过江', chapters }],
  world: { entries: [west, east, pier], references: [], sources: [] }, plot: [start, arrival, meeting, unresolved],
  publication: [north, south, first, revision, earlierNode, laterNode, firstMark, revisionMark, earlierMark, laterMark, southFirst, southNode],
}), id(1))
export const otherWork = { version: 1, id: id(501), title: '另一本 · 山边', volumes: [
  { id: id(502), title: '外卷', chapters: [{ id: id(503), title: '山林一日', body: '别书的原稿仍在。' }] },
] }
export const missingWork = { ...oldWork, version: 28, publication: [...oldWork.publication, unknownMark].sort((a, b) => a.id.localeCompare(b.id)) }
export const [overviewId, detailId, dayAnchorId, missingAnchorId] = [301, 302, 303, 304].map(id)
export const route = readStoryRoute({
  maps: [{ id: overviewId, name: '东江总图', parentId: null, scaleKm: 500, pins: [{ placeId: pier.id, x: 650, y: 500 }] },
    { id: detailId, name: '两岸港湾图', parentId: overviewId, scaleKm: 100,
      pins: [{ placeId: west.id, x: 200, y: 500 }, { placeId: east.id, x: 800, y: 500 }] }],
  anchors: [{ id: dayAnchorId, name: '祭潮日', date: '1624-02-28' }, { id: missingAnchorId, name: '回程日', date: null }],
  dates: [{ eventId: start.id, anchorId: dayAnchorId, days: 0 }, { eventId: unresolved.id, anchorId: missingAnchorId, days: 2 }],
  orders: [{ id: id(305), fromId: arrival.id, toId: meeting.id, days: 1 }],
  journeys: [{ id: id(306), fromId: start.id, toId: arrival.id, mapId: detailId, fromPlaceId: west.id, toPlaceId: east.id, mode: 'speed', amount: 30 }],
})
