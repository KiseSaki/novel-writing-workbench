import { randomUUID } from 'node:crypto'
import { newPlotRecord } from '../src/shared/plot.ts'
import { syncVersion } from '../src/shared/webdav-merge.ts'
import { keyedFields } from '../src/shared/style-profile.ts'
import { bodyDigest } from '../src/main/text-anchor.ts'
import { reviewFixture } from './v2.4-review-fixture.mjs'

export const keepName = '青灯没有交出去'
export const leaveName = '在旧渡口留下青灯'
export const keepText = '沈砚把青灯揣回袖中，独自踏上旧渡船。'
export const leaveText = '沈砚把青灯放在旧渡口的石阶上。'
export const clueText = '沈砚自己提灯照出旧印。'
export const laterText = '沈砚到第三十章才重新点亮青灯。'

export async function sandboxFixture() {
  const data = await reviewFixture()
  const { work, early, late, actor, custodian, lamp } = data
  const event = work.plot[0]
  event.name = '青灯交接'
  event.result = '陆青暂管青灯。'
  event.links = { revealChapterId: late.id, personIds: [actor, custodian].sort(), entryIds: [lamp], placeId: null, sceneId: null }
  const clue = { ...newPlotRecord('clue', '灯影里的旧印', randomUUID(), early.id), planChapterId: late.id,
    effect: '陆青提灯时照出旧印。', authorAnswer: '青灯可以照见旧印。', eventIds: [event.id], evidence: null, relatedEvidence: [] }
  work.plot.push(clue)
  const relation = { id: randomUUID(), field: 'relationship', subjectId: actor, relatedId: custodian, relationType: '信任',
    value: '沈砚信任陆青代管青灯。', effectiveChapterId: early.id, revealChapterId: late.id, order: 0, eventId: event.id, evidence: null }
  work.continuity.push(relation)
  const world = work.world.entries.find(({ id }) => id === lamp)
  world.description = '青灯由陆青代管时仍能照见旧印。'
  work.styleProfile = { samples: [{ chapterId: early.id, title: early.title, revision: 1, bodyHash: bodyDigest(early.body) }],
    fields: keyedFields((key) => ({ text: key === 'viewpoint' ? '限知视角' : '', edited: false })), voices: {} }
  const keys = { body: `${early.id}:body`, later: `${late.id}:body`, event: `${event.id}:result`,
    eventAccount: `${event.id}:account`, clue: `${clue.id}:effect`, clueAnswer: `${clue.id}:authorAnswer`, relation: `${relation.id}:relationship`,
    holder: `${work.continuity.find(({ field }) => field === 'holder').id}:status`, world: `${lamp}:description` }
  return { ...data, work: syncVersion({ ...work, version: 14 }).work, event, clue, relation, world, keys }
}
