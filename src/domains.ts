/**
 * Domain registration expiry over RDAP, checked at most once a day. Domains
 * come only from config. Private ones are stored by name in KV (internal)
 * but reach /status.json only as a count and the soonest expiry.
 */
import type { DomainConfig } from './config'
import type { DomainsSection } from './schema'

const DAY = 86_400_000
/** Re-check after this long; registrations move on the scale of days. */
export const DOMAINS_TTL = 20 * 3_600_000
export const DOMAINS_KEY = 'domains:latest'
/** rdap.org redirects each lookup to the TLD registry's RDAP server. */
const RDAP = 'https://rdap.org/domain/'

export interface DomainCheck {
    name: string
    public: boolean
    /** Epoch ms; null when RDAP had no answer. */
    expiresAt: number | null
}

export interface DomainsCache {
    checkedAt: number
    checks: DomainCheck[]
}

interface RdapEvent {
    eventAction?: unknown
    eventDate?: unknown
}

/** The `expiration` event of an RDAP domain response, as epoch ms. */
export const rdapExpiry = (body: unknown): number | null => {
    const events = (body as { events?: unknown })?.events
    if (!Array.isArray(events)) return null
    for (const e of events as RdapEvent[]) {
        if (e?.eventAction !== 'expiration') continue
        const at = Date.parse(String(e.eventDate))
        return Number.isNaN(at) ? null : at
    }
    return null
}

export const lookup = async (
    domain: string,
    fetcher: typeof fetch = fetch,
): Promise<number | null> => {
    try {
        const res = await fetcher(`${RDAP}${domain}`, {
            headers: {
                Accept: 'application/rdap+json',
                'User-Agent': 'voidlight-rdap',
            },
            signal: AbortSignal.timeout(15_000),
        })
        if (!res.ok) {
            await res.body?.cancel()
            return null
        }
        return rdapExpiry(await res.json())
    } catch {
        return null
    }
}

export const daysLeft = (expiresAt: number | null, now: number) =>
    expiresAt === null ? null : Math.floor((expiresAt - now) / DAY)

export const domainsSection = (
    cache: DomainsCache,
    now: number,
): DomainsSection => {
    const hidden = cache.checks
        .filter((c) => !c.public)
        .map((c) => daysLeft(c.expiresAt, now))
        .filter((d): d is number => d !== null)
    return {
        checkedAt: new Date(cache.checkedAt).toISOString(),
        named: cache.checks
            .filter((c) => c.public)
            .map((c) => ({
                name: c.name,
                expiresAt:
                    c.expiresAt === null
                        ? null
                        : new Date(c.expiresAt).toISOString(),
                daysLeft: daysLeft(c.expiresAt, now),
            })),
        privateCount: cache.checks.filter((c) => !c.public).length,
        privateSoonestDays: hidden.length === 0 ? null : Math.min(...hidden),
    }
}

const sameDomains = (cache: DomainsCache, domains: DomainConfig[]) =>
    cache.checks.length === domains.length &&
    domains.every((d) =>
        cache.checks.some((c) => c.name === d.name && c.public === d.public),
    )

/** Cached checks while fresh and the domain list is unchanged; else re-check. */
export const refreshDomains = async (
    kv: KVNamespace,
    domains: DomainConfig[],
    now: number,
    fetcher: typeof fetch = fetch,
): Promise<DomainsCache | null> => {
    if (domains.length === 0) return null
    const cached = await kv.get<DomainsCache>(DOMAINS_KEY, 'json')
    if (
        cached &&
        now - cached.checkedAt < DOMAINS_TTL &&
        sameDomains(cached, domains)
    ) {
        return cached
    }
    const checks: DomainCheck[] = []
    // Sequential: a handful of lookups a day, spread over registries.
    for (const d of domains) {
        const expiresAt = await lookup(d.name, fetcher)
        // Keep the last known date when a lookup fails.
        const previous = cached?.checks.find((c) => c.name === d.name)
        checks.push({
            name: d.name,
            public: d.public,
            expiresAt: expiresAt ?? previous?.expiresAt ?? null,
        })
    }
    const fresh = { checkedAt: now, checks }
    await kv.put(DOMAINS_KEY, JSON.stringify(fresh))
    return fresh
}
