/**
 * Agent spend containment, pushed by rookery's `spend.py publish` from the
 * machine that holds the OpenRouter management key and card credentials.
 * voidlight never holds those: it only accepts a signed, already-sanitized
 * summary, and re-validates it strictly so nothing beyond these fields
 * (no dollar amounts, balances, key names or card details) can be published
 * even if the sender misbehaves.
 */

export interface SpendTier {
    /** Tier id from rookery's spend.toml, e.g. "tier0". */
    id: string
    /** Today's spend as a share of the key's daily limit (0..1+). */
    dayUsed: number | null
    /** This month's spend as a share of the tier guardrail's limit. */
    monthUsed: number | null
}

export interface SpendCards {
    /** Active virtual cards that pay AI and hosting vendors. */
    total: number
    /** ...locked to a single merchant. */
    merchantLocked: number
    /** ...with a spend limit set. */
    capped: number
    /** Card caps cover the sum of guardrail limits (null: no card yet). */
    capCoversGuardrails: boolean | null
    /** Charges the card limit declined in the last 30 days. */
    declines30d: number
}

export interface SpendSection {
    version: 1
    generatedAt: string
    tiers: SpendTier[]
    /** Every guardrail's model allowlist matches the agent configs. */
    allowlistsInSync: boolean
    /** Prepaid credit is under the warning threshold (no amount). */
    creditLow: boolean
    /** null until card data is published. */
    cards: SpendCards | null
}

export interface SpendView extends SpendSection {
    /** Older than STALE_MS when served. */
    stale: boolean
}

export const SPEND_KEY = 'spend:latest'
export const MAX_BODY = 8 * 1024
export const MAX_SKEW_MS = 5 * 60_000
export const STALE_MS = 48 * 3_600_000

const TIER_ID = /^[a-z0-9-]{1,20}$/
const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
const onlyKeys = (o: Record<string, unknown>, keys: string[]) =>
    Object.keys(o).every((k) => keys.includes(k))
const rate = (v: unknown) =>
    v === null ||
    (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100)
const count = (v: unknown): v is number =>
    Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 10_000

/** The payload if it is exactly a SpendSection, else null. */
export function parseSpend(value: unknown): SpendSection | null {
    if (
        !isObject(value) ||
        !onlyKeys(value, [
            'version',
            'generatedAt',
            'tiers',
            'allowlistsInSync',
            'creditLow',
            'cards',
        ]) ||
        value.version !== 1 ||
        typeof value.generatedAt !== 'string' ||
        Number.isNaN(Date.parse(value.generatedAt)) ||
        typeof value.allowlistsInSync !== 'boolean' ||
        typeof value.creditLow !== 'boolean' ||
        !Array.isArray(value.tiers) ||
        value.tiers.length > 10
    ) {
        return null
    }
    for (const t of value.tiers) {
        if (
            !isObject(t) ||
            !onlyKeys(t, ['id', 'dayUsed', 'monthUsed']) ||
            typeof t.id !== 'string' ||
            !TIER_ID.test(t.id) ||
            !rate(t.dayUsed) ||
            !rate(t.monthUsed)
        ) {
            return null
        }
    }
    const c = value.cards
    if (c !== null) {
        if (
            !isObject(c) ||
            !onlyKeys(c, [
                'total',
                'merchantLocked',
                'capped',
                'capCoversGuardrails',
                'declines30d',
            ]) ||
            !count(c.total) ||
            !count(c.merchantLocked) ||
            !count(c.capped) ||
            !count(c.declines30d) ||
            c.merchantLocked > c.total ||
            c.capped > c.total ||
            !(
                c.capCoversGuardrails === null ||
                typeof c.capCoversGuardrails === 'boolean'
            )
        ) {
            return null
        }
    }
    return value as unknown as SpendSection
}

const hex = (buf: ArrayBuffer) =>
    [...new Uint8Array(buf)]
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')

/** HMAC-SHA256 over `${timestamp}.${body}`, hex. */
export async function sign(secret: string, timestamp: string, body: string) {
    const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
    )
    return hex(
        await crypto.subtle.sign(
            'HMAC',
            key,
            new TextEncoder().encode(`${timestamp}.${body}`),
        ),
    )
}

const equal = (a: string, b: string) => {
    if (a.length !== b.length) return false
    let diff = 0
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
    return diff === 0
}

/**
 * Accept only a fresh request signed with the shared secret. The timestamp is
 * inside the MAC, so a captured request can't be replayed after MAX_SKEW_MS.
 */
export async function verify(
    secret: string,
    timestamp: string | null,
    signature: string | null,
    body: string,
    now: number,
): Promise<boolean> {
    if (!timestamp || !signature || !/^\d{10,13}$/.test(timestamp)) return false
    if (Math.abs(now - Number(timestamp)) > MAX_SKEW_MS) return false
    const expected = `sha256=${await sign(secret, timestamp, body)}`
    return equal(expected, signature)
}

export function view(s: SpendSection, now: number): SpendView {
    return { ...s, stale: now - Date.parse(s.generatedAt) > STALE_MS }
}
