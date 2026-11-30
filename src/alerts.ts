/**
 * Push alerts on state changes only: a site going down or coming back, a
 * default branch going red or green, a domain crossing an expiry threshold.
 * The rules are pure (state in, alerts and next state out); KV holds the
 * state and src/ntfy.ts sends. Private repositories and domains are never
 * named in an alert, same as in /status.json.
 */

/** Consecutive failed probes (5 minutes apart) before a site counts as down. */
export const DOWN_AFTER = 2
/** Days-left thresholds, each alerted once per registration period. */
export const EXPIRY_THRESHOLDS = [30, 14, 7, 1] as const

export const UPTIME_STATE = 'alerts:uptime'
export const DELIVERY_STATE = 'alerts:delivery'

export type Priority = 'default' | 'high' | 'urgent'

/** How an alert is routed (src/routing.ts). */
export type Severity = 'page' | 'notify' | 'digest'

export interface Alert {
    /** ASCII only: ntfy reads it from an HTTP header. */
    title: string
    body: string
    priority: Priority
    tags: string[]
    /** Overrides the severity derived from priority (urgent=page, high=notify, else digest). */
    severity?: Severity
    /**
     * Pairs a problem alert (`opens`) with its recovery, so trimming the retry
     * list never keeps a recovery whose problem alert it dropped. Never sent.
     */
    incident?: { key: string; opens: boolean }
}

/**
 * An incident key that never names a private repo or service, even in KV:
 * public names stand, private ones become a short FNV-1a hash.
 */
export const incidentKey = (kind: string, name: string, isPublic: boolean) => {
    if (isPublic) return `${kind}:${name}`
    let h = 0x811c9dc5
    for (let i = 0; i < name.length; i++) {
        h ^= name.charCodeAt(i)
        h = Math.imul(h, 0x01000193)
    }
    return `${kind}:#${(h >>> 0).toString(16)}`
}

export interface UptimeState {
    failures: Record<string, number>
    down: Record<string, boolean>
    /** Whether the hourly snapshot was stale at the last check (staleAlerts). */
    stale?: boolean
}

export interface DeliveryState {
    red: Record<string, boolean>
    /** Lowest threshold already alerted per domain. */
    expiry: Record<string, number>
}

export const emptyUptime = (): UptimeState => ({ failures: {}, down: {} })
export const emptyDelivery = (): DeliveryState => ({ red: {}, expiry: {} })

export interface ProbeSignal {
    name: string
    url: string
    ok: boolean
    status: number | null
}

export const uptimeAlerts = (
    prev: UptimeState,
    probes: ProbeSignal[],
): { alerts: Alert[]; state: UptimeState } => {
    const state = emptyUptime()
    const alerts: Alert[] = []
    for (const p of probes) {
        const failures = p.ok ? 0 : (prev.failures[p.name] ?? 0) + 1
        const wasDown = prev.down[p.name] === true
        const isDown = failures >= DOWN_AFTER || (wasDown && !p.ok)
        state.failures[p.name] = failures
        state.down[p.name] = isDown
        if (isDown && !wasDown) {
            alerts.push({
                title: `${p.name} is down`,
                body: `${p.url} failed ${failures} probes in a row (${p.status === null ? 'no response' : `HTTP ${p.status}`}).`,
                priority: 'urgent',
                tags: ['rotating_light'],
                incident: { key: `uptime:${p.name}`, opens: true },
            })
        } else if (wasDown && p.ok) {
            alerts.push({
                title: `${p.name} is back up`,
                body: `${p.url} answered HTTP ${p.status}.`,
                priority: 'default',
                tags: ['white_check_mark'],
                severity: 'notify',
                incident: { key: `uptime:${p.name}`, opens: false },
            })
        }
    }
    return { alerts, state }
}

/**
 * The hourly snapshot going stale or fresh again, alerted on the transition
 * only. No prior state counts as fresh, so a first run alerts nothing.
 */
export const staleAlerts = (
    prev: UptimeState,
    stale: boolean,
): { alerts: Alert[]; state: UptimeState } => {
    const was = prev.stale === true
    const state = { ...prev, stale }
    if (stale && !was)
        return {
            state,
            alerts: [
                {
                    title: 'voidlight data is stale',
                    body: 'No successful hourly collection for over 3 hours; /status.json and badges are greyed out.',
                    priority: 'high',
                    tags: ['hourglass'],
                    incident: { key: 'stale', opens: true },
                },
            ],
        }
    if (!stale && was)
        return {
            state,
            alerts: [
                {
                    title: 'voidlight data is fresh again',
                    body: 'The hourly collection succeeded; /status.json and badges are current.',
                    priority: 'default',
                    tags: ['white_check_mark'],
                    severity: 'notify',
                    incident: { key: 'stale', opens: false },
                },
            ],
        }
    return { state, alerts: [] }
}

export interface RepoSignal {
    /** Internal key (owner/name); kept in KV, never sent. */
    key: string
    public: boolean
    red: boolean
}

const repoLabel = (r: RepoSignal) => (r.public ? r.key : 'A private repo')

export interface DomainSignal {
    key: string
    public: boolean
    daysLeft: number | null
}

const threshold = (days: number) =>
    [...EXPIRY_THRESHOLDS].reverse().find((t) => days <= t)

export const deliveryAlerts = (
    prev: DeliveryState,
    repos: RepoSignal[],
    domains: DomainSignal[] | null,
): { alerts: Alert[]; state: DeliveryState } => {
    const state: DeliveryState = { red: {}, expiry: { ...prev.expiry } }
    const alerts: Alert[] = []

    for (const r of repos) {
        const was = prev.red[r.key]
        state.red[r.key] = r.red
        if (r.red && was !== true) {
            alerts.push({
                title: `${repoLabel(r)}: default branch is red`,
                body: `The pipeline failed on the default branch${r.public ? ` of ${r.key}` : ''}.`,
                priority: 'high',
                tags: ['x'],
                incident: {
                    key: incidentKey('ci', r.key, r.public),
                    opens: true,
                },
            })
        } else if (!r.red && was === true) {
            alerts.push({
                title: `${repoLabel(r)}: back to green`,
                body: 'The default branch pipeline passed again.',
                priority: 'default',
                tags: ['white_check_mark'],
                severity: 'notify',
                incident: {
                    key: incidentKey('ci', r.key, r.public),
                    opens: false,
                },
            })
        }
    }

    // null: domains were not checked this run; keep their state as is.
    if (domains !== null) {
        state.expiry = {}
        for (const d of domains) {
            if (d.daysLeft === null) {
                if (prev.expiry[d.key] !== undefined)
                    state.expiry[d.key] = prev.expiry[d.key] as number
                continue
            }
            const t = threshold(d.daysLeft)
            // Past every threshold (renewed): forget, so the next period alerts.
            if (t === undefined) continue
            const last = prev.expiry[d.key]
            state.expiry[d.key] = last === undefined ? t : Math.min(t, last)
            if (last !== undefined && t >= last) continue
            const name = d.public ? d.key : 'A private domain'
            alerts.push({
                title: `${name} expires in ${d.daysLeft} ${d.daysLeft === 1 ? 'day' : 'days'}`,
                body: 'Renew the registration (or confirm auto-renew is on).',
                priority:
                    d.daysLeft <= 1
                        ? 'urgent'
                        : d.daysLeft <= 7
                          ? 'high'
                          : 'default',
                tags: ['hourglass'],
            })
        }
    }
    return { alerts, state }
}
