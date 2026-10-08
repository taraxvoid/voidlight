/**
 * Pure delivery-metric math over GitHub Actions workflow runs. No I/O here,
 * so every definition in the README is pinned by a unit test.
 */
import type { DeliveryMetrics, Distribution } from './schema'

export interface Run {
    event: string
    headBranch: string | null
    headSha: string
    status: string
    conclusion: string | null
    /** Epoch ms. */
    createdAt: number
    startedAt: number
    updatedAt: number
}

/** Raw per-repo numbers, kept unsummarized so repos can be pooled. */
export interface DeliveryRaw {
    deploys: number
    leadTimes: number[]
    failed: number
    total: number
    restoreTimes: number[]
    red: boolean
    ciDurations: number[]
}

const FAILED = new Set(['failure', 'timed_out', 'startup_failure'])
// cancelled, skipped, neutral, action_required and stale say nothing about
// whether the change was good, so they count neither way.
const COUNTED = new Set(['success', ...FAILED])

export const isFailure = (run: Run) =>
    run.conclusion !== null && FAILED.has(run.conclusion)

const isCounted = (run: Run) =>
    run.status === 'completed' &&
    run.conclusion !== null &&
    COUNTED.has(run.conclusion)

/** Linear-interpolated quantile; null for no samples. */
export const quantile = (values: number[], q: number): number | null => {
    if (values.length === 0) return null
    const sorted = [...values].sort((a, b) => a - b)
    const pos = (sorted.length - 1) * q
    const lo = Math.floor(pos)
    const hi = Math.ceil(pos)
    const a = sorted[lo] as number
    const b = sorted[hi] as number
    return a + (b - a) * (pos - lo)
}

const roundOrNull = (n: number | null) => (n === null ? null : Math.round(n))

/** Median and p90 of durations in seconds, rounded to whole seconds. */
export const distribution = (values: number[]): Distribution => ({
    median: roundOrNull(quantile(values, 0.5)),
    p90: roundOrNull(quantile(values, 0.9)),
    samples: values.length,
})

/** Pipeline runs for changes landing on the default branch, oldest first. */
export const defaultBranchRuns = (runs: Run[], branch: string) =>
    runs
        .filter(
            (r) =>
                r.event === 'push' && r.headBranch === branch && isCounted(r),
        )
        .sort((a, b) => a.createdAt - b.createdAt)

/** A deploy is a green pipeline run for a push to the default branch. */
export const deployRuns = (runs: Run[], branch: string) =>
    defaultBranchRuns(runs, branch).filter((r) => r.conclusion === 'success')

/**
 * Time to restore: from the moment the default branch goes red (the first
 * failing run finishes) to the moment it is green again (the next passing run
 * finishes). A streak still open at the end is reported as `red`, not as a
 * restore time, so it cannot flatter the median.
 */
export const restoreTimes = (
    runs: Run[],
    branch: string,
): { durations: number[]; red: boolean } => {
    const durations: number[] = []
    let redSince: number | null = null
    for (const run of defaultBranchRuns(runs, branch)) {
        if (isFailure(run)) {
            redSince ??= run.updatedAt
        } else if (redSince !== null) {
            durations.push((run.updatedAt - redSince) / 1000)
            redSince = null
        }
    }
    return { durations, red: redSince !== null }
}

/** Wall-clock seconds of every completed, counted run on any branch. */
export const ciDurations = (runs: Run[]) =>
    runs
        .filter((r) => isCounted(r) && r.updatedAt >= r.startedAt)
        .map((r) => (r.updatedAt - r.startedAt) / 1000)

/**
 * Lead time for one deploy: pull request opened to deploy run finished.
 * Direct pushes with no pull request have no lead time and are skipped.
 */
export const leadTime = (deploy: Run, prCreatedAt: number | null) =>
    prCreatedAt === null || prCreatedAt > deploy.updatedAt
        ? null
        : (deploy.updatedAt - prCreatedAt) / 1000

export const deliveryRaw = (
    runs: Run[],
    branch: string,
    leadTimes: number[],
): DeliveryRaw => {
    const counted = defaultBranchRuns(runs, branch)
    const restore = restoreTimes(runs, branch)
    return {
        deploys: counted.filter((r) => r.conclusion === 'success').length,
        leadTimes,
        failed: counted.filter(isFailure).length,
        total: counted.length,
        restoreTimes: restore.durations,
        red: restore.red,
        ciDurations: ciDurations(runs),
    }
}

export const summarize = (
    raws: DeliveryRaw[],
    windowDays: number,
): DeliveryMetrics => {
    const deploys = raws.reduce((n, r) => n + r.deploys, 0)
    const failed = raws.reduce((n, r) => n + r.failed, 0)
    const total = raws.reduce((n, r) => n + r.total, 0)
    return {
        deploys,
        deploysPerWeek:
            windowDays > 0 && raws.length > 0
                ? round((deploys / windowDays) * 7, 2)
                : null,
        leadTime: distribution(raws.flatMap((r) => r.leadTimes)),
        changeFailureRate: {
            rate: total === 0 ? null : round(failed / total, 4),
            failed,
            total,
        },
        timeToRestore: {
            ...distribution(raws.flatMap((r) => r.restoreTimes)),
            currentlyRed: raws.filter((r) => r.red).length,
        },
        ciDuration: distribution(raws.flatMap((r) => r.ciDurations)),
    }
}

export const round = (n: number, places: number) => {
    const f = 10 ** places
    return Math.round(n * f) / f
}
