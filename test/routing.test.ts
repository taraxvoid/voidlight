import { describe, expect, test } from 'bun:test'
import {
    type Alert,
    deliveryAlerts,
    emptyDelivery,
    emptyUptime,
    uptimeAlerts,
} from '../src/alerts'
import { emptyHeartbeat, heartbeatAlerts } from '../src/heartbeat'
import { dispatch, keepPending, MAX_PENDING } from '../src/notify'
import {
    DIGEST_EVERY_MS,
    emptyHeld,
    type HeldState,
    heldKey,
    inWindow,
    MAX_HELD,
    parseWindows,
    route,
    severityOf,
} from '../src/routing'
import { slackText, slackUrl } from '../src/slack'

const alert = (over: Partial<Alert> = {}): Alert => ({
    title: 'x',
    body: 'body',
    priority: 'default',
    tags: [],
    ...over,
})
const page = (title = 'down') => alert({ title, priority: 'urgent' })
const notify = (title = 'red') => alert({ title, priority: 'high' })
const digest = (title = 'expires') => alert({ title, priority: 'default' })

// 2026-11-03 is a Tuesday; Chicago is on CST (UTC-6) after 2026-11-01.
const CHICAGO = {
    timezone: 'America/Chicago',
    start: '08:00',
    end: '22:00',
}
const at = (iso: string) => Date.parse(iso)
const OPEN = at('2026-11-03T18:00:00Z') // 12:00 CST Tuesday
const CLOSED = at('2026-11-03T08:00:00Z') // 02:00 CST Tuesday

const windows = (value: unknown = CHICAGO) => {
    const w = parseWindows(value)
    if (!w) throw new Error('expected windows')
    return w
}

describe('severityOf', () => {
    test('derives from priority unless set explicitly', () => {
        expect(severityOf(alert({ priority: 'urgent' }))).toBe('page')
        expect(severityOf(alert({ priority: 'high' }))).toBe('notify')
        expect(severityOf(alert({ priority: 'default' }))).toBe('digest')
        expect(
            severityOf(alert({ priority: 'default', severity: 'notify' })),
        ).toBe('notify')
    })
})

describe('parseWindows', () => {
    test('unset means no window', () => {
        expect(parseWindows(undefined)).toBeNull()
        expect(parseWindows('')).toBeNull()
        expect(parseWindows('  ')).toBeNull()
        expect(parseWindows(null)).toBeNull()
    })
    test('accepts a JSON string, an object or an array', () => {
        expect(windows(JSON.stringify(CHICAGO))).toHaveLength(1)
        expect(
            windows([CHICAGO, { ...CHICAGO, start: '18:00', end: '23:00' }]),
        ).toHaveLength(2)
    })
    test.each([
        ['an unknown timezone', { ...CHICAGO, timezone: 'Not/AZone' }],
        ['a missing timezone', { start: '08:00', end: '22:00' }],
        ['a bad time', { ...CHICAGO, start: '8am' }],
        [
            'an end before the start',
            { ...CHICAGO, start: '22:00', end: '08:00' },
        ],
        ['an empty window', { ...CHICAGO, start: '08:00', end: '08:00' }],
        ['a day out of range', { ...CHICAGO, days: [7] }],
        ['no days', { ...CHICAGO, days: [] }],
        ['an empty list', []],
        ['a null entry', [null]],
        ['a primitive entry', [5]],
        ['a string entry', ['America/Chicago']],
        ['an array entry', [[CHICAGO]]],
        ['the string null', 'null'],
    ])('rejects %s', (_label, value) => {
        expect(() => parseWindows(value)).toThrow()
    })
})

describe('inWindow', () => {
    test('start is inclusive, end is exclusive, in the zone given', () => {
        const w = windows()
        expect(inWindow(w, at('2026-11-03T14:00:00Z'))).toBe(true) // 08:00
        expect(inWindow(w, at('2026-11-03T13:59:00Z'))).toBe(false) // 07:59
        expect(inWindow(w, at('2026-11-04T03:59:00Z'))).toBe(true) // 21:59
        expect(inWindow(w, at('2026-11-04T04:00:00Z'))).toBe(false) // 22:00
    })
    test('follows the timezone, not UTC', () => {
        // 08:00Z Tuesday is 02:00 in Chicago (closed) and 17:00 in Tokyo (open).
        const instant = at('2026-11-03T08:00:00Z')
        expect(inWindow(windows(), instant)).toBe(false)
        const tokyo = windows({ ...CHICAGO, timezone: 'Asia/Tokyo' })
        expect(inWindow(tokyo, instant)).toBe(true)
    })
    test('respects the days filter', () => {
        const weekdays = windows({ ...CHICAGO, days: [1, 2, 3, 4, 5] })
        expect(inWindow(weekdays, at('2026-11-06T18:00:00Z'))).toBe(true) // Fri
        expect(inWindow(weekdays, at('2026-11-07T18:00:00Z'))).toBe(false) // Sat
    })
    test('any of several windows opens it', () => {
        const w = windows([
            { ...CHICAGO, start: '07:00', end: '09:00' },
            { ...CHICAGO, start: '18:00', end: '22:00' },
        ])
        expect(inWindow(w, at('2026-11-03T14:00:00Z'))).toBe(true) // 08:00
        expect(inWindow(w, at('2026-11-03T18:00:00Z'))).toBe(false) // 12:00
        expect(inWindow(w, at('2026-11-04T01:00:00Z'))).toBe(true) // 19:00
    })
})

describe('route', () => {
    test('no window: everything goes out at once, nothing is held', () => {
        const incoming = [page(), notify(), digest()]
        const r = route(emptyHeld(), incoming, CLOSED, null)
        expect(r.send).toEqual(incoming)
        expect(r.state).toEqual(emptyHeld())
    })
    test('a page is never held, even outside the window', () => {
        const r = route(emptyHeld(), [page('db down')], CLOSED, windows())
        expect(r.send.map((a) => a.title)).toEqual(['db down'])
        expect(r.state.held).toEqual([])
    })
    test('notify is held outside the window, one is sent as is when it opens', () => {
        const held = route(emptyHeld(), [notify('main red')], CLOSED, windows())
        expect(held.send).toEqual([])
        expect(held.state.held).toHaveLength(1)
        const opened = route(held.state, [], OPEN, windows())
        expect(opened.send.map((a) => a.title)).toEqual(['main red'])
        expect(opened.state.held).toEqual([])
    })
    test('several held notifies become one bundled message', () => {
        let state: HeldState = emptyHeld()
        for (const t of ['a red', 'b red', 'c red'])
            state = route(state, [notify(t)], CLOSED, windows()).state
        const r = route(state, [], OPEN, windows())
        expect(r.send).toHaveLength(1)
        expect(r.send[0]?.title).toBe('3 alerts while you were away')
        expect(r.send[0]?.body).toBe('- a red\n- b red\n- c red')
        expect(r.send[0]?.priority).toBe('high')
    })
    test('notify inside the window goes out at once', () => {
        const r = route(emptyHeld(), [notify('main red')], OPEN, windows())
        expect(r.send.map((a) => a.title)).toEqual(['main red'])
    })
    test('a recovery with severity notify is not buried in the digest', () => {
        const back = alert({
            title: 'site is back up',
            priority: 'default',
            severity: 'notify',
        })
        const r = route(emptyHeld(), [back], OPEN, windows())
        expect(r.send.map((a) => a.title)).toEqual(['site is back up'])
    })
    test('digest items wait for the window, then go out as one message', () => {
        let state = route(emptyHeld(), [digest('a')], CLOSED, windows()).state
        state = route(state, [digest('b')], CLOSED, windows()).state
        expect(state.digestAt).toBeNull()
        const r = route(state, [], OPEN, windows())
        expect(r.send).toHaveLength(1)
        expect(r.send[0]?.title).toBe('Digest: 2 items')
        expect(r.send[0]?.body).toBe('- a\n- b')
        expect(r.state.held).toEqual([])
        expect(r.state.digestAt).toBe(OPEN)
    })
    test('at most one digest per cadence', () => {
        const first = route(emptyHeld(), [digest('a')], OPEN, windows())
        expect(first.send).toHaveLength(1)
        const soon = route(
            first.state,
            [digest('b')],
            OPEN + 3_600_000,
            windows(),
        )
        expect(soon.send).toEqual([])
        expect(soon.state.held).toHaveLength(1)
        const later = route(
            soon.state,
            [],
            OPEN + DIGEST_EVERY_MS,
            windows({ ...CHICAGO, start: '00:00', end: '23:59' }),
        )
        expect(later.send).toHaveLength(1)
    })
    test('the queue is bounded, shedding digest items before notifies', () => {
        let state: HeldState = emptyHeld()
        state = route(state, [notify('keep me')], CLOSED, windows()).state
        for (let i = 0; i < MAX_HELD + 10; i++)
            state = route(state, [digest(`d${i}`)], CLOSED + i, windows()).state
        expect(state.held).toHaveLength(MAX_HELD)
        const titles = state.held.map((h) => h.alert.title)
        expect(titles).toContain('keep me')
        expect(titles).toContain(`d${MAX_HELD + 9}`)
        expect(titles).not.toContain('d0')
    })
})

describe('dispatch', () => {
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
    const recorder = () => {
        const calls: { url: string; title: string | null; text?: string }[] = []
        const fetcher = (async (input: Request) => {
            const text = input.url.includes('slack')
                ? ((await input.clone().json()) as { text: string }).text
                : undefined
            calls.push({
                url: input.url,
                title: input.headers.get('title'),
                text,
            })
            return new Response(null, { status: 200 })
        }) as unknown as typeof fetch
        return { calls, fetcher }
    }

    test('holds outside the window, delivers when it opens, to both sinks', async () => {
        const { kv, store } = memoryKv()
        const { calls, fetcher } = recorder()
        const env = {
            STATUS: kv,
            ATTENTION_WINDOW: CHICAGO,
            NTFY_URL: 'https://ntfy.test/topic',
            SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T/B/x',
        }
        await dispatch(env, [notify('main red')], CLOSED, 'delivery', fetcher)
        expect(calls).toEqual([])
        expect(store.has(heldKey('delivery'))).toBe(true)

        await dispatch(env, [], OPEN, 'delivery', fetcher) // an empty tick still flushes
        expect(calls.map((c) => c.url.split('/')[2])).toEqual([
            'ntfy.test',
            'hooks.slack.com',
        ])
        expect(calls[0]?.title).toBe('main red')
        expect(calls[1]?.text).toContain('main red')
        expect(JSON.parse(store.get(heldKey('delivery')) ?? '{}').held).toEqual(
            [],
        )
    })
    test('a page goes out at once with the window closed', async () => {
        const { kv } = memoryKv()
        const { calls, fetcher } = recorder()
        await dispatch(
            {
                STATUS: kv,
                ATTENTION_WINDOW: CHICAGO,
                NTFY_URL: 'https://ntfy.test/topic',
            },
            [page('flock stopped checking in')],
            CLOSED,
            'delivery',
            fetcher,
        )
        expect(calls.map((c) => c.title)).toEqual(['flock stopped checking in'])
    })
    test('a malformed window fails open: alerts are delivered, not swallowed', async () => {
        const { kv } = memoryKv()
        const { calls, fetcher } = recorder()
        const realError = console.error
        console.error = () => {}
        try {
            await dispatch(
                {
                    STATUS: kv,
                    ATTENTION_WINDOW: {
                        timezone: 'Nope/Zone',
                        start: '8',
                        end: '9',
                    },
                    NTFY_URL: 'https://ntfy.test/topic',
                },
                [notify('main red')],
                CLOSED,
                'delivery',
                fetcher,
            )
        } finally {
            console.error = realError
        }
        expect(calls.map((c) => c.title)).toEqual(['main red'])
    })
    test('with no window configured it behaves as before and keeps no state', async () => {
        const { kv, store } = memoryKv()
        const { calls, fetcher } = recorder()
        await dispatch(
            { STATUS: kv, NTFY_URL: 'https://ntfy.test/topic' },
            [digest('expires')],
            CLOSED,
            'delivery',
            fetcher,
        )
        expect(calls.map((c) => c.title)).toEqual(['expires'])
        expect(store.size).toBe(0)
    })
    test('an alert ntfy refuses is kept and sent first on the next tick', async () => {
        const { kv, store } = memoryKv()
        const titles: (string | null)[] = []
        let up = false
        const fetcher = (async (r: Request) => {
            titles.push(r.headers.get('title'))
            return new Response(null, { status: up ? 200 : 503 })
        }) as unknown as typeof fetch
        const realError = console.error
        console.error = () => {}
        const env = { STATUS: kv, NTFY_URL: 'https://ntfy.test/topic' }
        try {
            await dispatch(env, [page('site down')], CLOSED, 'uptime', fetcher)
            const held = JSON.parse(store.get(heldKey('uptime')) ?? '{}')
            expect(held.pending.map((a: Alert) => a.title)).toEqual([
                'site down',
            ])
            up = true
            await dispatch(env, [page('site up')], CLOSED, 'uptime', fetcher)
        } finally {
            console.error = realError
        }
        // Down is retried before up, so "back up" never arrives without "down".
        expect(titles).toEqual(['site down', 'site down', 'site up'])
        expect(
            JSON.parse(store.get(heldKey('uptime')) ?? '{}').pending,
        ).toBeUndefined()
    })
    test('without NTFY_URL nothing is queued for retry', async () => {
        const { kv, store } = memoryKv()
        await dispatch({ STATUS: kv }, [page('site down')], CLOSED, 'uptime')
        expect(store.size).toBe(0)
    })
    test('ntfy down for hours: the retry list keeps only the newest', () => {
        const many = Array.from({ length: MAX_PENDING + 5 }, (_, i) =>
            alert({ title: `a${i}` }),
        )
        const kept = keepPending(many)
        expect(kept).toHaveLength(MAX_PENDING)
        expect(kept[0]?.title).toBe('a5')
        expect(kept.at(-1)?.title).toBe(`a${MAX_PENDING + 4}`)
        expect(keepPending([])).toEqual([])
    })
    test('trimming never keeps a recovery without its problem alert', () => {
        const down = alert({
            title: 'x is down',
            incident: { key: 'uptime:x', opens: true },
        })
        const up = alert({
            title: 'x is back up',
            incident: { key: 'uptime:x', opens: false },
        })
        const filler = Array.from({ length: MAX_PENDING - 1 }, (_, i) =>
            alert({ title: `f${i}` }),
        )
        // down falls off the front, so its recovery goes with it.
        const kept = keepPending([down, ...filler, up])
        expect(kept.map((a) => a.title)).not.toContain('x is back up')
        // A recovery whose down was delivered earlier is still sent.
        expect(keepPending([up]).map((a) => a.title)).toEqual(['x is back up'])
        // A new down kept in the tail keeps its own recovery.
        const again = keepPending([down, ...filler.slice(1), down, up])
        expect(again.at(-1)?.title).toBe('x is back up')
    })
})

describe('slack', () => {
    test('the webhook must be https on hooks.slack.com under /services/', () => {
        expect(slackUrl(undefined)).toBeNull()
        expect(
            slackUrl('https://hooks.slack.com/services/T/B/x'),
        ).not.toBeNull()
        for (const bad of [
            'http://hooks.slack.com/services/T/B/x',
            'https://evil.test/services/T/B/x',
            'https://hooks.slack.com.evil.test/services/T/B/x',
            'https://hooks.slack.com/other',
        ])
            expect(() => slackUrl(bad)).toThrow()
    })
    test('text uses the alert tags as shortcodes and escapes slack markup', () => {
        const t = slackText(
            alert({
                title: 'a <b> & c',
                body: '<!channel> hi',
                tags: ['rotating_light'],
            }),
        )
        expect(t).toBe(
            ':rotating_light: *a &lt;b&gt; &amp; c*\n&lt;!channel&gt; hi',
        )
    })
})

describe('removing or breaking the window never loses a held alert', () => {
    test('route releases what is held, bundled, when windows go away', () => {
        let state: HeldState = emptyHeld()
        for (const t of ['a red', 'b red'])
            state = route(state, [notify(t)], CLOSED, windows()).state
        const r = route(state, [notify('c red')], CLOSED, null)
        expect(r.send.map((a) => a.title)).toEqual([
            '2 held alerts released',
            'c red',
        ])
        expect(r.send[0]?.body).toBe('- a red\n- b red')
        expect(r.state).toEqual(emptyHeld())
    })
    test('a single held alert is released as is', () => {
        const held = route(
            emptyHeld(),
            [digest('one')],
            CLOSED,
            windows(),
        ).state
        const r = route(held, [], CLOSED, null)
        expect(r.send.map((a) => a.title)).toEqual(['one'])
    })
})

describe('held queues are per cron', () => {
    const memory = () => {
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
    const quiet = (async () => new Response(null)) as unknown as typeof fetch

    test('each scope reads and writes only its own key', async () => {
        const { kv, store } = memory()
        const env = { STATUS: kv, ATTENTION_WINDOW: CHICAGO }
        await dispatch(env, [notify('from uptime')], CLOSED, 'uptime', quiet)
        await dispatch(
            env,
            [notify('from delivery')],
            CLOSED,
            'delivery',
            quiet,
        )
        const titles = (scope: 'uptime' | 'delivery') =>
            (
                JSON.parse(store.get(heldKey(scope)) ?? '{}') as HeldState
            ).held.map((h) => h.alert.title)
        expect(titles('uptime')).toEqual(['from uptime'])
        expect(titles('delivery')).toEqual(['from delivery'])
    })
    test('a tick of one cron leaves the other cron queue alone', async () => {
        const { kv, store } = memory()
        const env = { STATUS: kv, ATTENTION_WINDOW: CHICAGO }
        await dispatch(env, [notify('red')], CLOSED, 'delivery', quiet)
        const before = store.get(heldKey('delivery'))
        await dispatch(env, [], OPEN, 'uptime', quiet) // window open, uptime tick
        expect(store.get(heldKey('delivery'))).toBe(before)
    })
    test('a removed window releases the queue through dispatch', async () => {
        const { kv } = memory()
        const sent: string[] = []
        const fetcher = (async (r: Request) => {
            sent.push(r.headers.get('title') ?? '')
            return new Response(null)
        }) as unknown as typeof fetch
        const base = { STATUS: kv, NTFY_URL: 'https://ntfy.test/topic' }
        await dispatch(
            { ...base, ATTENTION_WINDOW: CHICAGO },
            [notify('red')],
            CLOSED,
            'delivery',
            fetcher,
        )
        expect(sent).toEqual([])
        await dispatch(base, [], CLOSED, 'delivery', fetcher) // window removed
        expect(sent).toEqual(['red'])
    })
})

describe('every recovery is notify, so it is not buried in a digest', () => {
    test('site back up', () => {
        const probe = (ok: boolean) => [
            { name: 's', url: 'https://s.test/', ok, status: ok ? 200 : 503 },
        ]
        let state = emptyUptime()
        for (const ok of [false, false])
            state = uptimeAlerts(state, probe(ok)).state
        const [back] = uptimeAlerts(state, probe(true)).alerts
        expect(back?.title).toBe('s is back up')
        expect(severityOf(back as Alert)).toBe('notify')
    })
    test('default branch back to green', () => {
        const repo = (red: boolean) => [{ key: 'o/pub', public: true, red }]
        const red = deliveryAlerts(emptyDelivery(), repo(true), null)
        const [green] = deliveryAlerts(red.state, repo(false), null).alerts
        expect(green?.title).toBe('o/pub: back to green')
        expect(severityOf(green as Alert)).toBe('notify')
    })
    test('heartbeat checking in again', () => {
        const sig = (lastSeen: number) => [
            { name: 'flock', public: true, staleAfterMinutes: 15, lastSeen },
        ]
        const down = heartbeatAlerts(
            emptyHeartbeat(),
            sig(OPEN - 3_600_000),
            OPEN,
        )
        const [up] = heartbeatAlerts(down.state, sig(OPEN), OPEN).alerts
        expect(up?.title).toBe('flock is checking in again')
        expect(severityOf(up as Alert)).toBe('notify')
    })
    test('a page is still a page, and expiry warnings stay digest', () => {
        expect(severityOf(page())).toBe('page')
        const far = deliveryAlerts(
            emptyDelivery(),
            [],
            [{ key: 'a.com', public: true, daysLeft: 20 }],
        )
        expect(severityOf(far.alerts[0] as Alert)).toBe('digest')
    })
})
