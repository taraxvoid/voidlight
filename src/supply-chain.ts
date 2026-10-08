/** Pure supply-chain checks over workflow files and pull requests. */
const USES = /^\s*(?:-\s+)?uses:\s*["']?([^"'\s#]+)/
const FULL_SHA = /@[0-9a-f]{40}$/

/**
 * Count `uses:` refs in a workflow or composite action and how many are pinned
 * to a full commit SHA. Local actions (`./...`) and `docker://` images are not
 * third-party action refs and are not counted.
 */
export const pinnedRefs = (yaml: string) => {
    let pinned = 0
    let total = 0
    for (const line of yaml.split('\n')) {
        const ref = USES.exec(line)?.[1]
        if (!ref || ref.startsWith('./') || ref.startsWith('docker://'))
            continue
        total++
        if (FULL_SHA.test(ref)) pinned++
    }
    return { pinned, total }
}

export interface PullSummary {
    author: string
    createdAt: number
    mergedAt: number | null
}

const RENOVATE = new Set(['renovate[bot]', 'renovate-bot'])

/** Seconds each Renovate PR merged inside the window was open. */
export const renovateTimesOpen = (
    pulls: PullSummary[],
    windowStart: number,
): number[] =>
    pulls
        .filter(
            (p) =>
                RENOVATE.has(p.author) &&
                p.mergedAt !== null &&
                p.mergedAt >= windowStart,
        )
        .map((p) => ((p.mergedAt as number) - p.createdAt) / 1000)
