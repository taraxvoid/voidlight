/**
 * Hourly collection: GitHub delivery and supply-chain numbers per repo,
 * pooled into one snapshot. Private repositories contribute to the totals
 * but never appear by name, in the snapshot or in its warnings.
 */
import type { Config, RepoConfig } from './config'
import { GitHub, GitHubError } from './github'
import {
    type DeliveryRaw,
    deliveryRaw,
    deployRuns,
    distribution,
    leadTime,
    round,
    summarize,
} from './metrics'
import type { PublicRepo, StatusSnapshot } from './schema'
import { pinnedRefs, renovateTimesOpen } from './supply-chain'
import { uptimeSummary } from './uptime'
import {
    adoption,
    type ConsumerRaw,
    packageVersion,
    VOIDFLOW_REPO,
    workflowVersions,
} from './voidflow'

const DAY = 86_400_000
/** Uncached PR lookups per collection, to stay well inside API limits. */
const LEAD_TIME_LOOKUPS = 60

interface RepoResult {
    raw: DeliveryRaw
    renovate: number[]
    pinned: { pinned: number; total: number }
    zizmor: number | null
    gitleaks: number | null
    voidflow: ConsumerRaw | null
}

/** Per-repo state the alert rules need; private names stay internal. */
export interface RepoSignalRaw {
    repo: string
    public: boolean
    red: boolean
}

export interface Collected {
    snapshot: StatusSnapshot
    repoSignals: RepoSignalRaw[]
}

const cachedPrOpened = async (
    db: D1Database,
    gh: GitHub,
    repo: string,
    sha: string,
    budget: { left: number; skipped: number },
): Promise<number | null | undefined> => {
    const row = await db
        .prepare('SELECT opened_at FROM pr_opened WHERE repo = ? AND sha = ?')
        .bind(repo, sha)
        .first<{ opened_at: number | null }>()
    if (row) return row.opened_at
    if (budget.left <= 0) {
        budget.skipped++
        return undefined
    }
    budget.left--
    const opened = await gh.prOpenedAt(repo, sha)
    await db
        .prepare('INSERT OR REPLACE INTO pr_opened VALUES (?, ?, ?)')
        .bind(repo, sha, opened)
        .run()
    return opened
}

const collectRepo = async (
    gh: GitHub,
    db: D1Database,
    repo: RepoConfig,
    windowStart: number,
    budget: { left: number; skipped: number },
): Promise<RepoResult> => {
    const branch = await gh.defaultBranch(repo.repo)
    const runs = await gh.workflowRuns(
        repo.repo,
        repo.workflow,
        new Date(windowStart),
    )
    const inWindow = runs.filter((r) => r.createdAt >= windowStart)

    const leadTimes: number[] = []
    for (const deploy of deployRuns(inWindow, branch).reverse()) {
        const opened = await cachedPrOpened(
            db,
            gh,
            repo.repo,
            deploy.headSha,
            budget,
        )
        if (opened === undefined) continue
        const seconds = leadTime(deploy, opened)
        if (seconds !== null) leadTimes.push(seconds)
    }

    const pinned = { pinned: 0, total: 0 }
    const yamls = await gh.workflowFiles(repo.repo)
    for (const text of yamls) {
        const counts = pinnedRefs(text)
        pinned.pinned += counts.pinned
        pinned.total += counts.total
    }
    // voidflow does not consume itself.
    const voidflow =
        repo.repo === VOIDFLOW_REPO
            ? null
            : {
                  name: repo.public ? repo.repo : null,
                  workflows: workflowVersions(yamls),
                  package: packageVersion(
                      await gh.fileText(repo.repo, 'package.json'),
                  ),
              }

    return {
        raw: deliveryRaw(inWindow, branch, leadTimes),
        renovate: renovateTimesOpen(
            await gh.closedPulls(repo.repo, windowStart),
            windowStart,
        ),
        pinned,
        zizmor: await gh.openAlerts(repo.repo, 'zizmor'),
        gitleaks: await gh.openAlerts(repo.repo, 'gitleaks'),
        voidflow,
    }
}

const sumOrNull = (values: (number | null)[]) =>
    values.every((v) => v === null)
        ? null
        : values.reduce<number>((n, v) => n + (v ?? 0), 0)

export const collect = async (
    env: { DB: D1Database; GITHUB_TOKEN: string },
    config: Config,
    now: number,
): Promise<Collected> => {
    const gh = new GitHub(env.GITHUB_TOKEN)
    const windowStart = now - config.windowDays * DAY
    const budget = { left: LEAD_TIME_LOOKUPS, skipped: 0 }
    const results: RepoResult[] = []
    const publicRepos: PublicRepo[] = []
    const warnings: string[] = []
    const repoSignals: RepoSignalRaw[] = []
    let privateFailures = 0

    for (const repo of config.repos) {
        try {
            const result = await collectRepo(
                gh,
                env.DB,
                repo,
                windowStart,
                budget,
            )
            results.push(result)
            repoSignals.push({
                repo: repo.repo,
                public: repo.public,
                red: result.raw.red,
            })
            if (repo.public) {
                publicRepos.push({
                    name: repo.repo,
                    url: `https://github.com/${repo.repo}`,
                    delivery: summarize([result.raw], config.windowDays),
                })
            }
        } catch (error) {
            const status =
                error instanceof GitHubError ? ` (HTTP ${error.status})` : ''
            if (repo.public) {
                warnings.push(`${repo.repo} could not be read${status}`)
            } else {
                privateFailures++
            }
            console.error(
                'collect failed',
                repo.public ? repo.repo : '*',
                error,
            )
        }
    }
    if (privateFailures > 0) {
        warnings.push(
            `${privateFailures} private ${privateFailures === 1 ? 'repository' : 'repositories'} could not be read`,
        )
    }
    if (budget.skipped > 0) {
        warnings.push('Lead time is partial; more commits are looked up hourly')
    }

    const pinned = results.reduce(
        (acc, r) => ({
            pinned: acc.pinned + r.pinned.pinned,
            total: acc.total + r.pinned.total,
        }),
        { pinned: 0, total: 0 },
    )
    const renovate = results.flatMap((r) => r.renovate)

    let latest: string | null = null
    try {
        const tag = await gh.latestRelease(VOIDFLOW_REPO)
        latest = tag?.replace(/^v/, '') ?? null
    } catch (error) {
        warnings.push('The latest voidflow release could not be read')
        console.error('voidflow release', error)
    }

    const snapshot: StatusSnapshot = {
        version: 1,
        generatedAt: new Date(now).toISOString(),
        windowDays: config.windowDays,
        repos: {
            public: publicRepos,
            privateCount: config.repos.filter((r) => !r.public).length,
        },
        delivery: summarize(
            results.map((r) => r.raw),
            config.windowDays,
        ),
        supplyChain: {
            renovateMerged: renovate.length,
            renovateTimeOpen: distribution(renovate),
            pinnedRefs: {
                ...pinned,
                rate:
                    pinned.total === 0
                        ? null
                        : round(pinned.pinned / pinned.total, 4),
            },
            findings: {
                zizmor: sumOrNull(results.map((r) => r.zizmor)),
                gitleaks: sumOrNull(results.map((r) => r.gitleaks)),
            },
        },
        uptime: await uptimeSummary(env.DB, config.targets, now),
        voidflow: adoption(
            results.flatMap((r) => (r.voidflow ? [r.voidflow] : [])),
            latest,
        ),
        warnings,
    }
    return { snapshot, repoSignals }
}

/** Headline numbers for today's rollup row. */
export const rollup = (s: StatusSnapshot): [string, number | null][] => [
    ['deploys', s.delivery.deploys],
    ['lead_time_median_s', s.delivery.leadTime.median],
    ['change_failure_rate', s.delivery.changeFailureRate.rate],
    ['time_to_restore_median_s', s.delivery.timeToRestore.median],
    ['ci_duration_median_s', s.delivery.ciDuration.median],
    ['pinned_rate', s.supplyChain.pinnedRefs.rate],
    ['renovate_merged', s.supplyChain.renovateMerged],
]

export const writeRollup = async (db: D1Database, s: StatusSnapshot) => {
    const day = s.generatedAt.slice(0, 10)
    await db.batch(
        rollup(s).map(([metric, value]) =>
            db
                .prepare('INSERT OR REPLACE INTO daily VALUES (?, ?, ?)')
                .bind(day, metric, value),
        ),
    )
}
