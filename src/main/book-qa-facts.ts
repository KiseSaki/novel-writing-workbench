import type { QaAnswer, QaEvidence, QaInput, QaPerson } from '../shared/book-qa'

const firstMoment = '(?:第一次|首次|最早|最先|最初|最开始|初次|头一次|首度)'
const itemAppearance = '出现|见于|见到|见诸'
const itemFirst = '首见(?:于)?|初见(?:于)?|首现|初现'
const appearance = '出场|登场|亮相|' + itemAppearance
const intrinsicFirst = '初登场|' + itemFirst
const first = new RegExp(intrinsicFirst + '|' + firstMoment + '[^。！？!?\\n]{0,20}(?:' + appearance + ')', 'u')
const location = '(?:哪(?:一|个)?(?:章节?|卷|回|幕|里|儿|处)|第几(?:章|卷|回|幕)|什么(?:地方|位置|时候)|何(?:处|地|时))'
const where = '(?:是)?(?:在)?' + location
const intro = '(?:(?:请问|我想知道)[，,：:]?)?(?:本书(?:中|里)?[，,:：]?)?'
const ending = '(?:的)?(?:吗|呢|么)?[？?。！!]*'
const firstLead = new RegExp('^' + intro + '(?:' + where + '(?:是|[，,])?)?$', 'u')
function firstTail(verbs: string, intrinsic: string) {
  const event = '(?:正式|本人)?(?:' + verbs + ')'
  const direct = '(?:' + intrinsic + ')'
  return new RegExp('^(?:的|在(?:本书|书)(?:中|里))?(?:' +
    '(?:是)?(?:' + firstMoment + '(?:' + where + ')?' + event + '|' + direct + ')(?:的?(?:章节?)?' + where + ')?' +
    '|' + where + '(?:' + firstMoment + event + '|' + direct + '))' + ending + '$', 'u')
}
const personFirstTail = firstTail(appearance, intrinsicFirst)
const itemFirstTail = firstTail(itemAppearance, itemFirst)

function onsetForms(verbs: string) {
  const at = '(?:是)?(?:从|自|在)?' + location
  const start = '(?:(?:就|才|便)?开始|起)'
  const event = '(?:就|才|便)?(?:正式|本人)?(?:' + verbs + ')'
  const separator = '[，,]?(?:是)?'
  // 每组给出主体前后的句式，问题识别与正式主体核对使用同一组语法。
  return [
    ['', at + start + event],
    ['', start + at + event],
    ['', start + event + '(?:的(?:章节?)?)?' + at],
    ['', '(?:的)?' + event + at + start],
    [at + start + separator, '(?:' + start + ')?' + event],
    [at + separator, start + event],
    [at + start + event + '(?:的是|[，,])?', ''],
  ] as const
}

const onsetQuestion = new RegExp(onsetForms(appearance).map(([lead, tail]) =>
  lead && tail ? lead + '[^。！？!?；;\\n]*?' + tail : lead + tail).join('|'), 'u')
function onsetSubject(verbs: string) {
  const subject = '\0(?:在(?:本书|书)(?:中|里))?'
  return new RegExp('^' + intro + '(?:' + onsetForms(verbs).map(([lead, tail]) => lead + subject + tail).join('|') + ')' + ending + '$', 'u')
}
const personOnsetSubject = onsetSubject(appearance)
const itemOnsetSubject = onsetSubject(itemAppearance)
const pronoun = /^(?:[他她它](?:们)?|[这那](?:个人|人|位)|[Tt][Aa]|谁)$/u
const age = /年龄|年纪|岁数|几(?:周|虚)?岁|多少(?:周|虚)?岁|多大(?:了|[吗呢么？?]|$)|芳龄/u
const ageNumber = '[0-9０-９]{1,3}|[零〇一二两三四五六七八九十百]{1,5}'
const ageClaim = new RegExp('(?:' + ageNumber + ')\\s*(?:周|虚)?岁|(?:现年|年方|年仅)\\s*(?:' + ageNumber + ')', 'u')
const ageField = new RegExp('^(' + ageNumber + ')\\s*(?:周?岁)?$', 'u')
const explicitAge = new RegExp('^[，,]?\\s*(?:(?:的)?年龄(?:是|为)?|今年|现年|年方|年仅|已经|是|已)?\\s*(' +
  ageNumber + ')\\s*(?:周?岁)?\\s*[。！!]?$', 'u')
const subjectPrefix = /^(?:请问|我想知道)?\s*(?:本书(?:中|里)?[的，,]?\s*)?/u
const ageSubject = /^([\p{L}\p{N}·]{1,40}?)(?:的|今年|现在|目前|如今)?(?=年龄|年纪|岁数|几(?:周|虚)?岁|多少(?:周|虚)?岁|多大|芳龄)/u

export type FactQuestion = { kind: 'first' | 'mixed' } | { kind: 'age'; subject?: string }
export type FactContext = { first?: { id: string; name: string; item?: true }; ageSentences: QaEvidence[] }

export function bookQaFactQuestion(question: string): FactQuestion | undefined {
  const hasFirst = first.test(question) || onsetQuestion.test(question.replace(/[^\S\r\n]+/gu, ''))
  const hasAge = age.test(question) || ageClaim.test(question)
  if (hasFirst && hasAge) return { kind: 'mixed' }
  if (hasFirst) return { kind: 'first' }
  if (hasAge) return { kind: 'age', subject: ageSubject.exec(question.replace(subjectPrefix, ''))?.[1] }
}

export function bookQaFirstSubject(profile: Pick<QaPerson, 'name' | 'aliases'>, question: string, item = false) {
  const tail = item ? itemFirstTail : personFirstTail
  const onset = item ? itemOnsetSubject : personOnsetSubject
  // 以已确认本名或别名为主体，再核对前后的问句成分。
  for (const name of [profile.name, ...profile.aliases]) {
    if (!name || pronoun.test(name)) continue
    for (let at = question.indexOf(name); at >= 0; at = question.indexOf(name, at + 1)) {
      const prefix = question.slice(0, at).replace(/\s+/gu, '')
      const suffix = question.slice(at + name.length).replace(/\s+/gu, '')
      if ((firstLead.test(prefix) && tail.test(suffix)) || onset.test(prefix + '\0' + suffix)) return name
    }
  }
  return false
}

export function matchesBookQaSubject(person: Pick<QaPerson, 'name' | 'aliases'>, subject: string | undefined) {
  return subject !== undefined && (person.name === subject || person.aliases.includes(subject))
}

function ageValue(value: string) {
  const number = value.normalize('NFKC').replace(/两/gu, '二').replace(/〇/gu, '零')
  if (/^\d{1,3}$/u.test(number)) return Number(number)
  const digits = '零一二三四五六七八九'
  if (/^[零一二三四五六七八九]$/u.test(number)) return digits.indexOf(number)
  const tens = /^([一二三四五六七八九])?十([一二三四五六七八九])?$/u.exec(number)
  if (tens) return (tens[1] ? digits.indexOf(tens[1]) : 1) * 10 + (tens[2] ? digits.indexOf(tens[2]) : 0)
  const hundreds = /^([一二三四五六七八九])百(?:(?:零([一二三四五六七八九]))|(?:([一二三四五六七八九])十([一二三四五六七八九])?))?$/u.exec(number)
  if (hundreds) return digits.indexOf(hundreds[1]!) * 100 + (hundreds[2] ? digits.indexOf(hundreds[2]) :
    (hundreds[3] ? digits.indexOf(hundreds[3]) * 10 : 0) + (hundreds[4] ? digits.indexOf(hundreds[4]) : 0))
}

export function isBookQaAgeSentence(body: string, start: number, end: number) {
  // 截断的窗口和引号内的片段不能当作独立年龄陈述。
  while (start > 0 && /[^\S\r\n]/u.test(body[start - 1]!)) start--
  const before = start === 0 || /[。！？!?；;\r\n]/u.test(body[start - 1]!)
  const terminal = body[end - 1]!
  while (end < body.length && /[^\S\r\n]/u.test(body[end]!)) end++
  return before && (end === body.length || /[\r\n]/u.test(body[end]!) ||
    /[。！!]/u.test(terminal) && !/[”’」』"']/u.test(body[end]!))
}

function statedAge(quote: string, names: string[]) {
  const sentence = quote.trim()
  for (const name of names) {
    if (!name || !sentence.startsWith(name)) continue
    const predicate = sentence.slice(name.length)
    const value = explicitAge.exec(predicate)?.[1]
    if (value && /岁|年龄|现年|年方|年仅/u.test(predicate)) return ageValue(value)
  }
}

const insufficient = { status: 'insufficient' } as const

export function groundBookQa(input: QaInput, context: FactContext, answer: string, sources: QaEvidence[]): QaAnswer {
  const question = bookQaFactQuestion(input.question)
  if (!question) {
    // 普通问答的自由文本也不能顺带发布这两类未核实结论。
    return bookQaFactQuestion(answer) ? insufficient : { status: 'answered', answer, citations: sources }
  }
  if (question.kind === 'first') {
    const source = sources.find(({ id }) => id === context.first?.id)
    if (!context.first || !source) return insufficient
    if (context.first.item) {
      const expected = context.first.name + '第一次出现在《' + source.chapterTitle + '》。'
      return sources.length === 1 && answer === expected ? { status: 'answered', answer, citations: [source] } : insufficient
    }
    return { status: 'answered', answer: '按现有确认记录，' + context.first.name + '第一次出场是在《' + source.chapterTitle + '》。',
      citations: [source] }
  }
  if (question.kind !== 'age' || !question.subject) return insufficient
  const people = input.people.filter((person) => matchesBookQaSubject(person, question.subject))
  if (people.length > 1) return insufficient
  const person = people[0]

  const names = person ? [person.name, ...person.aliases] : [question.subject]
  const field = ageField.exec(person?.details.age?.trim() ?? '')?.[1]
  const profileAge = field === undefined ? undefined : ageValue(field)
  const statements = new Map<string, number>()
  for (const { id, quote } of context.ageSentences) {
    const value = statedAge(quote, names)
    if (value !== undefined) statements.set(id, value)
  }
  const ages = new Set(statements.values())
  if (profileAge !== undefined) ages.add(profileAge)
  if (ages.size !== 1) return insufficient
  const value = ages.values().next().value
  const citations = sources.filter(({ id }) => statements.has(id))
  if (citations.length) return { status: 'answered', answer: '原文明确记载，' + (person?.name ?? question.subject) + '的年龄为' + value + '岁。',
    citations }
  if (!person || profileAge === undefined) return insufficient
  const related = sources.filter(({ id, quote }) => person.records.some(({ evidenceId }) => evidenceId === id) ||
    names.some((name) => name && quote.includes(name)))
  if (!related.length) return insufficient
  return { status: 'answered', answer: '已确认的人物资料记载，' + person.name + '的年龄为' + profileAge + '岁。原文出处用于定位人物。',
    citations: related }
}
