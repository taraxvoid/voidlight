/**
 * Dead-man's-switch heartbeats for systems voidlight cannot probe, such as the
 * flock runner cluster (nothing public to hit). The system pushes a signed
 * "I'm alive" every few minutes to POST /ingest/heartbeat; voidlight alerts
 * when the pushes stop and again when they resume.
 *
 * Sources come only from config (HEARTBEATS, PRIVATE_HEARTBEATS), never from a
 * request: an unknown source is rejected, so a caller can't create state.
 * The receive time is voidlight's own clock; the sender's body carries no time.
 */
import { type Alert, incidentKey } from './alerts'
import type { HeartbeatsSection } from './schema'

export interface HeartbeatConfig {
    name: string
    /** Minutes of silence before the source counts as down. */
    staleAfterMinutes: number
    /** Named in output only when true. */
    public: boolean
}

/** What a sender posts: exactly this, nothing else. */
export interface HeartbeatBody {
    version: 1
    source: string
}

export const HEARTBEAT_PREFIX = 'heartbeat:'
export const HEARTBEAT_STATE = 'alerts:heartbeat'
export const HEARTBEAT_MAX_BODY = 512
/** Senders beat every 5 minutes; this tolerates two missed beats and a bit. */
export const DEFAULT_STALE_MINUTES = 15
/** Below this, ordinary cron jitter would flap the alert. */
export const MIN_STALE_MINUTES = 10

export const heartbeatKey = (name: string) => `${HEARTBEAT_PREFIX}${name}`

const SOURCE = /^[a-z0-9-]{1,30}$/

export const isSourceName = (value: unknown): value is string =>
    typeof value === 'string' && SOURCE.test(value)

/** The payload if it is exactly a HeartbeatBody, else null. */
export const parseHeartbeat = (value: unknown): HeartbeatBody | null => {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return null
    const keys = Object.keys(value)
    const v = value as Record<string, unknown>
    if (keys.length !== 2 || !('version' in v) || !('source' in v)) return null
    if (v.version !== 1 || !isSourceName(v.source)) return null
    return { version: 1, source: v.source }
}

export interface HeartbeatSignal {
    name: string
    public: boolean
    staleAfterMinutes: number
    /** Epoch ms of the last heartbeat; null if none was ever received. */
    lastSeen: number | null
}

/** Up while the last beat is recent; null (unknown) before the first one. */
export const isUp = (s: HeartbeatSignal, now: number): boolean | null =>
    s.lastSeen === null
        ? null
        : now - s.lastSeen <= s.staleAfterMinutes * 60_000

/**
 * The status.json section. Private sources are never named: a count and how
 * many of them are down.
 */
export const heartbeatsSection = (
    signals: HeartbeatSignal[],
    now: number,
): HeartbeatsSection => ({
    named: signals
        .filter((s) => s.public)
        .map((s) => ({
            name: s.name,
            lastSeen:
                s.lastSeen === null ? null : new Date(s.lastSeen).toISOString(),
            up: isUp(s, now),
        })),
    privateCount: signals.filter((s) => !s.public).length,
    privateDown: signals.filter((s) => !s.public && isUp(s, now) === false)
        .length,
})

export interface HeartbeatState {
    down: Record<string, boolean>
}

export const emptyHeartbeat = (): HeartbeatState => ({ down: {} })

/**
 * Alerts on a change of state only. A source that has never checked in is
 * unknown, not down: turning heartbeats on before the sender exists must not
 * page. Once a source has been seen, silence pages.
 */
export const heartbeatAlerts = (
    prev: HeartbeatState,
    signals: HeartbeatSignal[],
    now: number,
): { alerts: Alert[]; state: HeartbeatState } => {
    const state = emptyHeartbeat()
    const alerts: Alert[] = []
    for (const s of signals) {
        const up = isUp(s, now)
        const wasDown = prev.down[s.name] === true
        // Unknown: carry the previous state forward unchanged.
        const isDown = up === null ? wasDown : !up
        state.down[s.name] = isDown
        const label = s.public ? s.name : 'A private service'
        if (isDown && !wasDown) {
            alerts.push({
                title: `${label} stopped checking in`,
                body: `No heartbeat for over ${s.staleAfterMinutes} minutes${s.public ? ` from ${s.name}` : ''}.`,
                priority: 'urgent',
                tags: ['rotating_light'],
                incident: {
                    key: incidentKey('heartbeat', s.name, s.public),
                    opens: true,
                },
            })
        } else if (wasDown && !isDown) {
            alerts.push({
                title: `${label} is checking in again`,
                body: 'Heartbeats have resumed.',
                priority: 'default',
                tags: ['white_check_mark'],
                severity: 'notify',
                incident: {
                    key: incidentKey('heartbeat', s.name, s.public),
                    opens: false,
                },
            })
        }
    }
    return { alerts, state }
}
