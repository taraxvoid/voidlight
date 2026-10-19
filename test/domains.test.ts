import { describe, expect, test } from 'bun:test'
import {
    DOMAINS_KEY,
    DOMAINS_TTL,
    type DomainsCache,
    domainsSection,
    lookup,
    rdapExpiry,
    refreshDomains,
} from '../src/domains'

const DAY = 86_400_000
const NOW = Date.parse('2026-10-17T00:00:00Z')

const rdap = (date: string) => ({
    events: [
        { eventAction: 'registration', eventDate: '2020-01-01T00:00:00Z' },
        { eventAction: 'expiration', eventDate: date },
    ],
})

const memoryKv = () => {
    const store = new Map<string, string>()
    return {
        store,
        kv: {
            get: async (k: string) => {
                const v = store.get(k)
                return v === undefined ? null : JSON.parse(v)
            },
            put: async (k: string, v: string) => {
                store.set(k, v)
            },
        } as unknown as KVNamespace,
    }
}

describe('rdapExpiry', () => {
    test('reads the expiration event', () => {
        expect(rdapExpiry(rdap('2027-03-01T00:00:00Z'))).toBe(
            Date.parse('2027-03-01T00:00:00Z'),
        )
    })
    test('null without events or a parseable date', () => {
        expect(rdapExpiry({})).toBeNull()
        expect(rdapExpiry(null)).toBeNull()
        expect(rdapExpiry(rdap('soon'))).toBeNull()
    })
})

describe('lookup', () => {
    test('null on HTTP errors and network failures', async () => {
        const notFound = (async () =>
            new Response('', { status: 404 })) as unknown as typeof fetch
        const broken = (async () => {
            throw new Error('down')
        }) as unknown as typeof fetch
        expect(await lookup('a.com', notFound)).toBeNull()
        expect(await lookup('a.com', broken)).toBeNull()
    })
})

describe('domainsSection', () => {
    test('names public domains, hides private ones behind a count', () => {
        const cache: DomainsCache = {
            checkedAt: NOW,
            checks: [
                { name: 'pub.net', public: true, expiresAt: NOW + 40 * DAY },
                { name: 'p1.com', public: false, expiresAt: NOW + 9 * DAY },
                { name: 'p2.com', public: false, expiresAt: null },
            ],
        }
        const s = domainsSection(cache, NOW)
        expect(s.named).toEqual([
            {
                name: 'pub.net',
                expiresAt: new Date(NOW + 40 * DAY).toISOString(),
                daysLeft: 40,
            },
        ])
        expect(s.privateCount).toBe(2)
        expect(s.privateSoonestDays).toBe(9)
        expect(JSON.stringify(s)).not.toContain('p1.com')
    })
})

describe('refreshDomains', () => {
    const domains = [{ name: 'a.com', public: true }]
    const fetcher = (date: string | null) =>
        (async () =>
            date === null
                ? new Response('', { status: 503 })
                : Response.json(rdap(date))) as unknown as typeof fetch

    test('serves the cache while fresh, re-checks once stale', async () => {
        const { kv, store } = memoryKv()
        const first = await refreshDomains(
            kv,
            domains,
            NOW,
            fetcher('2027-01-01T00:00:00Z'),
        )
        expect(first?.checks[0]?.expiresAt).toBe(
            Date.parse('2027-01-01T00:00:00Z'),
        )
        expect(store.has(DOMAINS_KEY)).toBe(true)
        const cached = await refreshDomains(
            kv,
            domains,
            NOW + 1000,
            fetcher('2028-01-01T00:00:00Z'),
        )
        expect(cached?.checkedAt).toBe(NOW)
        const stale = await refreshDomains(
            kv,
            domains,
            NOW + DOMAINS_TTL,
            fetcher('2028-01-01T00:00:00Z'),
        )
        expect(stale?.checks[0]?.expiresAt).toBe(
            Date.parse('2028-01-01T00:00:00Z'),
        )
    })
    test('keeps the last known date when a lookup fails', async () => {
        const { kv } = memoryKv()
        await refreshDomains(kv, domains, NOW, fetcher('2027-01-01T00:00:00Z'))
        const next = await refreshDomains(
            kv,
            domains,
            NOW + DOMAINS_TTL,
            fetcher(null),
        )
        expect(next?.checks[0]?.expiresAt).toBe(
            Date.parse('2027-01-01T00:00:00Z'),
        )
    })
    test('re-checks at once when the domain list changes', async () => {
        const { kv } = memoryKv()
        await refreshDomains(kv, domains, NOW, fetcher('2027-01-01T00:00:00Z'))
        const more = await refreshDomains(
            kv,
            [...domains, { name: 'b.com', public: false }],
            NOW + 1000,
            fetcher('2027-06-01T00:00:00Z'),
        )
        expect(more?.checks).toHaveLength(2)
    })
    test('no domains configured: nothing to report', async () => {
        const { kv } = memoryKv()
        expect(await refreshDomains(kv, [], NOW)).toBeNull()
    })
})
