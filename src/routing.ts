/**
 * Alert routing by severity and attention window. Pure: state and clock in,
 * alerts to send and next state out. src/notify.ts holds the state in KV and
 * delivers.
 *
 *   page    always delivered at once (site down, cluster dark)
 *   notify  delivered at once inside an attention window, held outside it,
 *           and flushed when the window next opens
 *   digest  held and sent as one message at most once per DIGEST_EVERY_MS,
 *           inside a window
 *
 * With no window configured, everything is delivered at once as before, so
 * turning this on is a config change, not a behaviour change by default.
 */
import type { Alert, Severity } from './alerts'

/** Severity of an alert: explicit if set, else derived from its priority. */
export const severityOf = (a: Alert): Severity =>
    a.severity ??
    (a.priority === 'urgent'
        ? 'page'
        : a.priority === 'high'
          ? 'notify'
          : 'digest')

export interface AttentionWindow {
    /** IANA name, e.g. "America/Chicago". */
    timezone: string
    /** 0 = Sunday .. 6 = Saturday. Default: every day. */
    days: number[]
    /** Minutes after local midnight; start < end (no overnight windows). */
    startMinute: number
    endMinute: number
}

export interface Held {
    alert: Alert
    /** Epoch ms when it was held. */
    at: number
}

export interface HeldState {
    held: Held[]
    /** Epoch ms of the last digest sent; null if none yet. */
    digestAt: number | null
}

export const emptyHeld = (): HeldState => ({ held: [], digestAt: null })

/**
 * One held queue per cron, like every other alert-state key here, so the
 * hourly and 5-minute jobs never overwrite each other's read-modify-write.
 */
export type Scope = 'uptime' | 'delivery'
export const heldKey = (scope: Scope) => `alerts:held:${scope}`
export const MAX_HELD = 50
/** At most one digest per this long (a little under a day, so a daily window
 * that opens a few minutes earlier tomorrow still gets one). */
export const DIGEST_EVERY_MS = 20 * 3_600_000

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

const minutes = (value: unknown): number => {
    const m = typeof value === 'string' ? HHMM.exec(value) : null
    if (!m) throw new Error('invalid attention window time')
    return Number(m[1]) * 60 + Number(m[2])
}

/**
 * ATTENTION_WINDOW: one window or an array, each
 * { timezone, start: "08:00", end: "22:00", days?: [1,2,3,4,5] }.
 * Returns null when unset (no holding). Throws on anything malformed so the
 * caller can fail open (deliver everything) rather than silently hold.
 */
export const parseWindows = (value: unknown): AttentionWindow[] | null => {
    if (value === undefined || value === null) return null
    if (typeof value === 'string' && value.trim() === '') return null
    const raw = typeof value === 'string' ? JSON.parse(value) : value
    const list: unknown[] = Array.isArray(raw) ? raw : [raw]
    if (list.length === 0 || list.length > 4)
        throw new Error('invalid attention window list')
    return list.map((w) => {
        if (typeof w !== 'object' || w === null || Array.isArray(w))
            throw new Error('invalid attention window')
        const o = w as Record<string, unknown>
        if (typeof o.timezone !== 'string')
            throw new Error('invalid attention window timezone')
        // Throws RangeError for an unknown zone.
        new Intl.DateTimeFormat('en-US', { timeZone: o.timezone })
        const days = o.days ?? [0, 1, 2, 3, 4, 5, 6]
        if (
            !Array.isArray(days) ||
            days.length === 0 ||
            !days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)
        )
            throw new Error('invalid attention window days')
        const startMinute = minutes(o.start)
        const endMinute = minutes(o.end)
        if (startMinute >= endMinute)
            throw new Error('attention window must end after it starts')
        return {
            timezone: o.timezone,
            days: days as number[],
            startMinute,
            endMinute,
        }
    })
}

/** Is `now` inside any window, in each window's own timezone? */
export const inWindow = (windows: AttentionWindow[], now: number): boolean =>
    windows.some((w) => {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: w.timezone,
            weekday: 'short',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
        }).formatToParts(new Date(now))
        const get = (type: string) =>
            parts.find((p) => p.type === type)?.value ?? ''
        const day = DAYS.indexOf(get('weekday'))
        const minute = Number(get('hour')) * 60 + Number(get('minute'))
        return (
            w.days.includes(day) &&
            minute >= w.startMinute &&
            minute < w.endMinute
        )
    })

const bundle = (title: string, items: Held[], priority: Alert['priority']) => ({
    title,
    body: items.map((h) => `- ${h.alert.title}`).join('\n'),
    priority,
    tags: ['bell'],
})

export interface Routed {
    send: Alert[]
    state: HeldState
}

export const route = (
    prev: HeldState,
    incoming: Alert[],
    now: number,
    windows: AttentionWindow[] | null,
): Routed => {
    // No window configured (never set, removed, or malformed and ignored):
    // deliver at once and hold nothing. Anything already held is released
    // first, as one message, so changing the config never loses an alert.
    if (windows === null) {
        const released =
            prev.held.length === 1 && prev.held[0]
                ? [prev.held[0].alert]
                : prev.held.length > 1
                  ? [
                        bundle(
                            `${prev.held.length} held alerts released`,
                            prev.held,
                            'high',
                        ),
                    ]
                  : []
        return { send: [...released, ...incoming], state: emptyHeld() }
    }

    const send: Alert[] = []
    let held = [...prev.held]
    for (const alert of incoming) {
        if (severityOf(alert) === 'page') send.push(alert)
        else held.push({ alert, at: now })
    }

    let digestAt = prev.digestAt
    if (inWindow(windows, now)) {
        const notify = held.filter((h) => severityOf(h.alert) === 'notify')
        if (notify.length === 1 && notify[0]) send.push(notify[0].alert)
        else if (notify.length > 1)
            send.push(
                bundle(
                    `${notify.length} alerts while you were away`,
                    notify,
                    'high',
                ),
            )
        held = held.filter((h) => severityOf(h.alert) !== 'notify')

        const digest = held.filter((h) => severityOf(h.alert) === 'digest')
        if (
            digest.length > 0 &&
            (digestAt === null || now - digestAt >= DIGEST_EVERY_MS)
        ) {
            send.push(
                bundle(`Digest: ${digest.length} items`, digest, 'default'),
            )
            held = held.filter((h) => severityOf(h.alert) !== 'digest')
            digestAt = now
        }
    }

    // Bound the queue: keep the newest, and shed digest items first.
    if (held.length > MAX_HELD) {
        const keep = held
            .map((h, i) => ({ h, i }))
            .sort(
                (a, b) =>
                    Number(severityOf(b.h.alert) === 'notify') -
                        Number(severityOf(a.h.alert) === 'notify') ||
                    b.h.at - a.h.at ||
                    b.i - a.i,
            )
            .slice(0, MAX_HELD)
            .sort((a, b) => a.i - b.i)
        held = keep.map((k) => k.h)
    }
    return { send, state: { held, digestAt } }
}
