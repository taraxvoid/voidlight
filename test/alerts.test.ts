import { describe, expect, test } from 'bun:test'
import {
    deliveryAlerts,
    emptyDelivery,
    emptyUptime,
    staleAlerts,
    type UptimeState,
    uptimeAlerts,
} from '../src/alerts'
import { request, send } from '../src/ntfy'

const probe = (ok: boolean, status: number | null = ok ? 200 : 503) => [
    { name: 'site', url: 'https://site.test/', ok, status },
]

describe('uptimeAlerts', () => {
    test('one failed probe is a blip; the second alerts once', () => {
        let state: UptimeState = emptyUptime()
        const titles: string[] = []
        for (const ok of [false, false, false, true, true]) {
            const r = uptimeAlerts(state, probe(ok))
            titles.push(...r.alerts.map((a) => a.title))
            state = r.state
        }
        expect(titles).toEqual(['site is down', 'site is back up'])
    })
    test('down alerts are urgent and say why', () => {
        const once = uptimeAlerts(emptyUptime(), probe(false, null)).state
        const [alert] = uptimeAlerts(once, probe(false, null)).alerts
        expect(alert?.priority).toBe('urgent')
        expect(alert?.body).toContain('no response')
    })
})

describe('deliveryAlerts: repos', () => {
    test('alerts on red and on recovery, not while steady', () => {
        const repo = (red: boolean) => [{ key: 'o/pub', public: true, red }]
        const a = deliveryAlerts(emptyDelivery(), repo(true), null)
        expect(a.alerts.map((x) => x.title)).toEqual([
            'o/pub: default branch is red',
        ])
        expect(deliveryAlerts(a.state, repo(true), null).alerts).toEqual([])
        const back = deliveryAlerts(a.state, repo(false), null)
        expect(back.alerts.map((x) => x.title)).toEqual([
            'o/pub: back to green',
        ])
    })
    test('first sight of a green repo is silent', () => {
        expect(
            deliveryAlerts(
                emptyDelivery(),
                [{ key: 'o/a', public: true, red: false }],
                null,
            ).alerts,
        ).toEqual([])
    })
    test('never names a private repository', () => {
        const { alerts } = deliveryAlerts(
            emptyDelivery(),
            [{ key: 'o/secret', public: false, red: true }],
            null,
        )
        expect(JSON.stringify(alerts)).not.toContain('secret')
    })
})

describe('deliveryAlerts: domain expiry', () => {
    const run = (days: (number | null)[], isPublic = true) => {
        let state = emptyDelivery()
        const titles: string[] = []
        for (const d of days) {
            const r = deliveryAlerts(
                state,
                [],
                [{ key: 'a.com', public: isPublic, daysLeft: d }],
            )
            titles.push(...r.alerts.map((a) => a.title))
            state = r.state
        }
        return titles
    }
    test('each threshold alerts once, in order', () => {
        expect(run([40, 30, 29, 14, 13, 7, 1])).toEqual([
            'a.com expires in 30 days',
            'a.com expires in 14 days',
            'a.com expires in 7 days',
            'a.com expires in 1 day',
        ])
    })
    test('renewal resets, so the next period alerts again', () => {
        expect(run([20, 400, 20])).toEqual([
            'a.com expires in 20 days',
            'a.com expires in 20 days',
        ])
    })
    test('a failed lookup keeps state; private domains stay unnamed', () => {
        expect(run([20, null, 19])).toEqual(['a.com expires in 20 days'])
        expect(run([5], false)).toEqual(['A private domain expires in 5 days'])
    })
    test('unchecked domains (null) leave expiry state alone', () => {
        const first = deliveryAlerts(
            emptyDelivery(),
            [],
            [{ key: 'a.com', public: true, daysLeft: 10 }],
        )
        const skipped = deliveryAlerts(first.state, [], null)
        expect(skipped.state.expiry).toEqual({ 'a.com': 14 })
    })
})

describe('ntfy', () => {
    const alert = {
        title: 'site is down',
        body: 'body',
        priority: 'urgent' as const,
        tags: ['rotating_light'],
    }
    test('request: ASCII title, numeric priority, bearer token', () => {
        const r = request('https://ntfy.sh/topic', 'tk', alert)
        expect(r.method).toBe('POST')
        expect(r.headers.get('title')).toBe('site is down')
        expect(r.headers.get('priority')).toBe('5')
        expect(r.headers.get('authorization')).toBe('Bearer tk')
    })
    test('send is a no-op without NTFY_URL and refuses http', async () => {
        const calls: Request[] = []
        const fetcher = (async (r: Request) => {
            calls.push(r)
            return new Response(null)
        }) as unknown as typeof fetch
        await send({}, [alert], fetcher)
        await send({ NTFY_URL: 'http://ntfy.sh/t' }, [alert], fetcher)
        expect(calls).toHaveLength(0)
        await send({ NTFY_URL: 'https://ntfy.sh/t' }, [alert], fetcher)
        expect(calls).toHaveLength(1)
    })
    test('a failed send never throws', async () => {
        const broken = (async () => {
            throw new Error('offline')
        }) as unknown as typeof fetch
        await send({ NTFY_URL: 'https://ntfy.sh/t' }, [alert], broken)
    })
    test('send returns the alerts ntfy did not accept, in order', async () => {
        const a = (title: string) => ({ ...alert, title })
        let n = 0
        const flaky = (async () => {
            n += 1
            return new Response(null, { status: n === 2 ? 500 : 200 })
        }) as unknown as typeof fetch
        const url = { NTFY_URL: 'https://ntfy.sh/t' }
        expect(
            await send(url, [a('one'), a('two'), a('three')], flaky),
        ).toEqual([a('two')])
        const broken = (async () => {
            throw new Error('offline')
        }) as unknown as typeof fetch
        expect(await send(url, [a('one'), a('two')], broken)).toEqual([
            a('one'),
            a('two'),
        ])
        const ok = (async () => new Response(null)) as unknown as typeof fetch
        expect(await send(url, [a('one')], ok)).toEqual([])
    })
    test('a 2xx is never retried even if body cleanup fails', async () => {
        const res = {
            ok: true,
            status: 200,
            body: { cancel: () => Promise.reject(new Error('cancel failed')) },
        }
        const fetcher = (async () => res) as unknown as typeof fetch
        const url = { NTFY_URL: 'https://ntfy.sh/t' }
        expect(await send(url, [alert], fetcher)).toEqual([])
    })
    test('send returns nothing to retry when ntfy is disabled', async () => {
        let called = false
        const fetcher = (async () => {
            called = true
            return new Response(null)
        }) as unknown as typeof fetch
        expect(await send({}, [alert], fetcher)).toEqual([])
        expect(called).toBe(false)
    })
})

describe('staleAlerts', () => {
    test('alerts on the transitions only', () => {
        let state: UptimeState = emptyUptime()
        const titles: string[] = []
        for (const stale of [false, true, true, false, false]) {
            const r = staleAlerts(state, stale)
            titles.push(...r.alerts.map((a) => a.title))
            state = r.state
        }
        expect(titles).toEqual([
            'voidlight data is stale',
            'voidlight data is fresh again',
        ])
    })
    test('a first run that is fresh alerts nothing', () => {
        expect(staleAlerts(emptyUptime(), false).alerts).toEqual([])
    })
    test('fresh again is notify, so it is not buried in a digest', () => {
        const r = staleAlerts({ ...emptyUptime(), stale: true }, false)
        expect(r.alerts[0]?.severity).toBe('notify')
    })
})
