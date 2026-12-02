import { strToU8, zipSync } from 'fflate'
import type { Zippable } from 'fflate'
import { characterFieldGroups } from './library.ts'
import type { CharacterDetails, CharacterProfile } from './library'
import type { WorkSnapshot } from './webdav'

export type ReadableBook = Pick<WorkSnapshot, 'title' | 'outline' | 'volumes' | 'plot'> & { people: CharacterProfile[] }

function numberedName(index: number, total: number, title: string) {
  // 序号能区分同名卷章，也能避开 Windows 保留文件名。
  const safe = Array.from(title.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '＿')).slice(0, 48).join('').trim().replace(/[. ]+$/u, '')
  return String(index + 1).padStart(Math.max(4, String(total).length), '0') + ' ' + (safe || '无题')
}

export function readableBookZip(book: ReadableBook): Uint8Array {
  const files: Zippable = {}
  const chapterNames = new Map<string, string>()
  const outline = [book.title, '总纲', book.outline || '（未填写）']
  book.volumes.forEach((volume, volumeIndex) => {
    const folder = '正文/' + numberedName(volumeIndex, book.volumes.length, volume.title) + '/'
    if (!volume.chapters.length) files[folder] = new Uint8Array()
    const heading = '第' + (volumeIndex + 1) + '卷 ' + volume.title
    outline.push(heading, volume.outline || '（未填写卷纲）')
    volume.chapters.forEach((chapter, chapterIndex) => {
      const chapterHeading = '第' + (chapterIndex + 1) + '章 ' + chapter.title
      files[folder + numberedName(chapterIndex, volume.chapters.length, chapter.title) + '.txt'] = strToU8(chapter.body)
      chapterNames.set(chapter.id, heading + ' / ' + chapterHeading)
      outline.push(chapterHeading, chapter.outline || '（未填写章纲）')
    })
  })
  files['大纲.txt'] = strToU8(outline.join('\n\n'))

  const cards = book.people.map(person => {
    const lines = [person.name]
    if (person.aliases.length) lines.push('别名　' + person.aliases.join('、'))
    if (person.notes) lines.push('人物设定　' + person.notes)
    for (const group of characterFieldGroups) {
      for (const [key, label] of Object.entries(group.fields)) {
        const value = person.details?.[key as keyof CharacterDetails]
        if (value) lines.push(label + '　' + value)
      }
    }
    return lines.join('\n')
  })
  files['人物卡.txt'] = strToU8(cards.join('\n\n') || '尚无人物卡。')

  const clues = (book.plot ?? []).filter(record => record.kind === 'clue').map(clue => {
    const lines = [clue.name]
    const fields = [
      ['描述', clue.description], ['读者线索', clue.readerClue], ['作者答案', clue.authorAnswer],
      ['埋设章', chapterNames.get(clue.setupChapterId ?? '')], ['计划回收章', chapterNames.get(clue.planChapterId ?? '')],
      ['实际回收章', chapterNames.get(clue.payoffChapterId ?? '')], ['回收方式', clue.method],
      ['回收效果', clue.effect], ['后续影响', clue.impact], ['埋设原句', clue.evidence?.quote],
      ['回收原句', clue.payoffEvidence?.quote],
    ]
    for (const [label, value] of fields) if (value) lines.push(label + '　' + value)
    return lines.join('\n')
  })
  files['伏笔表.txt'] = strToU8(clues.join('\n\n') || '尚无伏笔。')
  return zipSync(files, { level: 3 })
}
