import { describe, expect, test } from 'bun:test'
import {
    ciDurations,
    deliveryRaw,
    deployRuns,
    leadTime,
    quantile,
    type Run,
    restoreTimes,
    summarize,
} from '../src/metrics'

const MIN = 60_000
let clock = 0
const run = (conclusion: string | null, over: Partial<Run> = {}): Run => {
    clock += 10 * MIN
    return {
        event: 'push',
        headBranch: 'main',
        headSha: `sha${clock}`,
        status: conclusion === null ? 'in_progress' : 'completed',
        conclusion,
        createdAt: clock,
        startedAt: clock,
        updatedAt: clock + 5 * MIN,
        ...over,
    }
}

describe('quantile', () => {
    test('null without samples', () => {
        expect(quantile([], 0.5)).toBeNull()
    })
    test('interpolates', () => {
        expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5)
        expect(quantile([10], 0.9)).toBe(10)
        expect(quantile([0, 10], 0.9)).toBe(9)
    })
})

describe('deploys and change failure rate', () => {
    test('only completed push runs on the default branch count', () => {
        const runs = [
            run('success'),
            run('failure'),
            run('success', { headBranch: 'feature' }),
            run('success', { event: 'pull_request' }),
            run('cancelled'),
            run('skipped'),
            run(null),
            run('timed_out'),
            run('success'),
        ]
        expect(deployRuns(runs, 'main')).toHaveLength(2)
        const raw = deliveryRaw(runs, 'main', [])
        expect(raw.deploys).toBe(2)
        // failure + timed_out out of 4 counted (cancelled/skipped/in-progress excluded)
        expect(raw.failed).toBe(2)
        expect(raw.total).toBe(4)
    })
})

describe('time to restore', () => {
    test('measures from first red finish to next green finish', () => {
        const a = run('failure')
        const b = run('failure')
        const c = run('success')
        const { durations, red } = restoreTimes([c, b, a], 'main')
        expect(durations).toEqual([(c.updatedAt - a.updatedAt) / 1000])
        expect(red).toBe(false)
    })
    test('an unresolved streak is reported as red, not as a duration', () => {
        const { durations, red } = restoreTimes(
            [run('success'), run('failure')],
            'main',
        )
        expect(durations).toEqual([])
        expect(red).toBe(true)
    })
    test('cancelled runs neither break nor end a streak', () => {
        const a = run('failure')
        const b = run('cancelled')
        const c = run('success')
        expect(restoreTimes([a, b, c], 'main').durations).toEqual([
            (c.updatedAt - a.updatedAt) / 1000,
        ])
    })
})

describe('lead time', () => {
    test('PR opened to deploy finished', () => {
        const deploy = run('success')
        expect(leadTime(deploy, deploy.updatedAt - 3600_000)).toBe(3600)
    })
    test('direct pushes and impossible orderings have none', () => {
        const deploy = run('success')
        expect(leadTime(deploy, null)).toBeNull()
        expect(leadTime(deploy, deploy.updatedAt + 1)).toBeNull()
    })
})

describe('ci duration', () => {
    test('counts every branch, skips cancelled', () => {
        const runs = [
            run('success', { headBranch: 'x', event: 'pull_request' }),
            run('cancelled'),
        ]
        expect(ciDurations(runs)).toEqual([300])
    })
})

describe('summarize', () => {
    test('pools repos and keeps failures in', () => {
        const a = deliveryRaw([run('success'), run('failure')], 'main', [60])
        const b = deliveryRaw([run('success'), run('success')], 'main', [180])
        const s = summarize([a, b], 7)
        expect(s.deploys).toBe(3)
        expect(s.deploysPerWeek).toBe(3)
        expect(s.changeFailureRate).toEqual({ rate: 0.25, failed: 1, total: 4 })
        expect(s.leadTime.median).toBe(120)
        expect(s.timeToRestore.currentlyRed).toBe(1)
    })
    test('no data is null, not zero', () => {
        const s = summarize([], 30)
        expect(s.deploysPerWeek).toBeNull()
        expect(s.changeFailureRate.rate).toBeNull()
        expect(s.leadTime.median).toBeNull()
    })
})
