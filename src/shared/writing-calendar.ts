export type WritingPeriod = 'day' | 'week' | 'month'

export function localDate(date: Date): string {
  return [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-')
}

// 日期已按本地日入账，日历用 UTC 做日期运算以避开夏令时。
function calendarDate(date: string) {
  return new Date(`${date}T00:00:00Z`)
}

function dateKey(date: Date) {
  return date.toISOString().slice(0, 10)
}

export function shiftDays(date: string, days: number): string {
  const value = calendarDate(date)
  value.setUTCDate(value.getUTCDate() + days)
  return dateKey(value)
}

export function weekday(date: string): number {
  return (calendarDate(date).getUTCDay() + 6) % 7
}

export function periodRange(date: string, period: WritingPeriod) {
  if (period === 'day') return { start: date, end: date }
  if (period === 'week') {
    const start = shiftDays(date, -weekday(date))
    return { start, end: shiftDays(start, 6) }
  }
  const start = `${date.slice(0, 7)}-01`
  const next = calendarDate(start)
  next.setUTCMonth(next.getUTCMonth() + 1)
  return { start, end: shiftDays(dateKey(next), -1) }
}

export function summarizePeriod(days: ReadonlyMap<string, number>, { start, end }: ReturnType<typeof periodRange>) {
  let words = 0
  let activeDays = 0
  for (let date = start; date <= end; date = shiftDays(date, 1)) {
    const amount = days.get(date) ?? 0
    if (amount > 0) {
      words += amount
      activeDays++
    }
  }
  return { words, activeDays, speed: activeDays ? words / activeDays : null }
}

export function writingStreak(days: ReadonlyMap<string, number>, today: string): number {
  let date = days.has(today) ? today : shiftDays(today, -1)
  let count = 0
  while ((days.get(date) ?? 0) > 0) {
    count++
    date = shiftDays(date, -1)
  }
  return count
}

export function finishEstimate(days: ReadonlyMap<string, number>, today: string, words: number, goal: number | null) {
  const range = { start: shiftDays(today, -6), end: today }
  const recentWords = summarizePeriod(days, range).words
  const average = recentWords / 7
  const remaining = goal === null ? null : Math.max(0, goal - words)
  const duration = remaining === 0 ? 0 : remaining === null || average === 0 ? null : Math.ceil(remaining * 7 / recentWords)
  return { range, recentWords, average, remaining, duration }
}
