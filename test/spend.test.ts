import { describe, expect, test } from 'bun:test'
import { handle, LATEST } from '../src/app'
import type { Env } from '../src/config'
import {
    MAX_SKEW_MS,
    parseSpend,
    SPEND_KEY,
    STALE_MS,
    sign,
    verify,
    view,
} from '../src/spend'
import fixture from './fixtures/spend.json'

// Mock data: no card or OpenRouter account is needed to validate the shape.
const SECRET = 'test-secret'
const NOW = Date.parse('2026-10-06T12:30:00.000Z')

describe('parseSpend', () => {
    test('accepts the fixture', () => {
        expect(parseSpend(fixture)).not.toBeNull()
    })
    test('accepts no card data yet', () => {
        expect(parseSpend({ ...fixture, cards: null })).not.toBeNull()
    })
    test.each([
        ['an extra top-level field', { ...fixture, balanceUsd: 12.34 }],
        [
            'an extra tier field',
            {
                ...fixture,
                tiers: [
                    { id: 'tier0', dayUsed: 0, monthUsed: 0, keyName: 'x' },
                ],
            },
        ],
        [
            'an extra card field',
            { ...fixture, cards: { ...fixture.cards, lastFour: '0393' } },
        ],
        [
            'a tier id that is not a slug',
            {
                ...fixture,
                tiers: [{ id: 'Tier 0!', dayUsed: 0, monthUsed: 0 }],
            },
        ],
        [
            'a negative rate',
            { ...fixture, tiers: [{ id: 't', dayUsed: -1, monthUsed: 0 }] },
        ],
        [
            'more locked cards than cards',
            { ...fixture, cards: { ...fixture.cards, merchantLocked: 4 } },
        ],
        [
            'a fractional count',
            { ...fixture, cards: { ...fixture.cards, declines30d: 0.5 } },
        ],
        ['a bad date', { ...fixture, generatedAt: 'yesterday' }],
        ['another version', { ...fixture, version: 2 }],
    ])('rejects %s', (_label, value) => {
        expect(parseSpend(value)).toBeNull()
    })
})

describe('verify', () => {
    const body = JSON.stringify(fixture)
    test('accepts a fresh, correctly signed body', async () => {
        const ts = String(NOW)
        const sig = `sha256=${await sign(SECRET, ts, body)}`
        expect(await verify(SECRET, ts, sig, body, NOW)).toBe(true)
    })
    test('rejects a wrong secret, a changed body, or a missing header', async () => {
        const ts = String(NOW)
        const sig = `sha256=${await sign('other', ts, body)}`
        expect(await verify(SECRET, ts, sig, body, NOW)).toBe(false)
        const good = `sha256=${await sign(SECRET, ts, body)}`
        expect(await verify(SECRET, ts, good, `${body} `, NOW)).toBe(false)
        expect(await verify(SECRET, null, good, body, NOW)).toBe(false)
    })
    test('rejects a replay outside the skew window', async () => {
        const ts = String(NOW - MAX_SKEW_MS - 1)
        const sig = `sha256=${await sign(SECRET, ts, body)}`
        expect(await verify(SECRET, ts, sig, body, NOW)).toBe(false)
    })
})

describe('view', () => {
    test('flags stale data', () => {
        const s = parseSpend(fixture)
        if (!s) throw new Error('fixture invalid')
        expect(view(s, NOW).stale).toBe(false)
        expect(view(s, Date.parse(s.generatedAt) + STALE_MS + 1).stale).toBe(
            true,
        )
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
        new Request('https://status.test/ingest/spend', {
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

describe('POST /ingest/spend', () => {
    test('is disabled without a secret', async () => {
        const { kv } = memoryKv()
        const res = await post({ STATUS: kv } as Env, JSON.stringify(fixture))
        expect(res.status).toBe(404)
    })
    test('rejects bad signatures and invalid bodies, stores nothing', async () => {
        const { kv, store } = memoryKv()
        const env = { STATUS: kv, SPEND_INGEST_SECRET: SECRET } as Env
        expect((await post(env, JSON.stringify(fixture), 'wrong')).status).toBe(
            401,
        )
        expect(
            (await post(env, JSON.stringify({ ...fixture, balanceUsd: 1 })))
                .status,
        ).toBe(422)
        expect((await post(env, 'not json')).status).toBe(422)
        expect(store.has(SPEND_KEY)).toBe(false)
    })
    test('stores a valid push and serves it in /status.json', async () => {
        const { kv } = memoryKv({ [LATEST]: { version: 1 } })
        const env = { STATUS: kv, SPEND_INGEST_SECRET: SECRET } as Env
        expect((await post(env, JSON.stringify(fixture))).status).toBe(204)
        const res = await handle(
            new Request('https://status.test/status.json'),
            env,
            NOW,
        )
        const body = await res.json<{
            spend: { stale: boolean; tiers: unknown[] }
        }>()
        expect(body.spend.tiers).toHaveLength(2)
        expect(body.spend.stale).toBe(false)
    })
    test('GET is not allowed on the ingest path', async () => {
        const { kv } = memoryKv()
        const res = await handle(
            new Request('https://status.test/ingest/spend'),
            { STATUS: kv } as Env,
        )
        expect(res.status).toBe(405)
    })
})
