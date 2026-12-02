import { createHash, randomUUID } from 'node:crypto'

export const setup = '林舟把铜钥匙塞进北窗的裂缝。'
export const payoff = '林舟从北窗裂缝抽出铜钥匙，打开北门。'
export const revisedFact = '铜钥匙藏在柜台下的铁匣。'
export const repair = '林舟独自收拾北门边的斗篷。'
export const note = '后面保留旧钥匙的位置，林舟另行把它从铁匣移回北窗。'

export function revisionFixture() {
  const id = randomUUID
  const chapters = [
    '林舟独自沿着长街走。',
    `积雪都压在窗棂上。\n${setup}\n一盏油灯灭了。`,
    '林舟与沈砚检查门闩。',
    `檐下风声渐停。\n${repair}\n灯火移向中庭。`,
    '顾澄独自点起灯火。',
    '林舟绕过天井，走进东廊。',
    `风把灯吹得摇晃。\n${payoff}`,
  ].map((body, index) => ({ id: id(), title: index === 3 ? '檐下的斗篷' : `北窗第${index + 1}幕`, body }))
  const [first, source, third, fourth, fifth, sixth, target] = chapters
  const [lin, shen, gu] = ['林舟', '沈砚', '顾澄'].map((name) => ({ id: id(), name, aliases: [], notes: '' }))
  const anchor = ({ id: chapterId, body }, quote) => {
    const start = body.indexOf(quote), end = start + quote.length
    return { chapterId, start, end, quote, before: body.slice(Math.max(0, start - 32), start),
      after: body.slice(end, end + 32), bodyHash: createHash('sha256').update(body).digest('hex'), unique: true }
  }
  const event = { id: id(), kind: 'event', title: '北窗钥匙的去向' }
  const fact = { id: id(), kind: 'fact', eventId: event.id, chapterId: source.id,
    text: '铜钥匙藏在北窗的裂缝。', evidence: anchor(source, setup) }
  const destination = { id: id(), kind: 'destination', name: '合成连载站', startId: first.id }
  const heading = source.title + '\n\n'
  const copy = { id: id(), kind: 'copy', at: 100, text: heading + source.body,
    sections: [{ chapterId: source.id, start: 0, bodyStart: heading.length, end: heading.length + source.body.length }] }
  const fields = { place: '', viewpoint: '', goal: '', conflict: '', outcome: '' }
  const scenes = [[first, first.body, [lin]], [source, setup, [lin]], [third, third.body, [lin, shen]],
    [fourth, repair, [lin]], [fifth, fifth.body, [gu]], [sixth, sixth.body, [lin]], [target, payoff, [lin]]].map(([chapter, quote, people]) =>
    ({ ...fields, id: id(), chapterId: chapter.id, title: chapter.title, characterIds: people.map(({ id }) => id).sort(), evidence: anchor(chapter, quote) }))
  const work = { version: 25, id: id(), title: '北窗钥匙合成稿', volumes: [{ id: id(), title: '北窗卷', chapters }],
    characters: { people: [lin, shen, gu], occurrences: [
      { id: id(), characterId: lin.id, kind: 'appearance', source: 'manual', evidence: anchor(fourth, repair) },
      { id: id(), characterId: shen.id, kind: 'mention', source: 'manual', evidence: anchor(fourth, repair) },
    ] }, world: { entries: [{ id: id(), kind: 'item', name: '铜钥匙', aliases: ['铜匙'], description: '' }], references: [], sources: [] },
    planning: { plan: null, ideas: [], scenes, progress: [] }, publication: [destination, copy,
      { id: id(), kind: 'sent', chapterId: source.id, copyId: copy.id, destinationId: destination.id, at: 120 }],
    testimonies: [event, fact, ...['belief', 'speech'].map((kind, index) => ({ id: id(), kind, eventId: event.id, chapterId: source.id,
      personId: [shen, lin][index].id, text: ['以为铜钥匙已丢失。', '说只留下一把铁钥匙。'][index], evidence: anchor(source, setup) }))],
  }
  return { work, chapters, lin, shen, gu, source, third, fourth, fifth, sixth, target, copy, fact,
    change: { kind: 'scene', source: { chapterId: source.id, start: source.body.indexOf(setup), quote: setup } } }
}
