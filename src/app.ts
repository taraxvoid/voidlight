/**
 * Request handling and cron jobs. Kept out of src/index.ts because the Worker
 * entry module may only export handlers.
 */
import { badge, badgeNames } from './badges'
import { collect, writeRollup } from './collect'
import { type Env, loadConfig } from './config'
import type { StatusSnapshot } from './schema'
import { recordProbes, uptimeSummary } from './uptime'

export const LATEST = 'status:latest'
export const UPTIME_CRON = '*/5 * * * *'

const HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff',
}

const json = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: HEADERS })

const latest = (env: Env) => env.STATUS.get<StatusSnapshot>(LATEST, 'json')

export const handle = async (request: Request, env: Env) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405, headers: { Allow: 'GET' } })
    }
    const { pathname } = new URL(request.url)

    if (pathname === '/') {
        return json({
            status: '/status.json',
            badges: badgeNames.map((name) => `/badge/${name}`),
            source: 'https://github.com/taraxvoid/voidlight',
        })
    }

    if (pathname === '/status.json') {
        const snapshot = await latest(env)
        return snapshot
            ? json(snapshot)
            : json({ error: 'no snapshot yet' }, 503)
    }

    const match = /^\/badge\/([a-z0-9-]+)$/.exec(pathname)
    if (match?.[1] && badgeNames.includes(match[1])) {
        const snapshot = await latest(env)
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

export const refreshUptime = async (env: Env, now: number) => {
    const config = loadConfig(env)
    await recordProbes(env.DB, config.targets, now)
    const snapshot = await latest(env)
    if (!snapshot) return
    snapshot.uptime = await uptimeSummary(env.DB, config.targets, now)
    await env.STATUS.put(LATEST, JSON.stringify(snapshot))
}

export const refreshAll = async (env: Env, now: number) => {
    const snapshot = await collect(env, loadConfig(env), now)
    await env.STATUS.put(LATEST, JSON.stringify(snapshot))
    await writeRollup(env.DB, snapshot)
}
