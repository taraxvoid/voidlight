/**
 * Request handling and cron jobs. Kept out of src/index.ts because the Worker
 * entry module may only export handlers.
 */
import {
    DELIVERY_STATE,
    type DeliveryState,
    deliveryAlerts,
    emptyDelivery,
    emptyUptime,
    staleAlerts,
    UPTIME_STATE,
    type UptimeState,
    uptimeAlerts,
} from './alerts'
import { badge, badgeNames } from './badges'
import { collect, writeRollup } from './collect'
import { type Env, loadConfig } from './config'
import { daysLeft, domainsSection, refreshDomains } from './domains'
import {
    emptyHeartbeat,
    HEARTBEAT_MAX_BODY,
    HEARTBEAT_STATE,
    type HeartbeatSignal,
    type HeartbeatState,
    heartbeatAlerts,
    heartbeatKey,
    heartbeatsSection,
    parseHeartbeat,
} from './heartbeat'
import { dispatch } from './notify'
import type { StatusSnapshot, UptimeTarget } from './schema'
import {
    MAX_BODY,
    parseSpend,
    SPEND_KEY,
    type SpendSection,
    verify,
    view,
} from './spend'
import { recordProbes, uptimeSummary } from './uptime'

export const LATEST = 'status:latest'
/** The uptime section, written only by the 5-minute cron (see `served`). */
export const UPTIME = 'status:uptime'
export const UPTIME_CRON = '*/5 * * * *'

const HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff',
}

const json = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: HEADERS })

const latest = (env: Env) => env.STATUS.get<StatusSnapshot>(LATEST, 'json')

/** Two missed hourly collections plus slack. */
export const STALE_AFTER = 3 * 3_600_000

/** Is a snapshot generated at `generatedAt` stale? An invalid date is. */
export const isStale = (generatedAt: string, now: number): boolean => {
    const at = Date.parse(generatedAt)
    return Number.isNaN(at) || now - at > STALE_AFTER
}

/** Latest probe time in an uptime section (ISO strings sort by time). */
const newest = (targets: UptimeTarget[]) =>
    targets.reduce((max, t) => {
        const at = t.checkedAt ?? ''
        return at > max ? at : max
    }, '')

/**
 * Whether the uptime key may replace the hourly snapshot's section: it must
 * cover every target the snapshot has (a newly added target shows up in the
 * hourly run before the next uptime tick) and be at least as fresh (a
 * stalled uptime cron can't pin old probe state).
 */
const keyWins = (key: UptimeTarget[], hourly: UptimeTarget[]) => {
    const names = new Set(key.map((t) => t.name))
    return (
        hourly.every((t) => names.has(t.name)) && newest(key) >= newest(hourly)
    )
}

/**
 * The snapshot as served: `status:latest` has one writer (the hourly cron),
 * and the sections other jobs own are merged in here instead. The uptime key
 * wins when `keyWins`; otherwise, or without the key, the snapshot's stands.
 */
export const served = (
    snapshot: StatusSnapshot,
    uptime: UptimeTarget[] | null,
    spend: SpendSection | null,
    now: number,
): StatusSnapshot => ({
    ...snapshot,
    ...(uptime && keyWins(uptime, snapshot.uptime ?? []) ? { uptime } : {}),
    spend: spend ? view(spend, now) : null,
    stale: isStale(snapshot.generatedAt, now),
})

const servedSnapshot = async (env: Env, now: number) => {
    const [snapshot, uptime, spend] = await Promise.all([
        latest(env),
        env.STATUS.get<UptimeTarget[]>(UPTIME, 'json'),
        env.STATUS.get<SpendSection>(SPEND_KEY, 'json'),
    ])
    return snapshot ? served(snapshot, uptime, spend, now) : null
}

/**
 * POST /ingest/spend: the only write endpoint. Disabled (404) unless
 * SPEND_INGEST_SECRET is set; signed and timestamped; body re-validated.
 */
const ingestSpend = async (request: Request, env: Env, now: number) => {
    const secret = env.SPEND_INGEST_SECRET
    if (!secret) return json({ error: 'not found' }, 404)
    const length = Number(request.headers.get('content-length') ?? '0')
    if (length > MAX_BODY) return json({ error: 'too large' }, 413)
    const body = await request.text()
    if (body.length > MAX_BODY) return json({ error: 'too large' }, 413)
    const ok = await verify(
        secret,
        request.headers.get('x-voidlight-timestamp'),
        request.headers.get('x-voidlight-signature'),
        body,
        now,
    )
    if (!ok) return json({ error: 'unauthorized' }, 401)
    let parsed: SpendSection | null = null
    try {
        parsed = parseSpend(JSON.parse(body))
    } catch {
        parsed = null
    }
    if (!parsed) return json({ error: 'invalid' }, 422)
    await env.STATUS.put(SPEND_KEY, JSON.stringify(parsed))
    return new Response(null, { status: 204 })
}

/** Last-received time per configured heartbeat source, from KV. */
const heartbeatSignals = async (
    env: Env,
    sources: ReturnType<typeof loadConfig>['heartbeats'],
): Promise<HeartbeatSignal[]> =>
    Promise.all(
        sources.map(async (h) => ({
            name: h.name,
            public: h.public,
            staleAfterMinutes: h.staleAfterMinutes,
            lastSeen: await env.STATUS.get<number>(
                heartbeatKey(h.name),
                'json',
            ),
        })),
    )

/**
 * POST /ingest/heartbeat: a signed "alive" from a configured source. Disabled
 * (404) unless HEARTBEAT_INGEST_SECRET is set. Stores only the receive time.
 */
const ingestHeartbeat = async (request: Request, env: Env, now: number) => {
    const secret = env.HEARTBEAT_INGEST_SECRET
    if (!secret) return json({ error: 'not found' }, 404)
    const length = Number(request.headers.get('content-length') ?? '0')
    if (length > HEARTBEAT_MAX_BODY) return json({ error: 'too large' }, 413)
    const body = await request.text()
    if (body.length > HEARTBEAT_MAX_BODY)
        return json({ error: 'too large' }, 413)
    const ok = await verify(
        secret,
        request.headers.get('x-voidlight-timestamp'),
        request.headers.get('x-voidlight-signature'),
        body,
        now,
    )
    if (!ok) return json({ error: 'unauthorized' }, 401)
    let beat: ReturnType<typeof parseHeartbeat> = null
    try {
        beat = parseHeartbeat(JSON.parse(body))
    } catch {
        beat = null
    }
    if (!beat) return json({ error: 'invalid' }, 422)
    const known = loadConfig(env).heartbeats.some((h) => h.name === beat.source)
    if (!known) return json({ error: 'invalid' }, 422)
    await env.STATUS.put(heartbeatKey(beat.source), JSON.stringify(now))
    return new Response(null, { status: 204 })
}

export const handle = async (request: Request, env: Env, now = Date.now()) => {
    const { pathname } = new URL(request.url)
    if (pathname === '/ingest/spend') {
        return request.method === 'POST'
            ? ingestSpend(request, env, now)
            : new Response(null, { status: 405, headers: { Allow: 'POST' } })
    }
    if (pathname === '/ingest/heartbeat') {
        return request.method === 'POST'
            ? ingestHeartbeat(request, env, now)
            : new Response(null, { status: 405, headers: { Allow: 'POST' } })
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405, headers: { Allow: 'GET' } })
    }

    if (pathname === '/') {
        return json({
            status: '/status.json',
            badges: badgeNames.map((name) => `/badge/${name}`),
            source: 'https://github.com/taraxvoid/voidlight',
        })
    }

    if (pathname === '/status.json') {
        const sources = loadConfig(env).heartbeats
        const [snapshot, signals] = await Promise.all([
            servedSnapshot(env, now),
            heartbeatSignals(env, sources),
        ])
        return snapshot
            ? json({
                  ...snapshot,
                  ...(signals.length > 0
                      ? { heartbeats: heartbeatsSection(signals, now) }
                      : {}),
              })
            : json({ error: 'no snapshot yet' }, 503)
    }

    const match = /^\/badge\/([a-z0-9-]+)$/.exec(pathname)
    if (match?.[1] && badgeNames.includes(match[1])) {
        const snapshot = await servedSnapshot(env, now)
        if (!snapshot) {
            return json({
                schemaVersion: 1,
                label: match[1],
                message: 'pending',
                color: 'lightgrey',
            })
        }
        return json(badge(match[1], snapshot))
    }

    return json({ error: 'not found' }, 404)
}

// Each cron owns one alert-state key, so the two never overwrite each other.
const state = async <T>(env: Env, key: string, empty: () => T) =>
    (await env.STATUS.get<T>(key, 'json')) ?? empty()

export const refreshUptime = async (env: Env, now: number) => {
    const config = loadConfig(env)
    const probes = await recordProbes(env.DB, config.targets, now)

    const prev = await state<UptimeState>(env, UPTIME_STATE, emptyUptime)
    const up = uptimeAlerts(
        prev,
        config.targets.map((t, i) => ({
            name: t.name,
            url: t.url,
            ok: probes[i]?.ok ?? false,
            status: probes[i]?.status ?? null,
        })),
    )
    // Read status:latest for its age only; this cron never writes it (#8).
    // No snapshot yet is not stale: there is nothing to grey out.
    const snapshot = await latest(env)
    const stale = staleAlerts(
        { ...up.state, stale: prev.stale },
        snapshot ? isStale(snapshot.generatedAt, now) : false,
    )
    await env.STATUS.put(UPTIME_STATE, JSON.stringify(stale.state))
    const alerts = [...up.alerts, ...stale.alerts]

    // Heartbeats are checked on the same 5-minute tick, with their own state
    // key so the two never overwrite each other.
    const beats = heartbeatAlerts(
        await state<HeartbeatState>(env, HEARTBEAT_STATE, emptyHeartbeat),
        await heartbeatSignals(env, config.heartbeats),
        now,
    )
    await env.STATUS.put(HEARTBEAT_STATE, JSON.stringify(beats.state))
    await dispatch(env, [...alerts, ...beats.alerts], now, 'uptime')

    // Its own key, never status:latest: the hourly collection can still be
    // running at this tick, and a read-modify-write here would put the
    // previous hour's snapshot back over the new one.
    await env.STATUS.put(
        UPTIME,
        JSON.stringify(await uptimeSummary(env.DB, config.targets, now)),
    )
}

export const refreshAll = async (env: Env, now: number) => {
    const config = loadConfig(env)
    const { snapshot, repoSignals } = await collect(env, config, now)

    let domains: Awaited<ReturnType<typeof refreshDomains>> = null
    try {
        domains = await refreshDomains(env.STATUS, config.domains, now)
    } catch (error) {
        snapshot.warnings.push('Domain expiry could not be checked')
        console.error('domains', error)
    }
    snapshot.domains = domains ? domainsSection(domains, now) : null

    await env.STATUS.put(LATEST, JSON.stringify(snapshot))
    await writeRollup(env.DB, snapshot)

    const { alerts, state: next } = deliveryAlerts(
        await state<DeliveryState>(env, DELIVERY_STATE, emptyDelivery),
        repoSignals.map((r) => ({ key: r.repo, public: r.public, red: r.red })),
        domains
            ? domains.checks.map((c) => ({
                  key: c.name,
                  public: c.public,
                  daysLeft: daysLeft(c.expiresAt, now),
              }))
            : null,
    )
    await env.STATUS.put(DELIVERY_STATE, JSON.stringify(next))
    await dispatch(env, alerts, now, 'delivery')
}
