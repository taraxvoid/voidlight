import { describe, expect, test } from 'bun:test'
import { type Env, loadConfig } from '../src/config'

const env = (over: Partial<Env> = {}) =>
    ({
        WINDOW_DAYS: '30',
        PUBLIC_REPOS: [{ repo: 'o/pub', workflow: 'ci.yml' }],
        PRIVATE_REPOS: '[{"repo":"o/secret"}]',
        UPTIME_TARGETS: [{ name: 'site', url: 'https://example.org/' }],
        ...over,
    }) as Env

describe('loadConfig', () => {
    test('marks visibility by source, defaults workflow', () => {
        const c = loadConfig(env())
        expect(c.repos).toEqual([
            { repo: 'o/pub', workflow: 'ci.yml', public: true },
            { repo: 'o/secret', workflow: 'ci.yml', public: false },
        ])
    })
    test('rejects path tricks in repo and workflow names', () => {
        expect(() =>
            loadConfig(env({ PUBLIC_REPOS: [{ repo: 'o/../x' } as never] })),
        ).toThrow()
        expect(() =>
            loadConfig(
                env({
                    PUBLIC_REPOS: [
                        { repo: 'o/r', workflow: '../ci.yml' } as never,
                    ],
                }),
            ),
        ).toThrow()
    })
    test('targets must be https', () => {
        expect(() =>
            loadConfig(
                env({ UPTIME_TARGETS: [{ name: 'x', url: 'http://a.b/' }] }),
            ),
        ).toThrow()
    })
})
