/**
 * Static configuration. Targets and repositories come only from here, never
 * from a request, so there is nothing for a caller to point the Worker at.
 */

export interface RepoConfig {
    /** owner/name */
    repo: string
    /** Workflow file whose default-branch runs are the deploy pipeline. */
    workflow: string
    /** Named in output only when true (public allowlist). */
    public: boolean
}

export interface UptimeConfig {
    name: string
    url: string
}

export interface Env {
    STATUS: KVNamespace
    DB: D1Database
    /** Secret. Read-only: Actions, Metadata, Pull requests, Contents, Code scanning alerts. */
    GITHUB_TOKEN: string
    WINDOW_DAYS: string
    PUBLIC_REPOS: RepoConfig[] | string
    /** Secret, JSON. Private repositories, reported only as aggregates. */
    PRIVATE_REPOS?: string
    UPTIME_TARGETS: UptimeConfig[] | string
    /** Secret. Shared HMAC key for POST /ingest/spend; unset disables it. */
    SPEND_INGEST_SECRET?: string
}

const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/
const WORKFLOW = /^[A-Za-z0-9._-]+\.ya?ml$/

const json = <T>(value: T[] | string | undefined): unknown =>
    typeof value === 'string' ? JSON.parse(value) : (value ?? [])

const repos = (value: unknown, isPublic: boolean): RepoConfig[] => {
    if (!Array.isArray(value)) throw new Error('repos must be an array')
    return value.map((r) => {
        const repo = String(r?.repo ?? '')
        const workflow = String(r?.workflow ?? 'ci.yml')
        if (!REPO.test(repo) || !WORKFLOW.test(workflow))
            throw new Error('invalid repo entry')
        return { repo, workflow, public: isPublic }
    })
}

const targets = (value: unknown): UptimeConfig[] => {
    if (!Array.isArray(value)) throw new Error('targets must be an array')
    return value.map((t) => {
        const url = new URL(String(t?.url))
        if (url.protocol !== 'https:') throw new Error('targets must be https')
        return { name: String(t?.name || url.hostname), url: url.href }
    })
}

export const loadConfig = (env: Env) => {
    const windowDays = Number.parseInt(env.WINDOW_DAYS, 10)
    return {
        windowDays: windowDays > 0 ? windowDays : 30,
        repos: [
            ...repos(json(env.PUBLIC_REPOS), true),
            ...repos(json(env.PRIVATE_REPOS), false),
        ],
        targets: targets(json(env.UPTIME_TARGETS)),
    }
}

export type Config = ReturnType<typeof loadConfig>
