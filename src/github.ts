/**
 * Read-only GitHub REST client. Every URL is built from static config (repo
 * names, workflow file names), never from request input.
 */
import type { Run } from './metrics'
import type { PullSummary } from './supply-chain'

const API = 'https://api.github.com'
const MAX_PAGES = 5

export class GitHub {
    constructor(private readonly token: string) {}

    private async request(path: string): Promise<Response> {
        const res = await fetch(`${API}${path}`, {
            headers: {
                Accept: 'application/vnd.github+json',
                // No token: unauthenticated, public repositories only (local dev).
                ...(this.token
                    ? { Authorization: `Bearer ${this.token}` }
                    : {}),
                'User-Agent': 'voidlight',
                'X-GitHub-Api-Version': '2022-11-28',
            },
            redirect: 'error',
            signal: AbortSignal.timeout(15_000),
        })
        return res
    }

    async get<T>(path: string): Promise<T> {
        const res = await this.request(path)
        if (!res.ok) throw new GitHubError(res.status)
        return res.json() as Promise<T>
    }

    /** GET, or null on 403/404 (feature off or no access). */
    async maybe<T>(path: string): Promise<T | null> {
        const res = await this.request(path)
        if (res.status === 403 || res.status === 404) return null
        if (!res.ok) throw new GitHubError(res.status)
        return res.json() as Promise<T>
    }

    async defaultBranch(repo: string) {
        const r = await this.get<{ default_branch: string }>(`/repos/${repo}`)
        return r.default_branch
    }

    async workflowRuns(repo: string, workflow: string, since: Date) {
        const day = since.toISOString().slice(0, 10)
        const runs: Run[] = []
        for (let page = 1; page <= MAX_PAGES; page++) {
            const body = await this.get<{ workflow_runs: RawRun[] }>(
                `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?created=%3E%3D${day}&per_page=100&page=${page}`,
            )
            runs.push(...body.workflow_runs.map(toRun))
            if (body.workflow_runs.length < 100) break
        }
        return runs
    }

    /** When the PR that introduced `sha` was opened, or null for none. */
    async prOpenedAt(repo: string, sha: string) {
        const pulls = await this.maybe<{ created_at: string }[]>(
            `/repos/${repo}/commits/${sha}/pulls`,
        )
        const first = pulls?.[0]
        return first ? Date.parse(first.created_at) : null
    }

    async closedPulls(repo: string, since: number) {
        const pulls: PullSummary[] = []
        for (let page = 1; page <= MAX_PAGES; page++) {
            const body = await this.get<RawPull[]>(
                `/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`,
            )
            pulls.push(
                ...body.map((p) => ({
                    author: p.user?.login ?? '',
                    createdAt: Date.parse(p.created_at),
                    mergedAt: p.merged_at ? Date.parse(p.merged_at) : null,
                })),
            )
            const last = body.at(-1)
            if (
                body.length < 100 ||
                !last ||
                Date.parse(last.updated_at) < since
            )
                break
        }
        return pulls
    }

    /** Text of every workflow and local composite action file. */
    async workflowFiles(repo: string) {
        const texts: string[] = []
        for (const dir of ['.github/workflows', '.github/actions']) {
            texts.push(...(await this.yamlUnder(repo, dir, 2)))
        }
        return texts
    }

    private async yamlUnder(
        repo: string,
        dir: string,
        depth: number,
    ): Promise<string[]> {
        const entries = await this.maybe<RawContent[]>(
            `/repos/${repo}/contents/${dir}`,
        )
        if (!Array.isArray(entries)) return []
        const out: string[] = []
        for (const e of entries) {
            if (e.type === 'dir' && depth > 0) {
                out.push(...(await this.yamlUnder(repo, e.path, depth - 1)))
            } else if (e.type === 'file' && /\.ya?ml$/.test(e.name)) {
                const file = await this.get<{ content: string }>(
                    `/repos/${repo}/contents/${e.path}`,
                )
                out.push(atob(file.content.replace(/\n/g, '')))
            }
        }
        return out
    }

    /** Decoded text of one file on the default branch, or null if absent. */
    async fileText(repo: string, path: string) {
        const file = await this.maybe<{ content?: string }>(
            `/repos/${repo}/contents/${path}`,
        )
        return file?.content ? atob(file.content.replace(/\n/g, '')) : null
    }

    /** Tag of the latest non-prerelease release, or null for none. */
    async latestRelease(repo: string) {
        const r = await this.maybe<{ tag_name: string }>(
            `/repos/${repo}/releases/latest`,
        )
        return r?.tag_name ?? null
    }

    /** Open code-scanning alerts for a tool, or null if none are reported. */
    async openAlerts(repo: string, tool: string) {
        const alerts = await this.maybe<unknown[]>(
            `/repos/${repo}/code-scanning/alerts?state=open&tool_name=${encodeURIComponent(tool)}&per_page=100`,
        )
        return alerts === null ? null : alerts.length
    }
}

export class GitHubError extends Error {
    constructor(readonly status: number) {
        super(`GitHub API ${status}`)
    }
}

interface RawRun {
    event: string
    head_branch: string | null
    head_sha: string
    status: string
    conclusion: string | null
    created_at: string
    run_started_at?: string
    updated_at: string
}

interface RawPull {
    user: { login: string } | null
    created_at: string
    updated_at: string
    merged_at: string | null
}

interface RawContent {
    type: string
    name: string
    path: string
}

const toRun = (r: RawRun): Run => ({
    event: r.event,
    headBranch: r.head_branch,
    headSha: r.head_sha,
    status: r.status,
    conclusion: r.conclusion,
    createdAt: Date.parse(r.created_at),
    startedAt: Date.parse(r.run_started_at ?? r.created_at),
    updatedAt: Date.parse(r.updated_at),
})
