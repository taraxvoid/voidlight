/**
 * The public shape of `GET /status.json`. Consumers (the taraxvoid.com
 * status page, badges) depend on it, so changes are additive; a breaking
 * change bumps `version`.
 *
 * Durations are seconds. Rates are 0..1. `null` means "no data in the
 * window", never zero.
 */
import type { SpendView } from './spend'

export interface Distribution {
    median: number | null
    p90: number | null
    samples: number
}

export interface DeliveryMetrics {
    /** Successful default-branch pipeline runs (deploys) in the window. */
    deploys: number
    deploysPerWeek: number | null
    /** Pull request opened -> deploy run finished green. */
    leadTime: Distribution
    changeFailureRate: {
        rate: number | null
        failed: number
        total: number
    }
    /** First red default-branch run -> next green run. */
    timeToRestore: Distribution & {
        /** Repositories whose default branch is red right now. */
        currentlyRed: number
    }
    /** Every completed run of the pipeline workflow, any branch. */
    ciDuration: Distribution
}

export interface SupplyChainMetrics {
    renovateMerged: number
    /** Seconds a merged Renovate PR was open. */
    renovateTimeOpen: Distribution
    pinnedRefs: { pinned: number; total: number; rate: number | null }
    /** Open code-scanning alerts by tool; null when a tool reports nothing. */
    findings: { zizmor: number | null; gitleaks: number | null }
}

export interface UptimeTarget {
    name: string
    url: string
    up: boolean | null
    status: number | null
    latencyMs: number | null
    checkedAt: string | null
    uptime24h: number | null
    uptime30d: number | null
}

/** One voidflow consumer on the public allowlist. */
export interface VoidflowConsumer {
    name: string
    /** Versions referenced by `uses:` in workflows and actions, ascending. */
    workflows: string[]
    /** `@taraxvoid/voidflow` in package.json (a range's floor), or null. */
    package: string | null
    /** False when package.json uses a range instead of an exact pin. */
    packagePinned: boolean | null
    /** Every reference is the latest release; null when that is unknown. */
    current: boolean | null
}

export interface VoidflowAdoption {
    /** Latest voidflow release, without the `v`. */
    latest: string | null
    /** Repositories referencing any voidflow version (private included). */
    consumers: number
    /** Consumers whose every reference is `latest`. */
    current: number | null
    repos: VoidflowConsumer[]
}

export interface DomainExpiry {
    name: string
    expiresAt: string | null
    daysLeft: number | null
}

export interface DomainsSection {
    checkedAt: string
    named: DomainExpiry[]
    /** Private domains are never named: a count and the soonest expiry. */
    privateCount: number
    privateSoonestDays: number | null
}

export interface HeartbeatView {
    name: string
    lastSeen: string | null
    /** null until the first heartbeat has been received. */
    up: boolean | null
}

/** Systems that push heartbeats (src/heartbeat.ts), such as flock. */
export interface HeartbeatsSection {
    named: HeartbeatView[]
    /** Private sources are never named: a count and how many are down. */
    privateCount: number
    privateDown: number
}

/** Per-repo detail, only for repositories on the public allowlist. */
export interface PublicRepo {
    name: string
    url: string
    delivery: DeliveryMetrics
}

export interface StatusSnapshot {
    version: 1
    generatedAt: string
    windowDays: number
    repos: { public: PublicRepo[]; privateCount: number }
    delivery: DeliveryMetrics
    supplyChain: SupplyChainMetrics
    uptime: UptimeTarget[]
    /** Set when served: `generatedAt` is invalid or over 3 hours old. */
    stale?: boolean
    /** Fleet adoption of the latest voidflow release. */
    voidflow?: VoidflowAdoption
    /** Registration expiry from RDAP, refreshed daily. */
    domains?: DomainsSection | null
    /** Generic problems collecting data. Never names a private repository. */
    warnings: string[]
    /**
     * Agent spend containment (src/spend.ts), merged in when served; null
     * until rookery's `spend.py publish` has pushed one.
     */
    spend?: SpendView | null
    /**
     * Pushed heartbeats (src/heartbeat.ts), merged in when served; absent
     * when none are configured.
     */
    heartbeats?: HeartbeatsSection
}
