/** Uptime probes against the static target list, and their rollups. */
import type { UptimeConfig } from './config'
import { round } from './metrics'
import type { UptimeTarget } from './schema'

export interface Probe {
    ok: boolean
    status: number | null
    latencyMs: number | null
}

/** Up means any status below 400. Redirects are recorded, never followed. */
export const isUp = (status: number) => status < 400

export const probe = async (
    target: UptimeConfig,
    fetcher: typeof fetch = fetch,
): Promise<Probe> => {
    const started = Date.now()
    try {
        const res = await fetcher(target.url, {
            method: 'GET',
            redirect: 'manual',
            headers: { 'User-Agent': 'voidlight-uptime' },
            signal: AbortSignal.timeout(10_000),
        })
        // Only the status matters; don't buffer bodies.
        await res.body?.cancel()
        return {
            ok: isUp(res.status),
            status: res.status,
            latencyMs: Date.now() - started,
        }
    } catch {
        return { ok: false, status: null, latencyMs: null }
    }
}

const DAY = 86_400_000

export const recordProbes = async (
    db: D1Database,
    targets: UptimeConfig[],
    now: number,
    fetcher: typeof fetch = fetch,
): Promise<Probe[]> => {
    const results = await Promise.all(targets.map((t) => probe(t, fetcher)))
    await db.batch([
        ...results.map((r, i) =>
            db
                .prepare(
                    'INSERT INTO uptime_checks (target, checked_at, ok, status, latency_ms) VALUES (?, ?, ?, ?, ?)',
                )
                .bind(
                    (targets[i] as UptimeConfig).name,
                    now,
                    r.ok ? 1 : 0,
                    r.status,
                    r.latencyMs,
                ),
        ),
        db
            .prepare('DELETE FROM uptime_checks WHERE checked_at < ?')
            .bind(now - 35 * DAY),
    ])
    return results
}

interface Row {
    target: string
    ok: number
    status: number | null
    latency_ms: number | null
    checked_at: number
    up24: number | null
    up30: number | null
}

export const uptimeSummary = async (
    db: D1Database,
    targets: UptimeConfig[],
    now: number,
): Promise<UptimeTarget[]> => {
    const { results } = await db
        .prepare(
            `SELECT c.target, c.ok, c.status, c.latency_ms, c.checked_at,
                (SELECT AVG(ok) FROM uptime_checks WHERE target = c.target AND checked_at >= ?1) AS up24,
                (SELECT AVG(ok) FROM uptime_checks WHERE target = c.target AND checked_at >= ?2) AS up30
             FROM uptime_checks c
             WHERE c.checked_at = (SELECT MAX(checked_at) FROM uptime_checks WHERE target = c.target)`,
        )
        .bind(now - DAY, now - 30 * DAY)
        .all<Row>()
    const byName = new Map(results.map((r) => [r.target, r]))
    return targets.map((t) => {
        const r = byName.get(t.name)
        return {
            name: t.name,
            url: t.url,
            up: r ? r.ok === 1 : null,
            status: r?.status ?? null,
            latencyMs: r?.latency_ms ?? null,
            checkedAt: r ? new Date(r.checked_at).toISOString() : null,
            uptime24h: r?.up24 == null ? null : round(r.up24, 4),
            uptime30d: r?.up30 == null ? null : round(r.up30, 4),
        }
    })
}
