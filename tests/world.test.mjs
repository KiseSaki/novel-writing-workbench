import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { Library } from '../src/main/library.ts'
import { inspectLibrary, upgradeLegacyLibrary } from '../src/main/library-schema.ts'
import { LibraryStore } from '../src/main/library-store.ts'
import { characterFields, worldKinds } from '../src/shared/library.ts'

function createLibrary(t) {
  const library = new Library(':memory:')
  t.after(() => library.close())
  return library
}

function createWork(library, bookTitle, chapterTitle = '借灯') {
  return library.createWork({ bookTitle, volumeTitle: '回潮', chapterTitle }).chapter
}

function saveBody(library, chapter, body) {
  assert.equal(library.saveChapter({ ...chapter, body }).kind, 'saved')
  return library.readChapter(chapter.chapterId)
}

function makeEntry(workId, kind = 'faction', name = '长汀宗') {
  return { workId, id: randomUUID(), kind, name, aliases: ['长汀'], description: '守望渡口。' }
}

const endpoint = (id, kind = 'entry') => ({ kind, id })

test('M2.4 档案扩展与同名设定独立，正反向引用拒绝跨作品并可更正移除', (t) => {
  const library = createLibrary(t)
  const { world, characters } = library
  const { workId } = createWork(library, '南埠夜航')
  const foreign = createWork(library, '北埠夜航').workId
  const bare = { name: '沈砚', aliases: ['沈先生'], notes: '旧档案' }
  const person = characters.save({ ...bare, workId })
  const outsider = characters.save({ ...bare, workId: foreign })
  const details = Object.fromEntries(characterFields.map((name, index) => [name, `字段 ${index + 1}`]))
  assert.deepEqual(characters.read(workId, person).details, {})
  characters.save({ ...bare, workId, id: person, details })
  characters.save({ ...bare, workId, id: person, notes: '更新旧字段' })
  assert.deepEqual(characters.read(workId, person), { ...bare, id: person, notes: '更新旧字段', details, occurrences: [] })

  const faction = makeEntry(workId)
  const duplicate = makeEntry(workId)
  const outside = makeEntry(foreign)
  const site = makeEntry(workId, 'place', '旧渡')
  for (const item of [faction, duplicate, outside, site]) world.save(item)
  for (const kind of Object.keys(worldKinds).filter((kind) => !['place', 'faction'].includes(kind))) world.save(makeEntry(workId, kind))
  assert.deepEqual(new Set(world.list(workId).map(({ kind }) => kind)), new Set(Object.keys(worldKinds)))
  assert.throws(() => world.save({ ...outside, workId }), /设定不属于/u)
  assert.throws(() => world.read(workId, outside.id), /设定不属于/u)

  function saveReference(fromId, to, label) {
    const change = { action: 'save', workId, reference: { id: randomUUID(), fromId, to, label } }
    world.changeReference(change)
    return change
  }
  const member = saveReference(faction.id, endpoint(person, 'character'), '成员')
  const place = saveReference(faction.id, endpoint(site.id), '驻地')
  assert.throws(() => saveReference(outside.id, endpoint(person, 'character'), '外部来源'), /设定不属于/u)
  assert.throws(() => saveReference(faction.id, endpoint(outsider, 'character'), '外部人物'), /人物不属于/u)
  assert.throws(() => saveReference(faction.id, endpoint(outside.id), '外部地点'), /设定不属于/u)
  assert.throws(() => saveReference(faction.id, endpoint(faction.id), '自身'), /不能引用自身/u)
  assert.deepEqual(world.references(workId, endpoint(duplicate.id)), [])
  assert.deepEqual(world.references(workId, endpoint(site.id)).map(({ id, incoming }) => [id, incoming]), [[place.reference.id, true]])
  world.save({ ...faction, name: '照潮宗' })
  assert.deepEqual(world.references(workId, endpoint(person, 'character')).map(({ id, fromId, otherName, otherAliases }) =>
    [id, fromId, otherName, otherAliases]), [[member.reference.id, faction.id, '照潮宗', ['长汀']]])

  world.changeReference({ ...member, reference: { ...member.reference, fromId: duplicate.id, label: '掌灯人' } })
  assert.deepEqual(world.references(workId, endpoint(person, 'character')).map(({ fromId, label }) => [fromId, label]), [[duplicate.id, '掌灯人']])
  assert.equal(world.references(workId, endpoint(faction.id)).length, 1)
  const remove = { action: 'remove', workId, id: member.reference.id }
  assert.throws(() => world.changeReference({ ...remove, workId: foreign }), /引用不属于/u)
  world.changeReference(remove)
  assert.deepEqual(world.references(workId, endpoint(person, 'character')), [])
  assert.deepEqual(world.references(workId, endpoint(duplicate.id)), [])
})

test('M2.4 出处随卷序和修订，歧义与删除保留摘录，重选保持来源 ID', (t) => {
  const library = createLibrary(t)
  const { world } = library
  const quote = '沈砚拾起青灯。'
  const revisedQuote = '石台上留着灯座。'
  const original = '船靠岸了，' + quote + '照亮回水。'
  let first = saveBody(library, createWork(library, '南埠夜航'), `埠头收船了，${quote}照亮回水。`)
  const wrongEarlierVersion = library.retainVersion(first).version.id
  first = saveBody(library, first, original)
  const { workId, chapterId } = first
  const laterVolume = library.changeDirectory({ kind: 'add-volume', workId, title: '夜潮' }).volumes[1].id
  const laterChapter = library.changeDirectory({ kind: 'add-chapter', workId, volumeId: laterVolume, title: '渡口' })
    .volumes[1].chapters[0].id
  const later = saveBody(library, library.readChapter(laterChapter), '她听到后方提起青灯。')
  const foreign = createWork(library, '北岸别记')
  const entry = makeEntry(workId, 'item', '青灯')
  const other = makeEntry(workId, 'item', '旧灯')
  world.save(entry)
  world.save(other)
  const source = (chapter, quote) => {
    const start = chapter.body.indexOf(quote)
    return { chapterId: chapter.chapterId, revision: chapter.revision, start, end: start + quote.length }
  }
  const register = (selection) => ({ action: 'register', workId, entryId: entry.id, selection })
  assert.throws(() => world.changeSource(register(source(foreign, quote))), /章节不属于/u)
  assert.throws(() => world.changeSource(register({ ...source(first, quote), revision: 0 })), /正文已更新/u)
  const read = () => world.read(workId, entry.id).sources
  world.changeSource(register(source(first, quote)))
  world.changeSource(register(source(first, quote)))
  world.changeSource(register(source(later, '青灯')))
  const [origin, last] = read()
  assert.equal(read().length, 2)
  library.changeDirectory({ kind: 'rename-chapter', workId, volumeId: first.volumeId, chapterId, title: '重过渡口' })
  library.changeDirectory({ kind: 'move-volume', workId, volumeId: laterVolume, step: -1 })
  assert.deepEqual(read().map(({ id, chapterTitle }) => [id, chapterTitle]), [[last.id, '渡口'], [origin.id, '重过渡口']])
  const oldVersion = library.retainVersion(first).version.id
  first = saveBody(library, first, '入夜。' + original)
  assert.deepEqual(read()[1].location, source(first, quote))
  first = saveBody(library, first, original + '\n' + original)
  assert.deepEqual([read()[1].quote, read()[1].location], [quote, null])
  first = saveBody(library, first, revisedQuote)
  assert.deepEqual([read()[1].quote, read()[1].location], [quote, null])
  const change = { action: 'reselect', workId, entryId: entry.id, id: origin.id, selection: source(first, revisedQuote) }
  assert.throws(() => world.changeSource({ ...change, entryId: other.id }), /出处不属于/u)
  assert.throws(() => world.changeSource({ ...change, selection: source(later, '青灯') }), /原出处章节/u)
  first = library.rollbackChapter({ ...first, versionId: wrongEarlierVersion }).chapter
  assert.deepEqual([read()[1].quote, read()[1].location], [quote, null])
  first = saveBody(library, first, revisedQuote)
  first = library.rollbackChapter({ chapterId, revision: first.revision, versionId: oldVersion }).chapter
  assert.deepEqual(read()[1].location, source(first, quote))
  first = saveBody(library, first, revisedQuote)
  world.changeSource({ ...change, selection: source(first, revisedQuote) })
  assert.deepEqual([read()[1].id, read()[1].quote, read()[1].location], [origin.id, revisedQuote, source(first, revisedQuote)])
})

const sharedQuote = '青灯悬在船头。'
const sharedAfter = '这声号令传来时，水手还是一言未发，只是向窗外望去，窗外大雨已把明月挡住。'
const survivingCopy = `同一夜第二处是海口。\n${sharedQuote}\n${sharedAfter}`
const retained = '这条分隔原文用来证明两个段落的位置一直不同。两段中间原有的多句正文均完整保留。'
const harbor = '海口原有段落：船夫拢紧蓑衣并收帆。'
const r5CommonBefore = '守夜人沿着铺满潮湿青石的小路往里走，直到听见柴门外响起水声，才停下来听了片刻。'
const r5CommonAfter = '雨还在下，雨点密密地敲着旧瓦，船客在窗边数了好一会儿，等到天亮才解开绳结。'
const r5Original = `旧码头原段：${r5CommonBefore}\n${sharedQuote}\n${r5CommonAfter}\n旧码头的船没有离岸。`
const r5Copy = `海口新段：${r5CommonBefore}\n${sharedQuote}\n${r5CommonAfter}\n海口的船已被领走。`
const r5Changed = r5Original.replace(r5CommonBefore, '守夜人倚着旧码头的石栏望海，忽见远处一点火光。')

for (const { name, original, revised, located, characterPending = false, quote = sharedQuote, afterAmbiguity } of [
  {
    name: 'R1 两侧改写后唯一原句仍可回读',
    original: `薄雾落在旧码头。\n${sharedQuote}\n船夫拢紧蓑衣。`,
    revised: `长风卷过山梁。\n${sharedQuote}\n远处传来钟响。`,
    located: true,
    characterPending: true,
  },
  {
    name: 'R2 原段删除后不借共用后文跳转到另一处同文',
    original: `第一处从旧码头上船。\n${sharedQuote}\n${sharedAfter}\n\n${survivingCopy}`,
    revised: survivingCopy,
    located: false,
  },
  {
    name: 'R2 章首原段删除后不借相同的唯一存储侧跳转',
    original: `${sharedQuote}\n${sharedAfter}\n\n${survivingCopy}`,
    revised: survivingCopy,
    located: false,
  },
  {
    name: 'R3 整个短章是引文，随后章尾续写',
    original: '退潮前点灯。',
    revised: '退潮前点灯。\n船夫回到窗前。',
    quote: '退潮前点灯。',
    located: true,
  },
  {
    name: 'R4 原段消失，同文跨过保留的中间段',
    original: `旧码头原段开始：${sharedQuote}水手卸下了货物。\n\n${retained}\n\n${harbor}`,
    revised: `${retained}\n\n${harbor}${sharedQuote}等待接应的渡船靠岸。`,
    located: false,
  },
  {
    name: 'R4 同一段内跨过不变正文也保持待定位',
    original: `${sharedQuote}旗手敲响定更鼓，鼓响三声，岸上便起了雾。`,
    revised: `旗手敲响定更鼓，鼓响三声，岸上便起了雾。${sharedQuote}`,
    located: false,
  },
  {
    name: 'R4 同样短的编辑路径跨过唯一保留的句子时仍待定位',
    original: `塔下沙洲寂静。\n${sharedQuote}\n北城击鼓告急。\n岸边收船。`,
    revised: `北城击鼓告急。\n塔下沙洲寂静。\n${sharedQuote}\n岸边收船。`,
    located: false,
  },
  {
    name: 'R1 前后另有删改时，保留段落可随偏移移动',
    original: `上一班水手早已卸货。\n\n砾石滩上留有新脚印。${sharedQuote}渡船在这里等候接应。\n\n风雨尚未停歇。`,
    revised: `入夜。\n\n砾石滩上留有新脚印。${sharedQuote}渡船在这里等候接应。\n\n渡口已经封路，不能再往前走。`,
    located: true,
    characterPending: true,
  },
  {
    name: 'R5 歧义后只改原段前文，保留的副本不能接管出处',
    original: r5Original,
    revised: `${r5Original}\n\n${r5Copy}`,
    located: false,
    afterAmbiguity: { differentiated: `${r5Changed}\n\n${r5Copy}`, onlyCopy: r5Copy },
  },
]) {
  test(`M2.4 ${name}，分别核对设定、人物和场景`, (t) => {
    const library = createLibrary(t)
    const { world, characters, planning } = library
    let chapter = saveBody(library, createWork(library, '南埠夜航'), original)
    const { chapterId, workId } = chapter
    const owner = { chapterId, workId }
    const entry = makeEntry(workId, 'item', '青灯')
    const person = characters.save({ workId, name: '沈砚', aliases: [], notes: '' })
    const sceneId = randomUUID()
    const selection = (body, revision) => {
      const start = body.indexOf(quote)
      return { chapterId, revision, start, end: start + quote.length }
    }
    const selected = selection(original, chapter.revision)
    world.save(entry)
    world.changeSource({ action: 'register', workId, entryId: entry.id, selection: selected })
    characters.change({ action: 'register', workId, characterId: person, kind: 'appearance', selection: selected })
    planning.saveScene({
      ...owner, id: sceneId, title: '船头点灯', place: '', viewpoint: '', goal: '', conflict: '', outcome: '',
      characterIds: [person], selection: selected,
    })
    const read = () => [
      world.read(workId, entry.id).sources[0], characters.read(workId, person).occurrences[0], planning.scenes(owner)[0].source,
    ]
    const initial = read()
    const retainedVersion = located ? undefined : library.retainVersion(chapter).version.id
    chapter = saveBody(library, chapter, revised)
    const after = read()
    if (located) {
      const actualSelection = selection(revised, chapter.revision)
      assert.deepEqual(after.map(({ location }) => location), [characterPending ? null : actualSelection,
        characterPending ? null : actualSelection, actualSelection])
      assert.deepEqual(after[0], { ...initial[0], location: characterPending ? null : actualSelection })
      if (characterPending) assert.deepEqual(after[1], { ...initial[1], location: null })
    } else {
      assert.deepEqual(after, initial.map((record) => ({ ...record, location: null })))
      if (afterAmbiguity) {
        const { differentiated, onlyCopy } = afterAmbiguity
        for (const body of [differentiated, differentiated + '\n又过一夜。', onlyCopy]) {
          chapter = saveBody(library, chapter, body)
          assert.deepEqual(read(), after)
        }
        const copyVersion = library.retainVersion(chapter).version.id
        for (const body of ['这一章的旧段均已删去。', original, '这一章的旧段均已删去。']) {
          chapter = saveBody(library, chapter, body)
          assert.deepEqual(read(), body === original
            ? [{ ...initial[0], location: { ...selected, revision: chapter.revision } }, ...after.slice(1)] : after)
        }
        chapter = library.rollbackChapter({ ...chapter, versionId: copyVersion }).chapter
        assert.deepEqual(read(), after)
      } else {
        chapter = saveBody(library, chapter, `又过一夜。\n${revised}`)
        assert.deepEqual(read(), after)
        chapter = saveBody(library, chapter, `${chapter.body}\n另写一处：${quote}后文已改。`)
        assert.deepEqual(read(), after)
      }
      const restored = library.rollbackChapter({ ...chapter, versionId: retainedVersion }).chapter
      assert.deepEqual(read(), initial.map((record) => ({ ...record, location: { ...selected, revision: restored.revision } })))
    }
  })
}

const legacy = process.env.WORKBENCH_V6_FIXTURE
const digest = async (file) => createHash('sha256').update(await readFile(file)).digest('hex')

const laterTables = new Set(['reader_feedback', 'income_rows', 'income_consent', 'story_routes', 'revision_explanations', 'blind_reading_rounds', 'testimony_records', 'publication_records', 'chapter_flow', 'auto_review_changes', 'auto_review_queue', 'auto_review_reports',
  'series_catalog', 'shared_world_versions', 'work_series', 'handoff_notes', 'writing_desk', 'draft_notebook'])

function oldRows(db) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all()
  return Object.fromEntries(tables.filter((table) => table !== 'character_details' && !table.startsWith('world_')
    && table !== 'writing_records' && table !== 'writing_goals' && table !== 'analysis_decisions' &&
    !table.startsWith('webdav_') && table !== 'character_webdav_occurrences' &&
    table !== 'chapter_summaries' && table !== 'knowledge_decisions' &&
    table !== 'chapter_version_shares' && table !== 'synced_chapter_versions' &&
    table !== 'idea_departures' && table !== 'scene_sync_evidence' && table !== 'plot_records' &&
    table !== 'continuity_facts' && table !== 'secret_records' && table !== 'review_decisions' && table !== 'style_profiles' && table !== 'story_sandboxes' && table !== 'ai_workflows' && !laterTables.has(table))
    .map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()]))
}

test('M2.4 schema 6 实库先保护后升级，迁移后段失败回滚，旧快照可恢复', { skip: !legacy }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'workbench-world-'))
  const store = new LibraryStore(dir)
  t.after(async () => {
    store.close()
    await rm(dir, { recursive: true, maxRetries: 3 })
  })
  const sourceHash = await digest(legacy)
  const source = new Database(legacy, { readonly: true, fileMustExist: true })
  const before = oldRows(source)
  assert.equal(source.pragma('user_version', { simple: true }), 6)
  assert.ok(inspectLibrary(source).legacy)
  source.close()
  for (const table of ['chapters', 'chapter_versions', 'chapter_positions', 'characters', 'character_occurrences',
    'work_outlines', 'volume_outlines', 'chapter_outlines', 'ideas', 'work_plans', 'scenes', 'scene_sources']) {
    assert.ok(before[table].length, `旧库缺少 ${table} 样本`)
  }
  await copyFile(legacy, store.dbPath)
  const blocked = path.join(dir, 'backups')
  await writeFile(blocked, '阻止迁移前保护', 'utf8')
  await assert.rejects(store.open(), /无法安全打开书库/u)
  assert.equal(await digest(store.dbPath), sourceHash)
  await rm(blocked)

  const copy = path.join(dir, '冲突.sqlite')
  await copyFile(legacy, copy)
  const fault = new Database(copy)
  try {
    fault.exec('CREATE TABLE world_sources (blocker INTEGER)')
    const schema = () => fault.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').all()
    const previous = schema()
    assert.throws(() => upgradeLegacyLibrary(fault), /world_sources/u)
    assert.equal(fault.pragma('user_version', { simple: true }), 6)
    assert.deepEqual(schema(), previous)
    assert.deepEqual(oldRows(fault), before)
  } finally { fault.close() }

  const library = await store.open()
  const inspect = (file) => {
    const db = new Database(file, { readonly: true })
    try { return [inspectLibrary(db).legacy, oldRows(db)] } finally { db.close() }
  }
  const copies = await readdir(store.migrationDir)
  assert.equal(copies.length, 1)
  assert.deepEqual(inspect(path.join(store.migrationDir, copies[0])), [true, before])
  assert.deepEqual(inspect(store.dbPath), [false, before])
  const migratedDb = new Database(store.dbPath, { readonly: true })
  try {
    for (const table of laterTables) assert.equal(migratedDb.prepare(`SELECT count(*) FROM ${table}`).pluck().get(), 0)
  } finally { migratedDb.close() }
  const migrated = library.openRecent()
  const entry = makeEntry(migrated.chapter.workId)
  await store.writeProtected((db) => db.world.save(entry))
  const snapshot = path.join(dir, '当前书库.sqlite')
  await store.manualBackup(snapshot)
  const restoreOld = await store.stageRestore(legacy)
  await store.restore(restoreOld.id)
  assert.deepEqual(inspect(store.dbPath), [false, before])
  assert.equal(await digest(legacy), sourceHash)
  assert.deepEqual(await store.using((db) => db.world.list(entry.workId)), [])
  const restoreNew = await store.stageRestore(snapshot)
  await store.restore(restoreNew.id)
  assert.equal(await store.using((db) => db.world.read(entry.workId, entry.id).name), entry.name)
})
