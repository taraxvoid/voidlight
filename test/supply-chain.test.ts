import { describe, expect, test } from 'bun:test'
import { pinnedRefs, renovateTimesOpen } from '../src/supply-chain'

const SHA = 'a'.repeat(40)

describe('pinnedRefs', () => {
    test('counts third-party refs and full-SHA pins', () => {
        const yaml = `
jobs:
  a:
    uses: org/repo/.github/workflows/x.yml@${SHA} # v1
    steps:
      - uses: actions/checkout@${SHA} # v7
      - uses: "actions/cache@v4"
      - uses: ./.github/actions/setup
      - uses: docker://alpine:3
      - name: not a ref
        run: echo "uses: fake@v1"
      - uses: org/short@abc1234
`
        expect(pinnedRefs(yaml)).toEqual({ pinned: 2, total: 4 })
    })
})

describe('renovateTimesOpen', () => {
    test('merged Renovate PRs inside the window only', () => {
        const pulls = [
            { author: 'renovate[bot]', createdAt: 0, mergedAt: 7200_000 },
            { author: 'renovate[bot]', createdAt: 0, mergedAt: null },
            { author: 'renovate[bot]', createdAt: 0, mergedAt: 10 },
            { author: 'someone', createdAt: 0, mergedAt: 7200_000 },
        ]
        expect(renovateTimesOpen(pulls, 1000)).toEqual([7200])
    })
})
