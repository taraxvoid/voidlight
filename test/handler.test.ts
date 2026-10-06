import { describe, expect, test } from 'bun:test'
import { handle, LATEST, UPTIME_CRON } from '../src/app'
import type { Env } from '../src/config'

const kv = (value: unknown) =>
    ({
        get: async (key: string) => (key === LATEST ? value : null),
    }) as unknown as KVNamespace

const env = (value: unknown) => ({ STATUS: kv(value) }) as Env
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
        expect(await res.json<unknown>()).toEqual({ version: 1, spend: null })
        expect((await get('/status.json', env({}), 'POST')).status).toBe(405)
    })
    test('unknown badge is 404, pending before data', async () => {
        expect((await get('/badge/nope', env(null))).status).toBe(404)
        const res = await get('/badge/uptime', env(null))
        expect((await res.json<{ message: string }>()).message).toBe('pending')
    })
    test('uptime cron constant matches wrangler.jsonc', async () => {
        const text = await Bun.file('wrangler.jsonc').text()
        expect(text).toContain(`"${UPTIME_CRON}"`)
    })
})
