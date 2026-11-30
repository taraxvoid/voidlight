import { describe, expect, test } from 'bun:test'
import { badge, badgeNames, formatDuration } from '../src/badges'
import { summarize } from '../src/metrics'
import type { StatusSnapshot } from '../src/schema'

const snapshot = (over: Partial<StatusSnapshot> = {}): StatusSnapshot => ({
    version: 1,
    generatedAt: '2026-10-06T00:00:00.000Z',
    windowDays: 30,
    repos: { public: [], privateCount: 0 },
    delivery: summarize([], 30),
    supplyChain: {
        renovateMerged: 0,
        renovateTimeOpen: { median: null, p90: null, samples: 0 },
        pinnedRefs: { pinned: 9, total: 10, rate: 0.9 },
        findings: { zizmor: null, gitleaks: null },
    },
    uptime: [],
    warnings: [],
    ...over,
})

describe('badges', () => {
    test('every listed badge renders', () => {
        for (const name of badgeNames) {
            expect(badge(name, snapshot())?.schemaVersion).toBe(1)
        }
    })
    test('unknown and prototype names are rejected', () => {
        expect(badge('nope', snapshot())).toBeNull()
        expect(badge('constructor', snapshot())).toBeNull()
    })
    test('missing data says n/a in grey', () => {
        const b = badge('change-failure-rate', snapshot())
        expect(b?.message).toBe('n/a')
        expect(b?.color).toBe('lightgrey')
    })
    test('pinned rate', () => {
        expect(badge('sha-pinned', snapshot())?.message).toBe('90%')
    })
    test('a stale snapshot greys every badge but keeps its message', () => {
        const b = badge('sha-pinned', snapshot({ stale: true }))
        expect(b?.color).toBe('lightgrey')
        expect(b?.message).toBe('90%')
        for (const name of badgeNames)
            expect(badge(name, snapshot({ stale: true }))?.color).toBe(
                'lightgrey',
            )
    })
})

describe('formatDuration', () => {
    test('units', () => {
        expect(formatDuration(null)).toBe('n/a')
        expect(formatDuration(45)).toBe('45s')
        expect(formatDuration(720)).toBe('12m')
        expect(formatDuration(3 * 3600)).toBe('3.0h')
        expect(formatDuration(3 * 86400)).toBe('3.0d')
    })
    test('voidflow badge names the version, not "latest"', () => {
        const b = badge(
            'voidflow',
            snapshot({
                voidflow: {
                    latest: '0.13.1',
                    consumers: 8,
                    current: 6,
                    repos: [],
                },
            }),
        )
        expect(b?.message).toBe('v0.13.1 - 6/8 current')
        expect(b?.color).toBe('yellow')
        expect(badge('voidflow', snapshot())?.message).toBe('n/a')
    })
})
