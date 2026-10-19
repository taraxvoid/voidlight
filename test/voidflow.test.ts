import { describe, expect, test } from 'bun:test'
import {
    adoption,
    compareVersions,
    packageVersion,
    workflowVersions,
} from '../src/voidflow'

const SHA = 'a'.repeat(40)

describe('workflowVersions', () => {
    test('reads the version comment after a SHA pin', () => {
        const yaml = `
jobs:
  validate:
    uses: taraxvoid/voidflow/.github/workflows/site-ci.yml@${SHA} # v0.13.1
  deploy:
    steps:
      - uses: taraxvoid/voidflow/actions/cloudflare-deploy@${SHA} # v0.12.4
`
        expect(workflowVersions([yaml])).toEqual(['0.12.4', '0.13.1'])
    })
    test('reads a tag ref, dedupes across files', () => {
        expect(
            workflowVersions([
                'uses: taraxvoid/voidflow/actions/bun-install@v0.12.1',
                `uses: taraxvoid/voidflow/actions/x@${SHA} # v0.12.1`,
            ]),
        ).toEqual(['0.12.1'])
    })
    test('ignores other actions and SHA pins with no version comment', () => {
        expect(
            workflowVersions([
                `uses: actions/checkout@${SHA} # v7.0.1`,
                `uses: taraxvoid/voidflow/actions/x@${SHA}`,
            ]),
        ).toEqual([])
    })
})

describe('packageVersion', () => {
    test('exact and ranged pins, either package name', () => {
        expect(
            packageVersion(
                '{"devDependencies":{"@taraxvoid/voidflow":"0.13.0"}}',
            ),
        ).toEqual({ version: '0.13.0', exact: true })
        expect(
            packageVersion('{"devDependencies":{"voidflow":"^0.12.3"}}'),
        ).toEqual({ version: '0.12.3', exact: false })
    })
    test('null when absent, unparseable or not a version', () => {
        expect(packageVersion(null)).toBeNull()
        expect(packageVersion('{')).toBeNull()
        expect(packageVersion('{"dependencies":{"x":"1.0.0"}}')).toBeNull()
        expect(
            packageVersion(
                '{"devDependencies":{"@taraxvoid/voidflow":"github:x/y"}}',
            ),
        ).toBeNull()
    })
})

describe('adoption', () => {
    const raws = [
        { name: 'o/a', workflows: ['0.13.1'], package: null },
        {
            name: 'o/b',
            workflows: ['0.13.1'],
            package: { version: '0.11.1', exact: true },
        },
        { name: null, workflows: ['0.13.1'], package: null },
        { name: 'o/none', workflows: [], package: null },
    ]
    test('counts private consumers, names only public ones', () => {
        const a = adoption(raws, '0.13.1')
        expect(a.consumers).toBe(3)
        expect(a.current).toBe(2)
        expect(a.repos.map((r) => [r.name, r.current])).toEqual([
            ['o/a', true],
            ['o/b', false],
        ])
    })
    test('unknown latest leaves currency null, not zero', () => {
        const a = adoption(raws, null)
        expect(a.current).toBeNull()
        expect(a.repos[0]?.current).toBeNull()
    })
    test('compareVersions is numeric', () => {
        expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0)
    })
})
