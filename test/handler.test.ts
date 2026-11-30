import { describe, expect, test } from 'bun:test'
import {
    handle,
    isStale,
    LATEST,
    STALE_AFTER,
    served,
    UPTIME,
    UPTIME_CRON,
} from '../src/app'
import type { Env } from '../src/config'
import type { StatusSnapshot, UptimeTarget } from '../src/schema'

const kv = (values: Record<string, unknown>) =>
    ({
        get: async (key: string) => values[key] ?? null,
    }) as unknown as KVNamespace

/** A bare value is the hourly snapshot; a record sets KV keys directly. */
const env = (value: unknown, extra: Record<string, unknown> = {}) =>
    ({ STATUS: kv({ [LATEST]: value, ...extra }) }) as Env
const get = (path: string, e: Env, method = 'GET') =>
    handle(new Request(`https://status.test${path}`, { method }), e)

describe('handler', () => {
    test('503 before the first snapshot', async () => {
        expect((await get('/status.json', env(null))).status).toBe(503)
    })
    test('serves the snapshot read-only and cacheable', async () => {
        const res = await get('/status.json', env({ version: 1 }))
        expect(res.status).toBe(200)
        expect(res.headers.get('cache-control')).toContain('max-age')
        expect(await res.json<unknown>()).toEqual({
            version: 1,
            spend: null,
            stale: true, // no generatedAt: an invalid date counts as stale
        })
        expect((await get('/status.json', env({}), 'POST')).status).toBe(405)
    })
    test('unknown badge is 404, pending before data', async () => {
        expect((await get('/badge/nope', env(null))).status).toBe(404)
        const res = await get('/badge/uptime', env(null))
        expect((await res.json<{ message: string }>()).message).toBe('pending')
    })
    test('served uptime comes from its own key', async () => {
        const e = env({ version: 1, uptime: [] }, { [UPTIME]: [{ name: 'a' }] })
        const body = await (await get('/status.json', e)).json<{
            uptime: unknown[]
        }>()
        expect(body.uptime).toEqual([{ name: 'a' }])
    })
    test('badges read the merged snapshot', async () => {
        const e = env(
            { version: 1, uptime: [] },
            { [UPTIME]: [{ name: 'a', uptime30d: 1 }] },
        )
        const res = await get('/badge/uptime', e)
        expect((await res.json<{ message: string }>()).message).toBe('100.00%')
    })
    test('served() keeps the snapshot uptime until the key exists', () => {
        const snap = {
            version: 1,
            uptime: [{ name: 'x' }],
        } as unknown as StatusSnapshot
        expect(served(snap, null, null, 0).uptime).toBe(snap.uptime)
    })
    test('served() prefers whichever uptime section has newer probes', () => {
        const at = (checkedAt: string) => [{ name: 'x', checkedAt }]
        const snap = {
            version: 1,
            uptime: at('2026-11-29T10:00:00Z'),
        } as unknown as StatusSnapshot
        const older = at('2026-11-29T09:00:00Z') as unknown as UptimeTarget[]
        const newer = at('2026-11-29T10:05:00Z') as unknown as UptimeTarget[]
        expect(served(snap, older, null, 0).uptime).toBe(snap.uptime)
        expect(served(snap, newer, null, 0).uptime).toBe(newer)
    })
    test('served() keeps the snapshot uptime when the key lacks a target', () => {
        const at = '2026-11-29T10:00:00Z'
        const snap = {
            version: 1,
            uptime: [
                { name: 'x', checkedAt: at },
                { name: 'new', checkedAt: null },
            ],
        } as unknown as StatusSnapshot
        const key = [
            { name: 'x', checkedAt: '2026-11-29T10:05:00Z' },
        ] as unknown as UptimeTarget[]
        expect(served(snap, key, null, 0).uptime).toBe(snap.uptime)
    })
    test('the uptime cron never writes status:latest', async () => {
        // Overlapping crons: an uptime tick during a long hourly run must leave
        // the new snapshot alone, so the uptime job may not touch LATEST at all.
        const source = await Bun.file('src/app.ts').text()
        const start = source.indexOf('export const refreshUptime')
        const end = source.indexOf('export const refreshAll')
        expect(start).toBeGreaterThan(-1)
        expect(source.slice(start, end)).not.toContain('LATEST')
    })
    test('stale exactly at the boundary: 3h is fresh, 3h + 1ms is stale', () => {
        const t = Date.parse('2026-11-26T00:00:00Z')
        const at = new Date(t).toISOString()
        expect(isStale(at, t + STALE_AFTER)).toBe(false)
        expect(isStale(at, t + STALE_AFTER + 1)).toBe(true)
        expect(isStale('nope', t)).toBe(true)
    })
    test('/status.json flags an old snapshot as stale', async () => {
        const old = { version: 1, generatedAt: '2020-01-01T00:00:00Z' }
        const fresh = { version: 1, generatedAt: new Date().toISOString() }
        const body = async (s: unknown) =>
            (await get('/status.json', env(s))).json<{ stale: boolean }>()
        expect((await body(old)).stale).toBe(true)
        expect((await body(fresh)).stale).toBe(false)
    })
    test('uptime cron constant matches wrangler.jsonc', async () => {
        const text = await Bun.file('wrangler.jsonc').text()
        expect(text).toContain(`"${UPTIME_CRON}"`)
    })
})
