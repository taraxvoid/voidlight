/**
 * Static configuration. Targets and repositories come only from here, never
 * from a request, so there is nothing for a caller to point the Worker at.
 */

import {
    DEFAULT_STALE_MINUTES,
    type HeartbeatConfig,
    isSourceName,
    MIN_STALE_MINUTES,
} from './heartbeat'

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

export interface DomainConfig {
    name: string
    /** Named in output only when true. */
    public: boolean
}

export interface HeartbeatEntry {
    name: string
    staleAfterMinutes?: number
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
    /** Registrable domains whose expiry is named in /status.json. */
    DOMAINS?: string[] | string
    /** Secret, JSON array. Domains reported only as a count and soonest expiry. */
    PRIVATE_DOMAINS?: string
    /** Systems that push heartbeats, named in /status.json (src/heartbeat.ts). */
    HEARTBEATS?: HeartbeatEntry[] | string
    /** Secret, JSON array. Heartbeat sources reported only as a count. */
    PRIVATE_HEARTBEATS?: string
    /** Secret. HMAC key for POST /ingest/heartbeat; unset disables it. */
    HEARTBEAT_INGEST_SECRET?: string
    /**
     * JSON, one window or an array: { timezone, start, end, days? }. Alerts
     * below page severity are held outside it (src/routing.ts). Unset: no
     * holding.
     */
    ATTENTION_WINDOW?: unknown
    /** Secret. Slack incoming-webhook URL (hooks.slack.com); optional. */
    SLACK_WEBHOOK_URL?: string
    /** Secret. ntfy topic URL (https); unset disables alerts. */
    NTFY_URL?: string
    /** Secret. ntfy access token for a protected topic. */
    NTFY_TOKEN?: string
}

const heartbeats = (value: unknown, isPublic: boolean): HeartbeatConfig[] => {
    if (!Array.isArray(value)) throw new Error('heartbeats must be an array')
    return value.map((h) => {
        const name = h?.name
        const minutes = h?.staleAfterMinutes ?? DEFAULT_STALE_MINUTES
        if (
            !isSourceName(name) ||
            !Number.isInteger(minutes) ||
            minutes < MIN_STALE_MINUTES ||
            minutes > 1440
        )
            throw new Error('invalid heartbeat entry')
        return { name, staleAfterMinutes: minutes, public: isPublic }
    })
}

/**
 * One name, one source. Two entries with the same name would share a KV key,
 * and a name in both lists would put a private source under a public label.
 * The error never echoes a name, since one of them may be private.
 */
const uniqueHeartbeats = (list: HeartbeatConfig[]): HeartbeatConfig[] => {
    if (new Set(list.map((h) => h.name)).size !== list.length)
        throw new Error('duplicate heartbeat name')
    return list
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

// A registrable name, lowercase: labels of letters, digits and inner hyphens.
const DOMAIN =
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

const domains = (value: unknown, isPublic: boolean): DomainConfig[] => {
    if (!Array.isArray(value)) throw new Error('domains must be an array')
    return value.map((d) => {
        const name = String(d ?? '').toLowerCase()
        if (!DOMAIN.test(name)) throw new Error('invalid domain')
        return { name, public: isPublic }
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
        heartbeats: uniqueHeartbeats([
            ...heartbeats(json(env.HEARTBEATS), true),
            ...heartbeats(json(env.PRIVATE_HEARTBEATS), false),
        ]),
        domains: [
            ...domains(json(env.DOMAINS), true),
            ...domains(json(env.PRIVATE_DOMAINS), false),
        ],
    }
}

export type Config = ReturnType<typeof loadConfig>
