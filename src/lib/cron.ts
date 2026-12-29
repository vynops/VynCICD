/** Minimal 5-field cron (minute hour day-of-month month day-of-week) with Vixie-cron day semantics. */
export interface CronSchedule {
  minutes: Set<number>
  hours: Set<number>
  days: Set<number>
  months: Set<number>
  weekdays: Set<number>
  dayRestricted: boolean
  weekdayRestricted: boolean
}

const MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *',
}

function parseField(field: string, min: number, max: number, label: string): Set<number> {
  const values = new Set<number>()
  for (const part of field.split(',')) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part)
    if (!match) throw new Error(`Invalid ${label} "${part}".`)
    const step = match[4] ? Number(match[4]) : 1
    let start = min
    let end = max
    if (match[2] !== undefined) {
      start = Number(match[2])
      end = match[3] !== undefined ? Number(match[3]) : (match[4] ? max : start)
    }
    if (step < 1 || start < min || end > max || start > end) throw new Error(`${label} "${part}" is out of range ${min}-${max}.`)
    for (let v = start; v <= end; v += step) values.add(v)
  }
  return values
}

export function parseCron(expression: string): CronSchedule {
  const expr = MACROS[expression.trim().toLowerCase()] ?? expression.trim()
  const fields = expr.split(/\s+/)
  if (fields.length !== 5) throw new Error('Cron expressions need 5 fields: minute hour day-of-month month day-of-week.')
  const weekdays = parseField(fields[4], 0, 7, 'day-of-week')
  if (weekdays.has(7)) { weekdays.delete(7); weekdays.add(0) }
  return {
    minutes: parseField(fields[0], 0, 59, 'minute'),
    hours: parseField(fields[1], 0, 23, 'hour'),
    days: parseField(fields[2], 1, 31, 'day-of-month'),
    months: parseField(fields[3], 1, 12, 'month'),
    weekdays,
    dayRestricted: fields[2] !== '*',
    weekdayRestricted: fields[4] !== '*',
  }
}

export function validateCron(expression: string): string | null {
  try { parseCron(expression); return null } catch (error) { return error instanceof Error ? error.message : 'Invalid cron expression.' }
}

/** Keep the pipeline's trigger list in step with whether it has a schedule. */
export function withScheduleTrigger<T extends string>(triggerOn: T[] | undefined, scheduled: boolean): T[] {
  const rest = (triggerOn ?? []).filter(t => t !== 'schedule')
  return scheduled ? [...rest, 'schedule' as T] : rest
}

const WEEKDAY: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

/** Wall-clock parts of a date in an IANA timezone (falls back to UTC for unknown zones). */
export function zonedParts(date: Date, timeZone = 'UTC') {
  let fmt: Intl.DateTimeFormat
  try {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
  } catch {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hourCycle: 'h23', weekday: 'short', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
  }
  const parts = Object.fromEntries(fmt.formatToParts(date).map(p => [p.type, p.value]))
  return {
    minute: Number(parts.minute), hour: Number(parts.hour), day: Number(parts.day),
    month: Number(parts.month), weekday: WEEKDAY[parts.weekday] ?? 0,
  }
}

export function cronMatches(schedule: CronSchedule, date: Date, timeZone = 'UTC'): boolean {
  const t = zonedParts(date, timeZone)
  if (!schedule.minutes.has(t.minute) || !schedule.hours.has(t.hour) || !schedule.months.has(t.month)) return false
  const dayOk = schedule.days.has(t.day)
  const weekdayOk = schedule.weekdays.has(t.weekday)
  if (schedule.dayRestricted && schedule.weekdayRestricted) return dayOk || weekdayOk
  return dayOk && weekdayOk
}
