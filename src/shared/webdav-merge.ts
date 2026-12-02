import { chapterStatusLabels, characterFieldGroups, isUnicodeText, normalizeBody, sceneTextFields, workPlanFields, worldKinds } from './library.ts'
import type { CharacterDetails } from './library'
import type { ChapterVersionSnapshot, DeletedRecord, IdeaSnapshot, OccurrenceSnapshot, PlanningSnapshot, SceneSnapshot, SyncChoices, SyncConflictItem, WorkSnapshot, WorldSnapshot, WritingRecord } from './webdav'
import { plotKinds } from './plot.ts'
import { factKey, itemFields, personFields } from './continuity.ts'
import { reviewActions, reviewDecisionVersion } from './work-review.ts'
import { mergeAutoReports } from './auto-review.ts'
import type { ReviewDecision } from './work-review'
import { knowledgeLabels, secretKinds, secretSlot } from './secret-knowledge.ts'
import type { SecretRecord } from './secret-knowledge'
import { testimonyLabels } from './testimony.ts'
import type { TestimonyRecord } from './testimony'
import { outlineField, readSnapshot, retainsDirectory, sameChapterVersion, snapshotLimit, snapshotVersion, SyncError } from './work-snapshot.ts'
import { keyedFields, styleFields } from './style-profile.ts'
import { sandboxFields, sandboxKey } from './story-sandbox.ts'
import type { SandboxRecord } from './story-sandbox'
import { attachVersion, fixedLabel, newerSeries, pinReference } from './series.ts'
import type { SeriesSnapshot, SharedPin, SharedVersion } from './series'
import { absorbedChapters, resolveAbsorbed } from './chapter-flow.ts'
import type { ChapterFlowRecord } from './chapter-flow'
import { samePublicationIdentity } from './publication.ts'
import type { PublicationRecord } from './publication'
import { mergeFeedback } from './reader-feedback.ts'

type Volume = WorkSnapshot['volumes'][number]
type Chapter = Volume['chapters'][number] & { volumeId: string }
const same = (left: string[], right: string[]) => left.length === right.length && left.every((id, i) => id === right[i])
const items = <T extends { id: string }>(entries: T[]) => new Map(entries.map((entry) => [entry.id, entry]))
const chapters = (work: WorkSnapshot) => items(work.volumes.flatMap((volume) => volume.chapters.map((chapter) => ({ ...chapter, volumeId: volume.id }))))
const union = (left: Map<string, unknown>, right: Map<string, unknown>) => [...new Set([...left.keys(), ...right.keys()])].sort()
const equal = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
const detailLabels = characterFieldGroups.flatMap(({ fields }) => Object.entries(fields)) as [keyof CharacterDetails, string][]
const planLabels = { pitch: '一句话简介', genre: '题材', theme: '主题', synopsis: '梗概', sellingPoints: '核心卖点' }
const sceneLabels = { place: '地点', viewpoint: '视角', goal: '目标', conflict: '冲突', outcome: '结局' }
const describe = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value) ?? ''
const excerpt = ({ quote, before, after, chapterId, start, end, bodyHash }: NonNullable<Exclude<OccurrenceSnapshot, { deleted: true }>['evidence']>) =>
  `${before}【${quote}】${after}\n章 ID ${chapterId} · 选区 ${start}–${end}${bodyHash ? `\n正文摘要 ${bodyHash}` : ''}`

export const missingDirectory = '作品目录缺少共同底稿里的卷或章。已暂停同步，保留两端稿件。'

function additions(order: string[], local: string[], remote: string[], wanted: Set<string>, preferred: 'local' | 'remote',
  arrivals?: Set<string>) {
  const anchors = new Map(order.map((id, index) => [id, index + 1]))
  const sides = { local, remote }
  const authoritativeIds = new Set(sides[preferred])
  const slots = new Map<string, number>()
  for (const side of [preferred, preferred === 'local' ? 'remote' : 'local'] as const) {
    if (arrivals?.size) {
      // 跨卷界面以后一章或卷末为插入位置；另一端重排旧章时沿用这个位置。
      let before = order.length
      for (let i = sides[side].length - 1; i >= 0; i--) {
        const id = sides[side][i]
        const anchor = anchors.get(id)
        if (anchor !== undefined) before = anchor - 1
        else if (arrivals.has(id) && !slots.has(id)) slots.set(id, before)
      }
    }
    let slot = 0
    for (const id of sides[side]) {
      if (anchors.has(id)) slot = anchors.get(id)!
      else if (wanted.has(id) && !slots.has(id)) slots.set(id, slot)
    }
  }
  for (const id of wanted) if (!anchors.has(id) && !slots.has(id)) slots.set(id, order.length)

  const edges = new Map<string, Set<string>>()
  const counts = new Map<string, number>()
  function attach(source: string[], authoritative: boolean) {
    let last: string | undefined
    for (const id of source) {
      if (!wanted.has(id)) continue
      const slot = slots.get(id)
      if (slot !== undefined && last !== undefined && slots.get(last) === slot) {
        const links = edges.get(last) ?? new Set<string>()
        // 选择一侧的顺序时，另一侧仍可约束独有项；共有项之间采用所选侧的次序。
        if ((authoritative || !authoritativeIds.has(last) || !authoritativeIds.has(id)) && !links.has(id)) {
          links.add(id)
          edges.set(last, links)
          counts.set(id, (counts.get(id) ?? 0) + 1)
        }
      }
      last = id
    }
  }
  attach(sides[preferred], true)
  attach(sides[preferred === 'local' ? 'remote' : 'local'], false)
  const groups = new Map<number, string[]>()
  for (const [id, slot] of slots) {
    const group = groups.get(slot) ?? []
    group.push(id)
    groups.set(slot, group)
  }
  let cyclic = false
  function sorted(slot: number) {
    const remaining = new Set(groups.get(slot))
    const result: string[] = []
    const ready: string[] = []
    // 用最小堆在可并列的新增项之间按 UUID 取序，保留各端已有的插入次序。
    function enqueue(id: string) {
      let index = ready.length
      while (index > 0) {
        const parent = Math.floor((index - 1) / 2)
        if (ready[parent] <= id) break
        ready[index] = ready[parent]
        index = parent
      }
      ready[index] = id
    }
    function take() {
      const first = ready[0]
      const last = ready.pop()!
      let index = 0
      while (index * 2 + 1 < ready.length) {
        const left = index * 2 + 1
        const child = left + 1 < ready.length && ready[left + 1] < ready[left] ? left + 1 : left
        if (ready[child] >= last) break
        ready[index] = ready[child]
        index = child
      }
      if (ready.length) ready[index] = last
      return first
    }
    for (const id of remaining) if (!counts.get(id)) enqueue(id)
    while (ready.length) {
      const first = take()
      remaining.delete(first)
      result.push(first)
      for (const id of edges.get(first) ?? []) {
        const count = counts.get(id)! - 1
        counts.set(id, count)
        if (count === 0) enqueue(id)
      }
    }
    if (remaining.size) {
      cyclic = true
      for (const id of sides[preferred]) if (remaining.delete(id)) result.push(id)
      for (const id of [...remaining].sort()) result.push(id)
    }
    return result
  }
  const sequence = sorted(0)
  for (const [i, id] of order.entries()) {
    sequence.push(id)
    for (const added of sorted(i + 1)) sequence.push(added)
  }
  return { sequence, cyclic, slots }
}

export function mergeWork(base: WorkSnapshot | undefined, local: WorkSnapshot, remote: WorkSnapshot, choices?: SyncChoices,
  pending?: WorkSnapshot) {
  if (base && (!retainsDirectory(base, local) || !retainsDirectory(base, remote))) return { paused: missingDirectory } as const
  // 已留存版本不可修改。旧格式缺少历史字段时，仍保留共同稿和上次发送的版本。
  const history = new Map<string, ChapterVersionSnapshot>()
  const chapterFlow = new Map<string, ChapterFlowRecord>()
  const publicationIdentity = new Map<string, PublicationRecord>()
  const blindReading = new Map<string, NonNullable<WorkSnapshot['blindReading']>[number]>()
  const explanations = new Map<string, NonNullable<WorkSnapshot['revisionExplanations']>[number]>()
  for (const snapshot of [base, local, remote, pending]) for (const record of snapshot?.revisionExplanations ?? []) {
    const known = explanations.get(record.id)
    if (known && !equal(known, record)) return { paused: '同一条改稿解释的内容不同。已暂停同步，保留两端稿件。' } as const
    explanations.set(record.id, record)
  }
  for (const snapshot of [base, local, remote, pending]) for (const round of snapshot?.blindReading ?? []) {
    const known = blindReading.get(round.id)
    if (known && !equal(known, round)) {
      return { paused: '同一固定问题的判断内容不同。已保留两端稿件。' } as const
    }
    blindReading.set(round.id, round)
  }
  for (const snapshot of [base, local, remote, pending]) for (const record of snapshot?.publication ?? []) {
    const known = publicationIdentity.get(record.id)
    if (known && !samePublicationIdentity(known, record)) {
      return { paused: '同一发稿记录 ID 对应不同原稿或章节。已暂停同步，保留两端稿件。' } as const
    }
    publicationIdentity.set(record.id, record)
  }
  const structuralConflict = '两端的拆章或并章与独立改稿重叠。同步已暂停，两个版本可在保留稿中查看。'
  for (const snapshot of [base, local, remote, pending]) {
    for (const version of snapshot?.history ?? []) {
      const known = history.get(version.id)
      if (known && !sameChapterVersion(known, version)) {
        return { paused: '同一历史版本 ID 对应不同内容。已暂停同步，保留两端稿件。' } as const
      }
      history.set(version.id, version)
    }
  }
  for (const snapshot of [base, local, remote, pending]) for (const record of snapshot?.chapterFlow ?? []) {
    const previous = chapterFlow.get(record.id)
    if (previous && !equal(previous, record)) return { paused: structuralConflict } as const
    chapterFlow.set(record.id, record)
  }
  const structures = [...chapterFlow.values()].filter((record) => record.kind !== 'save')
  const absorbed = absorbedChapters(structures)
  if (absorbed.size !== structures.filter(({ kind }) => kind === 'merge').length ||
      structures.some(({ right }) => absorbed.has(resolveAbsorbed(right, absorbed)))) return { paused: structuralConflict } as const
  const cutEdges = new Map<string, Set<string>>()
  for (const record of structures) {
    const [before, after] = record.kind === 'split' ? [record.left, record.right] : [record.right, record.left]
    const targets = cutEdges.get(before) ?? new Set<string>()
    targets.add(after)
    cutEdges.set(before, targets)
  }
  function canMoveSource(before: string, after: string) {
    const found = new Set([before])
    for (const id of found) for (const target of cutEdges.get(id) ?? []) found.add(target)
    return found.has(after)
  }
  const baseFlow = items(base?.chapterFlow ?? [])
  for (const [sender, receiver] of [[local, remote], [remote, local]] as const) {
    const received = items(receiver.chapterFlow ?? [])
    const receiverChapters = chapters(receiver)
    const common = base && chapters(base)
    const senderChapters = chapters(sender)
    for (const record of sender.chapterFlow ?? []) {
      if (record.kind === 'save' || baseFlow.has(record.id) || received.has(record.id)) continue
      if (record.kind === 'merge' && [record.left, record.right].some((id) => receiverChapters.has(id) &&
          !equal(receiverChapters.get(id), common?.get(id) ?? senderChapters.get(id)))) return { paused: structuralConflict } as const
      if (record.kind === 'split' && receiverChapters.has(record.left) &&
          !equal(receiverChapters.get(record.left), common?.get(record.left) ?? senderChapters.get(record.left))) return { paused: structuralConflict } as const
    }
  }
  const writing = new Map<string, WritingRecord>()
  for (const snapshot of [base, local, remote, pending]) {
    for (const record of snapshot?.writing?.records ?? []) {
      const known = writing.get(record.id)
      if (known && (known.date !== record.date || known.words !== record.words)) {
        return { paused: '同一写作记录 ID 对应不同日期或字数。已暂停同步，保留两端稿件。' } as const
      }
      writing.set(record.id, record)
    }
  }
  const conflicts: SyncConflictItem[] = []
  const missing: string[] = []

  function pick(item: SyncConflictItem) {
    conflicts.push(item)
    const choice = choices && Object.hasOwn(choices, item.id) ? choices[item.id] : undefined
    if (choice?.side === 'local' || choice?.side === 'remote') return choice.side
    if (choice?.side === 'manual' && (item.kind === 'body' || item.kind === 'outline') && typeof choice.body === 'string' &&
      isUnicodeText(choice.body) && !choice.body.includes('\0')) return normalizeBody(choice.body)
    missing.push(item.id)
    return undefined
  }

  function field(id: string, label: string, title: string, base: string | undefined, local: string | undefined,
    remote: string | undefined, kind: SyncConflictItem['kind'] = 'text', sent?: string) {
    if (local === undefined) return remote!
    if (remote === undefined || local === remote) return local
    // 待确认稿改过这项时，一端等于旧值也可能是作者主动改回的结果。
    if (sent === undefined || sent === base) {
      if (remote === base) return local
      if (local === base) return remote
    }
    const choice = pick({ id, field: label, title, kind, base: base ?? '', local, remote, pending: sent })
    const manual = choices?.[id]?.side === 'manual'
    return choice === undefined ? local : manual ? choice : choice === 'remote' ? remote : local
  }

  function outline(id: string, label: string, title: string, original?: { outline?: string }, left?: { outline?: string },
    right?: { outline?: string }, sent?: { outline?: string }) {
    // 旧快照没有大纲字段。只有显式的空文本才表示作者清空了大纲。
    const base = original?.outline
    return outlineField(left?.outline === undefined || right?.outline === undefined
      ? left?.outline ?? right?.outline ?? base ?? sent?.outline
      : field(id, label, title, base, left.outline, right.outline, 'outline', sent?.outline))
  }

  function sequence(id: string, label: string, title: string, base: string[], local: string[], remote: string[], names: Map<string, string>,
    sent?: string[], arrivals?: Set<string>) {
    const wanted = new Set(names.keys())
    const left = new Set(local)
    const right = new Set(remote)
    const anchors = new Set(base.filter((id) => wanted.has(id) && left.has(id) && right.has(id)))
    const common = base.filter((id) => anchors.has(id))
    const localOrder = local.filter((id) => anchors.has(id))
    const remoteOrder = remote.filter((id) => anchors.has(id))
    const localChanged = !same(localOrder, common)
    const remoteChanged = !same(remoteOrder, common)
    const localOption = additions(localOrder, local, remote, wanted, 'local', arrivals)
    const remoteOption = additions(remoteOrder, local, remote, wanted, 'remote', arrivals)
    const disagree = localChanged && remoteChanged && !same(localOrder, remoteOrder)
    const sharedOrder = (order: string[]) => order.filter((id) => wanted.has(id) && left.has(id) && right.has(id))
    const sharedDisagree = same(localOrder, remoteOrder) && !same(sharedOrder(local), sharedOrder(remote))
    const sharedArrivals = local.filter((id) => right.has(id) && arrivals?.has(id))
    const arrivalDisagree = sharedArrivals.length > 0 && (
      !same(sharedArrivals, remote.filter((id) => left.has(id) && arrivals?.has(id))) ||
      sharedArrivals.some((id) => localOrder[localOption.slots.get(id)!] !== remoteOrder[remoteOption.slots.get(id)!])
    )
    const uncertainOrder = sent && !same(sharedOrder(base), sharedOrder(sent)) && !same(sharedOrder(local), sharedOrder(remote))
    if (!disagree && !sharedDisagree && !arrivalDisagree && !uncertainOrder && !localOption.cyclic && !remoteOption.cyclic) {
      return remoteChanged ? remoteOption.sequence : localOption.sequence
    }
    const counts = new Map<string, number>()
    for (const name of names.values()) counts.set(name, (counts.get(name) ?? 0) + 1)
    const describe = (order: string[]) => order.map((id, index) => {
      const name = names.get(id)
      return `${index + 1}. ${name ?? id}${name && counts.get(name)! > 1 ? ` · ${id}` : ''}`
    }).join('\n')
    return pick({ id, field: label, title, kind: 'order', base: describe(base), local: describe(localOption.sequence),
      remote: describe(remoteOption.sequence), pending: sent && describe(sent) }) === 'remote' ? remoteOption.sequence : localOption.sequence
  }

  const title = field('work:title', '作品名称', base?.title ?? local.title, base?.title, local.title, remote.title, 'text', pending?.title)
  const baseVolumes = items(base?.volumes ?? []), localVolumes = items(local.volumes), remoteVolumes = items(remote.volumes)
  const originalChapters = base ? chapters(base) : new Map<string, Chapter>()
  const localChapters = chapters(local), remoteChapters = chapters(remote)
  const pendingVolumes = pending && items(pending.volumes)
  const pendingChapters = pending && chapters(pending)
  const volumes = new Map<string, Volume>()
  const byVolume = new Map<string, Map<string, Chapter>>()
  for (const id of union(localVolumes, remoteVolumes)) {
    const original = baseVolumes.get(id), left = localVolumes.get(id), right = remoteVolumes.get(id)
    if (originalChapters.has(id) || localChapters.has(id) || remoteChapters.has(id)) {
      return { paused: '两端把同一 UUID 用作了不同目录项。已暂停同步，保留两端稿件。' } as const
    }
    const name = left?.title ?? right!.title
    const sent = pendingVolumes?.get(id)
    volumes.set(id, { id, title: field(`volume:${id}:title`, '卷名', name, original?.title,
      left?.title, right?.title, 'text', sent?.title),
      ...outline(`volume:${id}:outline`, '卷纲', name, original, left, right, sent), chapters: [] })
    byVolume.set(id, new Map())
  }
  for (const id of union(localChapters, remoteChapters)) {
    const original = originalChapters.get(id), left = localChapters.get(id), right = remoteChapters.get(id)
    const name = left?.title ?? right!.title
    const prefix = `chapter:${id}`
    const sent = pendingChapters?.get(id)
    let volumeId = left?.volumeId ?? right!.volumeId
    if (left && right && left.volumeId !== right.volumeId) {
      const uncertainMove = sent && sent.volumeId !== original?.volumeId
      if (!uncertainMove && left.volumeId === original?.volumeId) volumeId = right.volumeId
      else if ((uncertainMove || right.volumeId !== original?.volumeId) && pick({ id: `${prefix}:volume`, field: '所属卷', title: name, kind: 'text',
        base: original ? baseVolumes.get(original.volumeId)!.title : '', local: localVolumes.get(left.volumeId)!.title,
        remote: remoteVolumes.get(right.volumeId)!.title, pending: sent && pendingVolumes?.get(sent.volumeId)?.title }) === 'remote') {
        volumeId = right.volumeId
      }
    }
    byVolume.get(volumeId)!.set(id, { id, volumeId,
      title: field(`${prefix}:title`, '章名', name, original?.title, left?.title, right?.title, 'text', sent?.title),
      body: field(`${prefix}:body`, '正文', name, original?.body, left?.body, right?.body, 'body', sent?.body),
      ...outline(`${prefix}:outline`, '章纲', name, original, left, right, sent),
    })
  }
  const keys = (volume?: Volume) => volume?.chapters.map(({ id }) => id) ?? []
  for (const [id, volume] of volumes) {
    const entries = byVolume.get(id)!
    const arrivals = new Set([...entries.keys()].filter((chapterId) => {
      const previous = originalChapters.get(chapterId)
      return previous && previous.volumeId !== id
    }))
    const order = sequence(`volume:${id}:order`, '章节顺序', volume.title, keys(baseVolumes.get(id)), keys(localVolumes.get(id)),
      keys(remoteVolumes.get(id)), new Map([...entries].map(([id, { title }]) => [id, title])),
      pendingVolumes?.has(id) ? keys(pendingVolumes.get(id)) : undefined, arrivals)
    volume.chapters = order.map((id) => {
      const { title, body, outline } = entries.get(id)!
      return { id, title, body, ...outlineField(outline) }
    })
  }
  const order = sequence('work:order', '卷顺序', title, [...baseVolumes.keys()], [...localVolumes.keys()], [...remoteVolumes.keys()],
    new Map([...volumes].map(([id, { title }]) => [id, title])), pendingVolumes && [...pendingVolumes.keys()])

  function data<T>(id: string, field: string, title: string, original: T | undefined, left: T | undefined, right: T | undefined,
    sent: T | undefined, format: (value: T) => string = describe): T | undefined {
    if (left === undefined || right === undefined) return left ?? right ?? original
    if (equal(left, right)) return left
    if (sent === undefined || equal(original, sent)) {
      if (equal(left, original)) return right
      if (equal(right, original)) return left
    }
    return pick({ id, field, title, kind: 'text', base: original === undefined ? '' : format(original),
      local: format(left), remote: format(right), pending: sent === undefined ? undefined : format(sent) }) === 'remote' ? right : left
  }

  const knownPeople = items(base?.characters?.people ?? [])
  const leftPeople = items(local.characters?.people ?? []), rightPeople = items(remote.characters?.people ?? [])
  const sentPeople = items(pending?.characters?.people ?? [])
  const people = [...new Set([...knownPeople.keys(), ...union(leftPeople, rightPeople)])].sort().map((id) => {
    const original = knownPeople.get(id), left = leftPeople.get(id), right = rightPeople.get(id), sent = sentPeople.get(id)
    if (!left || !right) return (left ?? right ?? original)!
    const title = original?.name ?? left.name
    const prefix = `character:${id}`
    const name = data(`${prefix}:name`, '本名', title, original?.name, left.name, right.name, sent?.name)!
    const aliases = data(`${prefix}:aliases`, '别名', title, original?.aliases, left.aliases, right.aliases, sent?.aliases,
      (values) => values.join('、'))!
    const notes = data(`${prefix}:notes`, '作者设定', title, original?.notes, left.notes, right.notes, sent?.notes)!
    let details = left.details ?? right.details ?? original?.details
    if (left.details && right.details) {
      details = {}
      for (const [key, label] of detailLabels) {
        const value = data(`${prefix}:${key}`, label, title, original?.details?.[key] ?? '',
          left.details[key] ?? '', right.details[key] ?? '', sent?.details && (sent.details[key] ?? ''))
        if (value) details[key] = value
      }
    }
    return { id, name, aliases, notes, ...(details ? { details } : {}) }
  })
  const peopleById = items(people)
  const knownRecords = items(base?.characters?.occurrences ?? [])
  const leftRecords = items(local.characters?.occurrences ?? []), rightRecords = items(remote.characters?.occurrences ?? [])
  const sentRecords = items(pending?.characters?.occurrences ?? [])
  const person = (id: string) => `${peopleById.get(id)?.name ?? '人物'} · ${id}`
  const kindLabel = (kind: 'mention' | 'appearance') => kind === 'mention' ? '提及' : '出场'
  const occurrences = [...new Set([...knownRecords.keys(), ...union(leftRecords, rightRecords)])].sort().map((id): OccurrenceSnapshot => {
    const original = knownRecords.get(id), left = leftRecords.get(id), right = rightRecords.get(id), sent = sentRecords.get(id)
    if (!left || !right) return (left ?? right ?? original)!
    if ('deleted' in left && 'deleted' in right) return left
    const title = 'deleted' in left ? person(right && 'characterId' in right ? right.characterId : id) : person(left.characterId)
    const prefix = `occurrence:${id}`
    if ('deleted' in left || 'deleted' in right || (original && 'deleted' in original) || (sent && 'deleted' in sent)) {
      return data(prefix, '人物记录', title, original, left, right, sent, (record) => 'deleted' in record ? '已解除归属'
        : `${person(record.characterId)} · ${kindLabel(record.kind)}\n${excerpt(record.evidence)}`)!
    }
    return { id,
      characterId: data(`${prefix}:person`, '记录归属', title, original?.characterId, left.characterId, right.characterId, sent?.characterId, person)!,
      kind: data(`${prefix}:kind`, '记录分类', title, original?.kind, left.kind, right.kind, sent?.kind, kindLabel)!,
      source: data(`${prefix}:source`, '记录来源', title, original?.source, left.source, right.source, sent?.source)!,
      evidence: data(`${prefix}:evidence`, '原文出处', title, original?.evidence, left.evidence, right.evidence, sent?.evidence, excerpt)!,
    }
  })
  function worldRecords<T extends { id: string }>(field: keyof WorldSnapshot,
    read: (world: WorldSnapshot) => T[], combine: (id: string, base: T | undefined, left: T, right: T, sent: T | undefined) => T) {
    const indexed = (work?: WorkSnapshot) => items(work?.world ? read(work.world) : [])
    const original = indexed(base), left = indexed(local), right = indexed(remote), sent = indexed(pending)
    // 缺失是旧快照或未同步的条目。只有显式删除标记参与删除裁决。
    return [...new Set([...original.keys(), ...left.keys(), ...right.keys()])].sort().map((id) => {
      const from = left.get(id), to = right.get(id)
      return from && to ? combine(`world:${field}:${id}`, original.get(id), from, to, sent.get(id)) : (from ?? to ?? original.get(id))!
    })
  }
  const entries = worldRecords('entries', (world) => world.entries, (id, original, left, right, sent) => {
    const title = `${original?.name ?? left.name} · ${left.id}`
    return { id: left.id,
      kind: data(`${id}:kind`, '设定类别', title, original?.kind, left.kind, right.kind, sent?.kind, (key) => worldKinds[key])!,
      name: data(`${id}:name`, '设定名称', title, original?.name, left.name, right.name, sent?.name)!,
      aliases: data(`${id}:aliases`, '设定别名', title, original?.aliases, left.aliases, right.aliases, sent?.aliases, (list) => list.join('、'))!,
      description: data(`${id}:description`, '设定描述', title, original?.description, left.description, right.description, sent?.description)!,
    }
  })
  const entryById = items(entries)
  const entryName = (id: string) => `${entryById.get(id)?.name ?? '设定'} · ${id}`
  const live = <T extends { id: string }>(...records: (T | DeletedRecord | undefined)[]) =>
    records.find((record): record is T => !!record && !('deleted' in record))
  const references = worldRecords('references', (world) => world.references, (id, original, left, right, sent) => {
    const record = live(original, left, right)
    return data(id, '设定引用', record && 'fromId' in record ? entryName(record.fromId) : '设定引用', original, left, right, sent,
      (value) => 'deleted' in value ? '已移除引用' : `${entryName(value.fromId)}\n${value.label} → ${value.to.kind === 'entry' ? entryName(value.to.id) : person(value.to.id)}`)!
  })
  const sources = worldRecords('sources', (world) => world.sources, (id, original, left, right, sent) => {
    const record = live(original, left, right)
    return data(id, '设定出处', record && 'entryId' in record ? entryName(record.entryId) : '设定出处', original, left, right, sent,
      (value) => 'deleted' in value ? '已移除出处' : `${entryName(value.entryId)}\n${excerpt(value.evidence)}`)!
  })
  const originalSummaries = items(base?.summaries ?? [])
  const localSummaries = items(local.summaries ?? [])
  const remoteSummaries = items(remote.summaries ?? [])
  const pendingSummaries = items(pending?.summaries ?? [])
  const summaries = [...new Set([...originalSummaries.keys(), ...localSummaries.keys(), ...remoteSummaries.keys()])].sort().map((id) => {
    const original = originalSummaries.get(id), left = localSummaries.get(id), right = remoteSummaries.get(id)
    return left && right ? data(`summary:${id}`, '章节摘要', title, original, left, right, pendingSummaries.get(id),
      (value) => `${value.text}\n${excerpt(value.evidence)}`)! : (left ?? right ?? original)!
  })
  const mergedVolumes = order.map((id) => volumes.get(id)!)
  const planningSides = [base?.planning, local.planning, remote.planning, pending?.planning] as const
  const [originalPlan, leftPlan, rightPlan, sentPlan] = planningSides.map((section) => section?.plan ?? undefined)
  const plan = leftPlan && rightPlan ? Object.fromEntries(workPlanFields.map((key) => [key,
    field(`plan:${key}`, planLabels[key], title, originalPlan?.[key], leftPlan[key], rightPlan[key], 'outline', sentPlan?.[key]),
  ])) as NonNullable<PlanningSnapshot['plan']> : leftPlan ?? rightPlan ?? originalPlan ?? sentPlan ?? null

  function records<T extends { id: string }>(select: (planning: PlanningSnapshot) => T[],
    combine: (original: T | undefined, left: T, right: T, sent: T | undefined) => T) {
    const [base, local, remote, pending] = planningSides.map((side) => items(side ? select(side) : []))
    return [...new Set([...base.keys(), ...local.keys(), ...remote.keys(), ...pending.keys()])].sort().map((id) => {
      const left = local.get(id), right = remote.get(id)
      return left && right ? combine(base.get(id), left, right, pending.get(id)) : (left ?? right ?? base.get(id) ?? pending.get(id))!
    })
  }
  const assignment = ({ chapterId, characterId }: Exclude<IdeaSnapshot, DeletedRecord>) => ({ chapterId, characterId })
  const describeAssignment = ({ chapterId, characterId }: ReturnType<typeof assignment>) =>
    `章：${chapterId ? `${localChapters.get(chapterId)?.title ?? remoteChapters.get(chapterId)?.title ?? ''} · ${chapterId}` : '未指定'}\n人物：${characterId ? person(characterId) : '未指定'}`
  const ideas = records((planning) => planning.ideas, (original, left, right, sent) => {
    const id = left.id
    if ('deleted' in left || 'deleted' in right) {
      if ('deleted' in left && 'deleted' in right) return left
      return data(`idea:${id}`, '灵感归属', ('deleted' in left ? !('deleted' in right) && right.body : left.body) || title,
        original, left, right, sent, (item) => 'deleted' in item ? '已从本作品移出' : `${item.body}\n${describeAssignment(assignment(item))}`)!
    }
    const first = original && !('deleted' in original) ? original : undefined
    const last = sent && !('deleted' in sent) ? sent : undefined
    const name = first?.body ?? left.body
    return { id, body: field(`idea:${id}:body`, '灵感原记', name, first?.body, left.body, right.body, 'text', last?.body),
      ...data(`idea:${id}:owner`, '灵感归属', name, first && assignment(first), assignment(left), assignment(right),
        last && assignment(last), describeAssignment)!, createdAt: Math.min(left.createdAt, right.createdAt) }
  })
  let movedScene = false
  const sceneRecords = records((planning) => planning.scenes, (original, left, right, sent): SceneSnapshot => {
    if ([original, right, sent].some((scene) => scene && !canMoveSource(scene.chapterId, left.chapterId) &&
      !canMoveSource(left.chapterId, scene.chapterId))) movedScene = true
    const prefix = `scene:${left.id}`
    const name = original?.title ?? left.title
    const evidence = data(`${prefix}:source`, '场景原文', name, original?.evidence, left.evidence, right.evidence,
      sent?.evidence, (value) => value ? excerpt(value) : '未关联原文')!
    return { id: left.id, chapterId: evidence?.chapterId ?? left.chapterId,
      title: field(`${prefix}:title`, '场景标题', name, original?.title, left.title, right.title, 'text', sent?.title),
      ...Object.fromEntries(sceneTextFields.map((key) => [key,
        field(`${prefix}:${key}`, sceneLabels[key], name, original?.[key], left[key], right[key], 'outline', sent?.[key]),
      ])) as Pick<SceneSnapshot, typeof sceneTextFields[number]>,
      characterIds: data(`${prefix}:cast`, '场景人物', name, original?.characterIds, left.characterIds, right.characterIds,
        sent?.characterIds, (ids) => ids.map(person).join('\n'))!,
      evidence,
    }
  })
  if (movedScene) return { paused: '同一场景 ID 对应不同章节。已暂停同步，保留两端稿件。' } as const
  function byChapter(scenes: SceneSnapshot[]) {
    const result = new Map<string, SceneSnapshot[]>()
    for (const scene of scenes) {
      const list = result.get(scene.chapterId) ?? []
      list.push(scene)
      result.set(scene.chapterId, list)
    }
    return result
  }
  const [originalScenes, leftScenes, rightScenes, sentScenes, scenesByChapter] =
    [...planningSides.map((planning) => byChapter(planning?.scenes ?? [])), byChapter(sceneRecords)]
  const scenes = mergedVolumes.flatMap((volume) => volume.chapters.flatMap((chapter) => {
    const known = items(scenesByChapter.get(chapter.id) ?? [])
    if (!known.size) return []
    const ids = (group: Map<string, SceneSnapshot[]>) => group.get(chapter.id)?.map(({ id }) => id) ?? []
    return sequence(`scene:${chapter.id}:order`, '场景顺序', chapter.title, ids(originalScenes), ids(leftScenes), ids(rightScenes),
      new Map([...known].map(([id, scene]) => [id, scene.title])), sentScenes.has(chapter.id) ? ids(sentScenes) : undefined).map((id) => known.get(id)!)
  }))
  const status = records((planning) => planning.progress.map((item) => ({ ...item, id: item.chapterId })), (original, left, right, sent) => ({
    ...left, status: data(`progress:${left.id}`, '章节写作状态', localChapters.get(left.id)?.title ?? remoteChapters.get(left.id)?.title ?? title,
      original?.status ?? 'draft', left.status, right.status, sent?.status, (value) => chapterStatusLabels[value])!,
  }))
  const progress = status.map(({ chapterId, status }) => ({ chapterId, status }))
  function goal(key: 'dailyWords' | 'finishWords', label: string) {
    const left = local.writing?.goals?.[key], right = remote.writing?.goals?.[key]
    const original = base ? base.writing?.goals?.[key] ?? null : undefined
    const sent = pending?.writing?.goals?.[key]
    if (left === undefined) return right !== undefined ? right : original !== undefined ? original : sent ?? null
    if (right === undefined) return left
    return data(`writing:${key}`, label, title, original, left, right, sent,
      (value) => value === null ? '未设置' : `${value} 字`) ?? null
  }
  // 快照缺少目标代表没有携带设定，显式 null 才表示清除。
  const goals = [base, local, remote, pending].some((work) => work?.writing?.goals)
    ? { dailyWords: goal('dailyWords', '每日写作目标'), finishWords: goal('finishWords', '预计完结字数') }
    : undefined
  const localPlot = items(local.plot ?? []), remotePlot = items(remote.plot ?? [])
  const basePlot = items(base?.plot ?? []), pendingPlot = items(pending?.plot ?? [])
  const plot = union(localPlot, remotePlot).map((id) => {
    const left = localPlot.get(id), right = remotePlot.get(id)
    const item = left ?? right!
    if (left && right && left.kind !== right.kind) throw new SyncError('两端同一剧情 ID 的类别不同，已保留原稿。')
    return data(`plot:${id}`, plotKinds[item.kind], item.name, basePlot.get(id), left, right, pendingPlot.get(id))!
  })
  const localFacts = items(local.continuity ?? []), remoteFacts = items(remote.continuity ?? [])
  const baseFacts = items(base?.continuity ?? []), pendingFacts = items(pending?.continuity ?? [])
  const factLabels = { ...itemFields, ...personFields, relationship: '人物关系', question: '未解问题' }
  type Fact = NonNullable<WorkSnapshot['continuity']>[number]
  const factSlot = (fact: Fact) => JSON.stringify([factKey(fact), fact.effectiveChapterId, fact.order])
  const sourceSlot = (fact: Fact) => {
    const source = fact.evidence
    if (!source?.bodyHash || source.chapterId !== fact.revealChapterId) return
    return JSON.stringify([factKey(fact), fact.effectiveChapterId, source.chapterId, source.bodyHash,
      source.start, source.end, source.quote, source.before, source.after])
  }
  const localNew = [...localFacts.values()].filter((fact) => !baseFacts.has(fact.id) && !remoteFacts.has(fact.id))
  const remoteNew = [...remoteFacts.values()].filter((fact) => !baseFacts.has(fact.id) && !localFacts.has(fact.id))
  const collision = new Set<string>()
  const resolvedSlots: NonNullable<WorkSnapshot['continuity']> = []
  function matchNewFacts(keyOf: (fact: Fact) => string | undefined, bySource: boolean) {
    const slots = (facts: Fact[]) => {
      const result = new Map<string, Fact[]>()
      for (const fact of facts) {
        const key = keyOf(fact)
        if (key === undefined || collision.has(fact.id)) continue
        const group = result.get(key)
        if (group) group.push(fact)
        else result.set(key, [fact])
      }
      return result
    }
    const remoteSlots = slots(remoteNew)
    for (const [slot, left] of slots(localNew)) {
      const right = remoteSlots.get(slot)
      if (!right) continue
      const candidates = [...left, ...right]
      // 优先按原文匹配。顺序相同而明确出处不同的变化分别保留。
      if (!bySource && new Set(candidates.map(sourceSlot).filter(Boolean)).size > 1) continue
      const identity = candidates.map(({ id }) => id).sort()
      for (const id of identity) collision.add(id)
      const { field, subjectId } = left[0]
      const subject = people.find((item) => item.id === subjectId) ?? entries.find((item) => item.id === subjectId)
      const comparable = (records: Fact[]) => records.map(({ id: _id, order, ...fact }) => bySource ? fact : { ...fact, order })
      const selected = equal(comparable(left), comparable(right)) ? left.some(({ id }) => id === identity[0]) ? 'local' : 'remote' : pick({
        id: `continuity-slot:${identity.join(':')}`, field: factLabels[field], title: subject?.name ?? title, kind: 'text',
        base: '', local: JSON.stringify(left, null, 2), remote: JSON.stringify(right, null, 2),
      })
      resolvedSlots.push(...(selected === 'remote' ? right : left))
    }
  }
  matchNewFacts(sourceSlot, true)
  matchNewFacts(factSlot, false)
  const continuity = union(localFacts, remoteFacts).filter((id) => !collision.has(id)).map((id) => {
    const left = localFacts.get(id), right = remoteFacts.get(id)
    const fact = left ?? right!
    const subject = people.find((item) => item.id === fact.subjectId) ?? entries.find((item) => item.id === fact.subjectId)
    return data(`continuity:${id}`, factLabels[fact.field], subject?.name ?? title,
      baseFacts.get(id), left, right, pendingFacts.get(id))!
  }).concat(resolvedSlots).sort((a, b) => a.id < b.id ? -1 : a.id === b.id ? 0 : 1)
  const secretIds = new Map<string, string>()
  const secretSlots = (work?: WorkSnapshot) => new Map((work?.secrets ?? []).map((record) => {
    const slot = secretSlot(record)
    if (secretIds.has(record.id) && secretIds.get(record.id) !== slot) {
      throw new SyncError('同一知情记录 ID 对应不同登记项。已暂停同步，保留两端稿件。')
    }
    secretIds.set(record.id, slot)
    return [slot, record]
  }))
  const localSecrets = secretSlots(local), remoteSecrets = secretSlots(remote)
  const baseSecrets = secretSlots(base), pendingSecrets = secretSlots(pending)
  const chapterNames = new Map(mergedVolumes.flatMap(({ chapters }) => chapters.map(({ id, title }) => [id, title])))
  const content = ({ id: _id, ...record }: SecretRecord) => record
  const formatSecret = (record: SecretRecord) => {
    const chapter = chapterNames.get(record.chapterId) ?? record.chapterId
    const value = record.kind === 'secret' ? [record.title, record.answer] :
      record.kind === 'reveal' ? [record.text] : [knowledgeLabels[record.status], record.text]
    return [chapter, ...value, record.evidence ? excerpt(record.evidence) : ''].filter(Boolean).join('\n')
  }
  const secrets = union(localSecrets, remoteSecrets).map((slot) => {
    const left = localSecrets.get(slot), right = remoteSecrets.get(slot)
    const original = baseSecrets.get(slot), sent = pendingSecrets.get(slot)
    const record = left ?? right!
    if (!original && !sent && left && right && equal(content(left), content(right))) {
      return left.id < right.id ? left : right
    }
    const secret = record.kind === 'secret' ? record : localSecrets.get(record.secretId) ?? remoteSecrets.get(record.secretId)
    const name = secret?.kind === 'secret' ? secret.title : title
    const person = record.kind === 'knowledge' ? people.find(({ id }) => id === record.personId)?.name : undefined
    return data(`secret:${slot}`, secretKinds[record.kind], person ? `${name} · ${person}` : name,
      original, left, right, sent, formatSecret)!
  }).sort((a, b) => a.id < b.id ? -1 : 1)
  const baseTestimonies = items(base?.testimonies ?? []), pendingTestimonies = items(pending?.testimonies ?? [])
  const localTestimonies = items(local.testimonies ?? []), remoteTestimonies = items(remote.testimonies ?? [])
  const describeTestimony = (record: TestimonyRecord) => record.kind === 'event' ? record.title : [
    chapterNames.get(record.chapterId), record.kind !== 'fact' && people.find(({ id }) => id === record.personId)?.name,
    record.text, excerpt(record.evidence),
  ].filter(Boolean).join('\n')
  const testimonies = union(localTestimonies, remoteTestimonies).map((id) => {
    const original = baseTestimonies.get(id), sent = pendingTestimonies.get(id)
    const left = localTestimonies.get(id), right = remoteTestimonies.get(id)
    const record = (original ?? sent ?? left ?? right)!
    if ([original, sent, left, right].some((item) => item && (item.kind !== record.kind ||
        (item.kind !== 'event' && record.kind !== 'event' && item.eventId !== record.eventId)))) {
      throw new SyncError('同一证词记录对应不同事件或类别。已暂停同步，保留两端稿件。')
    }
    const event = record.kind === 'event' ? record : localTestimonies.get(record.eventId) ?? remoteTestimonies.get(record.eventId)
    return data(`testimony:${id}`, record.kind === 'event' ? '证词事件' : testimonyLabels[record.kind],
      event?.kind === 'event' ? event.title : title, original, left, right, sent, describeTestimony)!
  })
  const reviewsFrom = (work?: WorkSnapshot) => items(work?.reviews ?? [])
  const localReviews = reviewsFrom(local), remoteReviews = reviewsFrom(remote)
  const baseReviews = reviewsFrom(base), pendingReviews = reviewsFrom(pending)
  const describeReview = (value: ReviewDecision) => [reviewActions[value.action], value.note, value.reason,
    ...value.sources.map((source) => `${chapterNames.get(source.chapterId) ?? source.chapterId}\n${source.quote}`)].join('\n')
  const reviews = union(localReviews, remoteReviews).map((id) => {
    const left = localReviews.get(id), right = remoteReviews.get(id)
    const original = baseReviews.get(id), sent = pendingReviews.get(id)
    const record = left ?? right!
    if (left && right && (left.targetId !== right.targetId || left.category !== right.category)) {
      throw new SyncError('同一审查发现对应不同章节或类别。已暂停同步，保留两端处置。')
    }
    if (left && right) {
      // 只有作者处置的变化触发冲突。相同处置可能来自不同版本的原句锚点。
      const [initial, localValue, remoteValue, sentValue] = [original, left, right, sent].map(
        (value) => reviewDecisionVersion(value) ?? undefined)
      const byValue = new Map<string, ReviewDecision>([[localValue!, left], [remoteValue!, right]])
      const format = (value: string) => describeReview(byValue.get(value) ??
        (sentValue === value ? sent : original)!)
      const chosen = data(`review:${id}`, '审查处置', chapterNames.get(record.targetId) ?? title,
        initial, localValue, remoteValue, sentValue, format)
      return chosen && byValue.get(chosen) || record
    }
    return record
  })
  const leftStyle = local.styleProfile, rightStyle = remote.styleProfile
  const baseStyle = base?.styleProfile, pendingStyle = pending?.styleProfile
  const style = leftStyle && rightStyle ? {
    samples: data('style:samples', '文风样章版本', title, baseStyle?.samples, leftStyle.samples, rightStyle.samples,
      pendingStyle?.samples, (samples) => samples.map(({ title, revision, bodyHash }) =>
        `${title} · 保存版本 ${revision} · ${bodyHash}`).join('\n'))!,
    fields: keyedFields((key) => data(`style:field:${key}`, styleFields[key], '文风档案 · ' + title,
      baseStyle?.fields[key], leftStyle.fields[key], rightStyle.fields[key], pendingStyle?.fields[key],
      ({ text, edited }) => edited ? `${text || '（已清空）'}\n作者修订` : text)!),
    voices: Object.fromEntries([...new Set([...Object.keys(leftStyle.voices), ...Object.keys(rightStyle.voices)])].sort().map((id) => {
      const name = people.find((person) => person.id === id)?.name ?? title
      return [id, data(`style:voice:${id}`, '对白风格', `${name} · ${id}`, baseStyle?.voices[id],
        leftStyle.voices[id], rightStyle.voices[id], pendingStyle?.voices[id],
        ({ text, edited }) => edited ? `${text || '（已清空）'}\n作者修订` : text)!]
    })),
  } : leftStyle ?? rightStyle ?? baseStyle ?? pendingStyle
  const sandboxMaps = [base, local, remote, pending].map((snapshot) => items(snapshot?.sandbox ?? []))
  const sandbox = new Map<string, SandboxRecord>()
  for (const map of sandboxMaps) for (const [id, row] of map) {
    const previous = sandbox.get(id)
    if (previous && (previous.kind !== row.kind || row.kind !== 'change' && !equal(previous, row))) {
      return { paused: '同一沙盘祖先、分支或合入记录含有不同内容。已暂停同步，保留两端草案。' } as const
    }
    sandbox.set(id, row)
  }
  for (const [id, row] of sandbox) if (row.kind === 'change') {
    const [original, left, right, sent] = sandboxMaps.map((map) => map.get(id) as typeof row | undefined)
    const branch = sandbox.get(row.branchId)
    const ancestor = branch?.kind === 'branch' ? sandbox.get(branch.ancestorId) : undefined
    const target = ancestor?.kind === 'ancestor' ? ancestor.targets.find(({ key }) => key === row.key) : undefined
    const label = branch?.kind === 'branch' ? `${branch.title} · ${target?.label ?? row.key}` : row.key
    sandbox.set(id, data(`sandbox:${id}`, `沙盘 · ${sandboxFields[sandboxKey(row.key).field]}`, label,
      original, left, right, sent, ({ value }) => value === null ? '（未知）' : String(value)) ?? row)
  }
  const [baseWorkflows, leftWorkflows, rightWorkflows, sentWorkflows] =
    [base, local, remote, pending].map((snapshot) => items(snapshot?.workflows ?? []))
  const workflows = [...new Set([...baseWorkflows.keys(), ...leftWorkflows.keys(), ...rightWorkflows.keys(), ...sentWorkflows.keys()])]
    .sort().map((id) => {
      const original = baseWorkflows.get(id)
      const left = leftWorkflows.get(id)
      const right = rightWorkflows.get(id)
      const sent = sentWorkflows.get(id)
      const record = left ?? right ?? original ?? sent!
      return data(`workflow:${id}`, record.kind === 'template' ? '题材模板' : 'AI 工作流',
        record.title, original, left, right, sent, (value) => JSON.stringify(value, null, 2)) ?? record
    })
  const autoReview = mergeAutoReports(base?.autoReview, pending?.autoReview, local.autoReview, remote.autoReview)
  const [originalSeries, leftSeries, rightSeries, sentSeries] = [base, local, remote, pending].map((work) => work?.series)
  const seriesInputs = [originalSeries, leftSeries, rightSeries, sentSeries]
  const versions = new Map<string, SharedVersion>()
  const fingerprints = new Map<string, unknown>()
  for (const snapshot of seriesInputs) {
    for (const pin of snapshot?.pins ?? []) {
      const identity = [snapshot!.info!.id, pin.entryId, pin.number, pin.name, pin.digest]
      const known = fingerprints.get(pin.versionId)
      if (known && !equal(known, identity) || pin.fixed && versions.has(pin.versionId) && !equal(versions.get(pin.versionId), pin.fixed)) {
        return { paused: '同一共享固定版存在不同内容。已暂停同步，保留两端稿件。' } as const
      }
      fingerprints.set(pin.versionId, identity)
      if (pin.fixed) versions.set(pin.versionId, pin.fixed)
    }
  }
  const pinText = (pin: SharedPin | null) => {
    if (!pin) return '没有引用'
    const fixed = versions.get(pin.versionId)
    return [`${pin.name} ${fixedLabel(pin.number, pin.versionId)}`, fixed?.entry.description || '',
      pin.override === null ? '' : `本书覆盖\n${pin.override}`].filter(Boolean).join('\n')
  }
  let series: SeriesSnapshot | undefined
  if (!leftSeries || !rightSeries) {
    series = leftSeries ?? rightSeries ?? originalSeries
  } else if (leftSeries.info?.id !== rightSeries.info?.id) {
    // 切换系列和引用必须一起取舍，避免把旧系列的引用接到新系列。
    const core = (value: SeriesSnapshot | undefined) => value && { info: value.info, pins: value.pins.map(pinReference) }
    const summary = ({ info, pins }: SeriesSnapshot) => info ? [info.title, ...pins.map(pinText)].join('\n') : '没有所属系列'
    series = data('series:membership', '所属系列及引用', title, core(originalSeries), core(leftSeries), core(rightSeries), core(sentSeries), summary)
  } else if (!leftSeries.info || !rightSeries.info) {
    series = { info: null, pins: [] }
  } else {
    const info = newerSeries(leftSeries.info, rightSeries.info)
    const [original, left, right, sent] = seriesInputs.map((snapshot) => snapshot?.info?.id === info.id
      ? new Map(snapshot.pins.map((pin) => [pin.entryId, pinReference(pin)])) : undefined)
    const ids = [...new Set([...left!.keys(), ...right!.keys()])].sort()
    const pinAt = (map: typeof original, id: string) => map ? map.get(id) ?? null : undefined
    const pins = ids.flatMap((id) => {
      const name = (original?.get(id) ?? left!.get(id) ?? right!.get(id))!.name
      const pin = data(`series:pin:${id}`, '共享设定引用', name, pinAt(original, id), pinAt(left, id), pinAt(right, id), pinAt(sent, id), pinText)
      return pin ? [pin] : []
    })
    series = { info, pins }
  }
  if (series?.info) {
    const { info } = series
    series = { info, pins: series.pins.map((pin) => attachVersion(pin, info.id, versions.get(pin.versionId))) }
  }
  const [originalNotes, leftNotes, rightNotes, sentNotes] = [base, local, remote, pending].map((input) => items(input?.handoff ?? []))
  const handoff = [...new Set([...originalNotes.keys(), ...sentNotes.keys(), ...union(leftNotes, rightNotes)])].sort().flatMap((id) => {
    const original = originalNotes.get(id), left = leftNotes.get(id), right = rightNotes.get(id), sent = sentNotes.get(id)
    const note = data(`handoff:${id}`, '停笔便签', (original ?? left ?? right ?? sent)!.text,
      original, left, right, sent, ({ done, source, text }) => `${done ? '已划掉' : '待接写'} · ${text}\n${excerpt(source)}`)
    return note || sent ? [note ?? sent!] : []
  })
  const [originalDesk, leftDesk, rightDesk, sentDesk] = [base, local, remote, pending].map((input) => items(input?.writingDesk ?? []))
  const writingDesk = [...new Set([...originalDesk.keys(), ...sentDesk.keys(), ...union(leftDesk, rightDesk)])].sort().flatMap((id) => {
    const original = originalDesk.get(id), left = leftDesk.get(id), right = rightDesk.get(id), sent = sentDesk.get(id)
    const sample = (original ?? left ?? right ?? sent)!
    const record = data(`desk:${id}`, '写作案头', sample.kind === 'reference' ? sample.title : sample.text,
      original, left, right, sent, (item) => item.kind === 'reference' ? item.body : item.kind === 'homophones'
        ? `${item.text} / ${item.other} · 有意同音`
        : [item.text, item.pronunciation && `读作 ${item.pronunciation}`, item.approved && '白名单'].filter(Boolean).join(' · '))
    return record || sent ? [record ?? sent!] : []
  })
  const [originalDraft, leftDraft, rightDraft, sentDraft] = [base, local, remote, pending]
    .map((input) => items(input?.draftNotebook ?? []))
  const draftNotebook = [...new Set([...originalDraft.keys(), ...sentDraft.keys(), ...union(leftDraft, rightDraft)])]
    .sort().flatMap((id) => {
      const original = originalDraft.get(id), left = leftDraft.get(id), right = rightDraft.get(id), sent = sentDraft.get(id)
      const sample = (original ?? left ?? right ?? sent)!
      const record = data(`draft:${id}`, sample.kind === 'task' ? '正文待补' : '弃稿盒', sample.source.title,
        original, left, right, sent, ({ state, source }) =>
          `${{ open: '待补', later: '稍后处理', filled: '已回填', archived: '在弃稿盒', restored: '已恢复' }[state]}\n${source.quote}`)
      return record || sent ? [record ?? sent!] : []
    })
  const originalPublications = items(base?.publication ?? []), sentPublications = items(pending?.publication ?? [])
  const leftPublications = items(local.publication ?? []), rightPublications = items(remote.publication ?? [])
  const publication = [...publicationIdentity.keys()].sort().map((id) => {
    const original = originalPublications.get(id), left = leftPublications.get(id), right = rightPublications.get(id), sent = sentPublications.get(id)
    const entry = (original ?? left ?? right ?? sent)!
    const format = (record: PublicationRecord) => {
      if (record.kind === 'destination') return `${record.name} · 起发章 ${localChapters.get(record.startId)?.title ?? remoteChapters.get(record.startId)?.title ?? record.startId}`
      if (record.kind === 'sent') {
        const destination = leftPublications.get(record.destinationId) ?? rightPublications.get(record.destinationId)
        const version = record.copyId ? leftPublications.get(record.copyId) ?? rightPublications.get(record.copyId) : undefined
        const stamp = version?.kind === 'copy' ? `复制于 ${new Date(version.at).toISOString()}` : record.copyId ?? '发稿原文未知'
        return `${destination?.kind === 'destination' ? destination.name : record.destinationId} · ${stamp}`
      }
      return record.kind === 'rhythm' ? `每天 ${record.chaptersPerDay} 章` : ''
    }
    const label = entry.kind === 'sent' ? '已发记录' : entry.kind === 'destination' ? '发稿目的地' : '日更章数'
    const name = entry.kind === 'sent' ? localChapters.get(entry.chapterId)?.title ?? remoteChapters.get(entry.chapterId)?.title ?? title : title
    return data(`publication:${id}`, label, name, original, left, right, sent, format) ?? sent!
  })
  const storyRoute = data('work:story-route', '故事日期与地图路程', title,
    base?.storyRoute, local.storyRoute, remote.storyRoute, pending?.storyRoute) ?? pending?.storyRoute
  const feedback = mergeFeedback(base?.feedback ?? [], local.feedback ?? [], remote.feedback ?? [], pending?.feedback ?? [])
  const work = { id: local.id, title, ...outline('work:outline', '总纲', title, base, local, remote, pending),
    volumes: mergedVolumes, ...(people.length || occurrences.length ? { characters: { people, occurrences } } : {}),
    ...(entries.length || references.length || sources.length ? { world: { entries, references, sources } } : {}),
    ...(summaries.length ? { summaries } : {}),
    ...(history.size ? { history: [...history.keys()].sort().map((id) => history.get(id)!) } : {}),
    ...(plan || ideas.length || scenes.length || progress.length ? { planning: { plan, ideas, scenes, progress } } : {}),
    ...(goals || writing.size ? { writing: { ...(goals ? { goals } : {}),
      records: [...writing.keys()].sort().map((id) => writing.get(id)!) } } : {}), ...(plot.length ? { plot } : {}),
    ...(continuity.length ? { continuity } : {}), ...(secrets.length ? { secrets } : {}), ...(reviews.length ? { reviews } : {}),
    ...(style ? { styleProfile: style } : {}),
    ...(sandbox.size ? { sandbox: [...sandbox.keys()].sort().map((id) => sandbox.get(id)!) } : {}),
    ...(workflows.length ? { workflows } : {}), ...(autoReview.length ? { autoReview } : {}), ...(series ? { series } : {}),
    ...(handoff.length ? { handoff } : {}), ...(writingDesk.length ? { writingDesk } : {}),
    ...(draftNotebook.length ? { draftNotebook } : {}),
    ...(chapterFlow.size ? { chapterFlow: [...chapterFlow.values()].sort((a, b) => a.id.localeCompare(b.id)) } : {}),
    ...(publication.length ? { publication } : {}), ...(testimonies.length ? { testimonies } : {}),
    ...(blindReading.size ? { blindReading: [...blindReading.keys()].sort().map((id) => blindReading.get(id)!) } : {}),
    ...(explanations.size ? { revisionExplanations: [...explanations.keys()].sort().map((id) => explanations.get(id)!) } : {}),
    ...(storyRoute ? { storyRoute } : {}), ...(feedback.length ? { feedback } : {}) }
  return { work: { version: snapshotVersion(work), ...work } satisfies WorkSnapshot, conflicts, missing }
}

export function mergeWorkAfterReceipt(original: WorkSnapshot, local: WorkSnapshot, target: WorkSnapshot, choices?: SyncChoices) {
  const sentFacts = items(original.continuity ?? [])
  const acceptedFacts = items(target.continuity ?? [])
  const sentSecrets = items(original.secrets ?? [])
  const acceptedSecrets = items(target.secrets ?? [])
  // 已确认稿中排除的旧事实，只在作者后来确实改过时参与合并。
  const continuity = local.continuity?.filter((fact) => acceptedFacts.has(fact.id) || !equal(fact, sentFacts.get(fact.id)))
  const secrets = local.secrets?.filter((record) => acceptedSecrets.has(record.id) || !equal(record, sentSecrets.get(record.id)))
  return mergeWork(original, { ...local, continuity, secrets }, target, choices)
}

export function syncVersion(work: WorkSnapshot) {
  const json = JSON.stringify(work)
  if (new TextEncoder().encode(json).length > snapshotLimit) throw new SyncError('合并稿超出同步大小上限。已保留原稿。')
  readSnapshot(json, work.id)
  return { work, json }
}
