import type { GitKey } from './locales.ts'

/** Relative-time formatting bound to the locale dictionary. */
type T = (key: GitKey, params?: Record<string, string | number>) => string

/**
 * Relative age of a timestamp, coarsening from minutes to hours to days; a
 * timestamp at or after `now` reads as just now.
 * @param iso - an ISO-8601 string, an epoch-millisecond number, or null when the time is unknown.
 * @param now - the reference instant, in epoch milliseconds.
 * @param t - the panel's translate function.
 * @returns the localized relative label, or `''` when `iso` is null or unparseable.
 */
export function timeAgo(iso: string | number | null, now: number, t: T): string {
  if (iso === null) return ''
  const ms = typeof iso === 'number' ? iso : Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const diff = Math.max(0, now - ms)
  const min = Math.floor(diff / 60000)
  if (min < 1) return t('time.justNow')
  if (min < 60) return t('time.minutesAgo', { n: min })
  const hours = Math.floor(min / 60)
  if (hours < 24) return t('time.hoursAgo', { n: hours })
  const days = Math.floor(hours / 24)
  return t('time.daysAgo', { n: days })
}

/**
 * Absolute local time to the minute (YYYY-MM-DD HH:mm) for hover titles.
 * @param iso - an ISO-8601 string, an epoch-millisecond number, or null when the time is unknown.
 * @returns the local time without seconds, or `''` when `iso` is null or unparseable.
 */
export function absoluteTime(iso: string | number | null): string {
  if (iso === null) return ''
  const d = new Date(typeof iso === 'number' ? iso : Date.parse(iso))
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * Absolute local time to the second (YYYY-MM-DD HH:mm:ss) for detail views.
 * @param iso - an ISO-8601 string, an epoch-millisecond number, or null when the time is unknown.
 * @returns the local time including seconds, or `''` when `iso` is null or unparseable.
 */
export function absoluteDateTime(iso: string | number | null): string {
  if (iso === null) return ''
  const d = new Date(typeof iso === 'number' ? iso : Date.parse(iso))
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
