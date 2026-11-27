import { describe, expect, test } from 'bun:test'
import { handle, LATEST, refreshUptime } from '../src/app'
import { type Env, loadConfig } from '../src/config'
import {
    DEFAULT_STALE_MINUTES,
    emptyHeartbeat,
    HEARTBEAT_STATE,
    type HeartbeatSignal,
    heartbeatAlerts,
    heartbeatKey,
    heartbeatsSection,
    isUp,
    parseHeartbeat,
} from '../src/heartbeat'
import { sign } from '../src/spend'

const SECRET = 'test-secret'
const NOW = Date.parse('2026-11-03T12:00:00.000Z')
const MIN = 60_000

const signal = (over: Partial<HeartbeatSignal> = {}): HeartbeatSignal => ({
    name: 'flock',
    public: true,
    staleAfterMinutes: DEFAULT_STALE_MINUTES,
    lastSeen: NOW - MIN,
    ...over,
})

describe('parseHeartbeat', () => {
    test('accepts exactly version and source', () => {
        expect(parseHeartbeat({ version: 1, source: 'flock' })).toEqual({
            version: 1,
            source: 'flock',
        })
    })
    test.each([
        ['an extra field', { version: 1, source: 'flock', note: 'hi' }],
        ['another version', { version: 2, source: 'flock' }],
        ['a source that is not a slug', { version: 1, source: 'Flock!' }],
        ['a missing source', { version: 1 }],
        ['an array', [1, 'flock']],
        ['null', null],
    ])('rejects %s', (_label, value) => {
        expect(parseHeartbeat(value)).toBeNull()
    })
})

describe('isUp', () => {
    test('unknown before the first beat, then fresh or stale', () => {
        expect(isUp(signal({ lastSeen: null }), NOW)).toBeNull()
        expect(isUp(signal(), NOW)).toBe(true)
        expect(isUp(signal({ lastSeen: NOW - 15 * MIN }), NOW)).toBe(true)
        expect(isUp(signal({ lastSeen: NOW - 15 * MIN - 1 }), NOW)).toBe(false)
    })
})

describe('heartbeatAlerts', () => {
    test('pages once when beats stop, once when they resume', () => {
        let state = emptyHeartbeat()
        const titles: string[] = []
        const steps = [
            NOW - MIN, // fresh
            NOW - 20 * MIN, // stale
            NOW - 25 * MIN, // still stale
            NOW - MIN, // back
        ]
        for (const lastSeen of steps) {
            const r = heartbeatAlerts(state, [signal({ lastSeen })], NOW)
            titles.push(...r.alerts.map((a) => a.title))
            state = r.state
        }
        expect(titles).toEqual([
            'flock stopped checking in',
            'flock is checking in again',
        ])
    })
    test('a source never seen is unknown, not down', () => {
        const r = heartbeatAlerts(
            emptyHeartbeat(),
            [signal({ lastSeen: null })],
            NOW,
        )
        expect(r.alerts).toEqual([])
        expect(r.state.down.flock).toBe(false)
    })
    test('unknown keeps a prior down state without re-alerting', () => {
        const r = heartbeatAlerts(
            { down: { flock: true } },
            [signal({ lastSeen: null })],
            NOW,
        )
        expect(r.alerts).toEqual([])
        expect(r.state.down.flock).toBe(true)
    })
    test('down alerts are urgent', () => {
        const [a] = heartbeatAlerts(
            emptyHeartbeat(),
            [signal({ lastSeen: NOW - 60 * MIN })],
            NOW,
        ).alerts
        expect(a?.priority).toBe('urgent')
    })
    test('never names a private source', () => {
        const stale = signal({
            name: 'secret-cluster',
            public: false,
            lastSeen: NOW - 60 * MIN,
        })
        const down = heartbeatAlerts(emptyHeartbeat(), [stale], NOW)
        const up = heartbeatAlerts(
            down.state,
            [{ ...stale, lastSeen: NOW }],
            NOW,
        )
        for (const a of [...down.alerts, ...up.alerts]) {
            expect(`${a.title} ${a.body}`).not.toContain('secret-cluster')
        }
        expect(down.alerts[0]?.title).toBe(
            'A private service stopped checking in',
        )
    })
})

describe('heartbeatsSection', () => {
    test('names public sources, counts private ones', () => {
        const section = heartbeatsSection(
            [
                signal(),
                signal({ name: 'hidden', public: false, lastSeen: null }),
                signal({
                    name: 'hidden2',
                    public: false,
                    lastSeen: NOW - 60 * MIN,
                }),
            ],
            NOW,
        )
        expect(section.named).toEqual([
            {
                name: 'flock',
                lastSeen: new Date(NOW - MIN).toISOString(),
                up: true,
            },
        ])
        expect(section.privateCount).toBe(2)
        expect(section.privateDown).toBe(1)
        expect(JSON.stringify(section)).not.toContain('hidden')
    })
})

describe('loadConfig: heartbeats', () => {
    const base = { WINDOW_DAYS: '30' } as Partial<Env>
    test('marks visibility by source and defaults the stale window', () => {
        const c = loadConfig({
            ...base,
            HEARTBEATS: [{ name: 'flock' }],
            PRIVATE_HEARTBEATS: '[{"name":"x","staleAfterMinutes":30}]',
        } as Env)
        expect(c.heartbeats).toEqual([
            { name: 'flock', staleAfterMinutes: 15, public: true },
            { name: 'x', staleAfterMinutes: 30, public: false },
        ])
    })
    test('rejects a name used twice, in one list or across both', () => {
        expect(() =>
            loadConfig({
                ...base,
                HEARTBEATS: [{ name: 'flock' }, { name: 'flock' }],
            } as Env),
        ).toThrow('duplicate heartbeat name')
        expect(() =>
            loadConfig({
                ...base,
                HEARTBEATS: [{ name: 'flock' }],
                PRIVATE_HEARTBEATS: '[{"name":"flock"}]',
            } as Env),
        ).toThrow('duplicate heartbeat name')
    })
    test.each([
        ['a bad name', [{ name: '../x' }]],
        [
            'a window below the cron jitter floor',
            [{ name: 'a', staleAfterMinutes: 5 }],
        ],
        ['a fractional window', [{ name: 'a', staleAfterMinutes: 12.5 }]],
        ['a window over a day', [{ name: 'a', staleAfterMinutes: 2000 }]],
    ])('rejects %s', (_label, HEARTBEATS) => {
        expect(() => loadConfig({ ...base, HEARTBEATS } as Env)).toThrow()
    })
})

const memoryKv = (initial: Record<string, unknown> = {}) => {
    const store = new Map(
        Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]),
    )
    return {
        store,
        kv: {
            get: async (key: string) => {
                const v = store.get(key)
                return v === undefined ? null : JSON.parse(v)
            },
            put: async (key: string, value: string) => {
                store.set(key, value)
            },
        } as unknown as KVNamespace,
    }
}

const post = async (env: Env, body: string, secret = SECRET, ts = NOW) =>
    handle(
        new Request('https://status.test/ingest/heartbeat', {
            method: 'POST',
            body,
            headers: {
                'x-voidlight-timestamp': String(ts),
                'x-voidlight-signature': `sha256=${await sign(secret, String(ts), body)}`,
            },
        }),
        env,
        NOW,
    )

const beat = JSON.stringify({ version: 1, source: 'flock' })
const configured = (kv: KVNamespace): Env =>
    ({
        STATUS: kv,
        HEARTBEAT_INGEST_SECRET: SECRET,
        HEARTBEATS: [{ name: 'flock' }],
    }) as Env

describe('POST /ingest/heartbeat', () => {
    test('is disabled without a secret', async () => {
        const { kv } = memoryKv()
        const res = await post({ STATUS: kv } as Env, beat)
        expect(res.status).toBe(404)
    })
    test('a spend secret does not open it', async () => {
        const { kv } = memoryKv()
        const env = { ...configured(kv), HEARTBEAT_INGEST_SECRET: 'hb' } as Env
        expect((await post(env, beat, 'spend-secret')).status).toBe(401)
    })
    test('rejects bad signatures, bad bodies and unknown sources', async () => {
        const { kv, store } = memoryKv()
        const env = configured(kv)
        expect((await post(env, beat, 'wrong')).status).toBe(401)
        expect((await post(env, 'not json')).status).toBe(422)
        expect(
            (await post(env, JSON.stringify({ version: 1, source: 'other' })))
                .status,
        ).toBe(422)
        expect(
            (
                await post(
                    env,
                    JSON.stringify({ version: 1, source: 'flock', x: 1 }),
                )
            ).status,
        ).toBe(422)
        expect(store.size).toBe(0)
    })
    test('rejects a replay outside the skew window', async () => {
        const { kv, store } = memoryKv()
        const res = await post(configured(kv), beat, SECRET, NOW - 6 * MIN)
        expect(res.status).toBe(401)
        expect(store.size).toBe(0)
    })
    test('stores the receive time, served in /status.json', async () => {
        const { kv, store } = memoryKv({ [LATEST]: { version: 1 } })
        const env = configured(kv)
        expect((await post(env, beat)).status).toBe(204)
        expect(JSON.parse(store.get(heartbeatKey('flock')) ?? 'null')).toBe(NOW)
        const res = await handle(
            new Request('https://status.test/status.json'),
            env,
            NOW,
        )
        const body = await res.json<{
            heartbeats: {
                named: { name: string; lastSeen: string; up: boolean }[]
            }
        }>()
        expect(body.heartbeats.named).toEqual([
            { name: 'flock', lastSeen: new Date(NOW).toISOString(), up: true },
        ])
    })
    test('status.json has no heartbeats key when none are configured', async () => {
        const { kv } = memoryKv({ [LATEST]: { version: 1 } })
        const res = await handle(
            new Request('https://status.test/status.json'),
            { STATUS: kv } as Env,
            NOW,
        )
        expect(await res.json<unknown>()).toEqual({
            version: 1,
            spend: null,
            stale: true, // no generatedAt: an invalid date counts as stale
        })
    })
    test('GET is not allowed on the ingest path', async () => {
        const { kv } = memoryKv()
        const res = await handle(
            new Request('https://status.test/ingest/heartbeat'),
            { STATUS: kv } as Env,
        )
        expect(res.status).toBe(405)
    })
})

describe('refreshUptime: heartbeat alerts', () => {
    const sent: { url: string; title: string | null }[] = []
    const realFetch = globalThis.fetch

    const db = {
        batch: async () => [],
        prepare: () => ({
            bind: () => ({ all: async () => ({ results: [] }) }),
        }),
    } as unknown as D1Database

    test('a silent source pages once through ntfy, with its own state key', async () => {
        sent.length = 0
        globalThis.fetch = (async (input: Request | string | URL) => {
            const req = input as Request
            sent.push({ url: req.url, title: req.headers.get('title') })
            return new Response(null, { status: 200 })
        }) as typeof fetch
        try {
            const { kv, store } = memoryKv({
                [heartbeatKey('flock')]: NOW - 60 * MIN,
            })
            const env = {
                ...configured(kv),
                DB: db,
                UPTIME_TARGETS: [],
                NTFY_URL: 'https://ntfy.test/topic',
            } as Env
            await refreshUptime(env, NOW)
            await refreshUptime(env, NOW + 5 * MIN)
            expect(sent.map((s) => s.title)).toEqual([
                'flock stopped checking in',
            ])
            expect(store.has(HEARTBEAT_STATE)).toBe(true)
            expect(store.has('alerts:uptime')).toBe(true)
        } finally {
            globalThis.fetch = realFetch
        }
    })
})
