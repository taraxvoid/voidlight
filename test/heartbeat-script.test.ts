import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { handle } from '../src/app'
import type { Env } from '../src/config'
import { heartbeatKey } from '../src/heartbeat'

// Runs scripts/heartbeat.sh (curl + openssl) against the real handler, so a
// change to either side of the signing scheme fails here, not in production.
const SECRET = 'script-secret'
const store = new Map<string, string>()
const kv = {
    get: async (k: string) => {
        const v = store.get(k)
        return v === undefined ? null : JSON.parse(v)
    },
    put: async (k: string, v: string) => {
        store.set(k, v)
    },
} as unknown as KVNamespace
const env = {
    STATUS: kv,
    HEARTBEAT_INGEST_SECRET: SECRET,
    HEARTBEATS: [{ name: 'flock' }],
} as Env

let server: ReturnType<typeof Bun.serve>
let requests = 0
beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch: (r) => {
            requests++
            return handle(r, env)
        },
    })
})
afterAll(() => server.stop(true))

const run = async (source: string, secret: string | null = SECRET) => {
    const proc = Bun.spawn(
        [
            'sh',
            'scripts/heartbeat.sh',
            `http://127.0.0.1:${server.port}`,
            source,
        ],
        {
            stdout: 'pipe',
            stderr: 'pipe',
            env: {
                ...process.env,
                NO_PROXY: '*',
                no_proxy: '*',
                ...(secret === null ? {} : { HEARTBEAT_INGEST_SECRET: secret }),
            },
        },
    )
    return {
        code: await proc.exited,
        stderr: await new Response(proc.stderr).text(),
    }
}

describe('scripts/heartbeat.sh', () => {
    test('a signed beat is accepted and recorded', async () => {
        store.clear()
        expect((await run('flock')).code).toBe(0)
        expect(store.has(heartbeatKey('flock'))).toBe(true)
    })
    test('an unknown source fails (422) and records nothing', async () => {
        store.clear()
        expect((await run('other')).code).not.toBe(0)
        expect(store.size).toBe(0)
    })
    test('the wrong secret fails (401) and records nothing', async () => {
        store.clear()
        expect((await run('flock', 'wrong')).code).not.toBe(0)
        expect(store.size).toBe(0)
    })
    test('a missing secret fails before any request', async () => {
        const before = requests
        const r = await run('flock', null)
        expect(r.code).not.toBe(0)
        expect(requests).toBe(before)
    })
    test.each([
        ['a quote that would break the JSON', 'a"b'],
        ['an uppercase name', 'Flock'],
        ['a path', '../x'],
        ['an empty name', ''],
        ['a name over 30 characters', 'a'.repeat(31)],
    ])('rejects %s without sending anything', async (_label, source) => {
        const before = requests
        const r = await run(source)
        expect(r.code).toBe(2)
        expect(r.stderr).toContain('invalid source name')
        expect(requests).toBe(before)
    })
})
