import { randomUUID } from 'node:crypto'
import { ReviewManuscript } from '../src/shared/review-rules.ts'
import { newPlotRecord } from '../src/shared/plot.ts'
import { syncVersion } from '../src/shared/webdav-merge.ts'

export const deposit = '沈砚把青灯交给陆青代管。'
export const use = '沈砚使用了青灯。'
export const returned = '陆青把青灯交还给沈砚。'
export const otherMarker = '禁入_旁书红纹'
export const priorMarker = '禁入_第一卷标记'
export const asideMarker = '禁入_隔卷蓝纹'
export const targetMarker = '准入_第三十章标记'

export async function reviewFixture() {
  const title = '合成·青灯交接', otherTitle = '合成·旁书隔离'
  const [id, priorVolume, middleVolume, targetVolume, actor, custodian, lamp, oldDock, newDock, taboo] =
    Array.from({ length: 10 }, () => randomUUID())
  const chapters = Array.from({ length: 30 }, (_, index) => ({ id: randomUUID(), title: `青灯第${index + 1}章`, body: `青灯旧稿 ${index + 1}` }))
  const [early, aside, late] = [chapters[11], chapters[19], chapters[29]]
  early.body = [deposit, '陆青明确不知道旧印身份。', '来船发生在第三天。', '门规规定，禁止使用青灯。', '沈砚已经身亡。', '青灯还剩一盏。', priorMarker].join('\n')
  aside.body = asideMarker
  late.body = [use, '沈砚仍活着。', '陆青早已知道旧印身份。', '来船发生在第一天。', '沈砚守在旧渡口。',
    '沈砚此刻位于新渡口。', '沈砚目前境界为炼气。', '沈砚当前境界为筑基。', '这次消耗两盏青灯。', targetMarker].join('\n')
  const work = { version: 12, id, title, volumes: [
    { id: priorVolume, title: '代管', chapters: chapters.slice(0, 12) },
    { id: middleVolume, title: '隔卷', chapters: chapters.slice(12, 24) },
    { id: targetVolume, title: '灯火', chapters: chapters.slice(24) },
  ] }
  const index = new ReviewManuscript(work)
  async function source(chapter, quote) {
    const start = chapter.body.indexOf(quote)
    return index.capture(chapter, { start, end: start + quote.length, quote })
  }
  const people = [{ id: actor, name: '沈砚', aliases: [], notes: '' }, { id: custodian, name: '陆青', aliases: ['小陆'], notes: '' }]
  work.characters = { people, occurrences: [] }
  const entries = [[lamp, 'item', '青灯'], [oldDock, 'place', '旧渡口'], [newDock, 'place', '新渡口'], [taboo, 'rule', '涉灯门规']]
    .map(([id, kind, name]) => ({ id, kind, name, aliases: [], description: '' }))
  work.world = { entries, references: [], sources: [{ id: randomUUID(), entryId: taboo,
    evidence: await source(early, '门规规定，禁止使用青灯。') }] }
  const fact = async (field, subjectId, value, chapter, quote, order = 0) => ({ id: randomUUID(), field, subjectId, relatedId: null,
    relationType: null, value, effectiveChapterId: chapter.id, revealChapterId: chapter.id, order, eventId: null, evidence: await source(chapter, quote) })
  work.continuity = [
    await fact('holder', lamp, custodian, early, deposit),
    await fact('life', actor, '死亡', early, '沈砚已经身亡。'),
    await fact('quantity', lamp, 1, early, '青灯还剩一盏。'),
    await fact('location', actor, '旧渡口', late, '沈砚守在旧渡口。'),
    await fact('rank', actor, '炼气', late, '沈砚目前境界为炼气。'),
    await fact('consumption', lamp, 2, late, '这次消耗两盏青灯。', 3),
  ]
  const secret = randomUUID()
  work.secrets = [
    { id: secret, kind: 'secret', title: '旧印身份', answer: '禁入_私人谜底', chapterId: early.id, evidence: null },
    { id: randomUUID(), kind: 'knowledge', secretId: secret, personId: custodian, status: 'unknown',
      text: '', chapterId: early.id, evidence: await source(early, '陆青明确不知道旧印身份。') },
  ]
  work.plot = [{ ...newPlotRecord('event', '来船', randomUUID(), early.id), storyTime: '第三天', storyOrder: 3,
    evidence: await source(early, '来船发生在第三天。') }]
  const other = { version: 1, id: randomUUID(), title: otherTitle, volumes: [{ id: randomUUID(), title: '隔离卷',
    chapters: [{ id: randomUUID(), title: '隔离章', body: otherMarker + '\n' + use }] }] }
  return { work: syncVersion(work).work, other, early, aside, late, actor, custodian, lamp, priorVolume, middleVolume, targetVolume }
}
