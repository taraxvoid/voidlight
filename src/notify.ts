/**
 * The one place alerts leave voidlight: route by severity and attention
 * window (src/routing.ts), keep held alerts in KV, then deliver to ntfy and,
 * if configured, Slack. Called on every cron tick, even with nothing new, so
 * alerts held outside a window are flushed when it opens.
 */
import type { Alert } from './alerts'
import { send as sendNtfy } from './ntfy'
import {
    emptyHeld,
    type HeldState,
    heldKey,
    parseWindows,
    route,
    type Scope,
} from './routing'
import { sendSlack } from './slack'

export interface NotifyEnv {
    STATUS: KVNamespace
    /** Secret/var, JSON. Unset: nothing is held. */
    ATTENTION_WINDOW?: unknown
    NTFY_URL?: string
    NTFY_TOKEN?: string
    SLACK_WEBHOOK_URL?: string
}

/** Undelivered alerts kept for retry, per cron; the newest are kept. */
export const MAX_PENDING = 20

/** What a cron's held-queue key stores: routing state plus the retry list. */
interface NotifyState extends HeldState {
    /** ntfy sends that failed; retried first on the cron's next tick. */
    pending?: Alert[]
}

/**
 * The newest MAX_PENDING failures, minus any recovery whose problem alert
 * fell off the front: a lost incident drops whole, so a "back up" never
 * arrives without its "down".
 */
export const keepPending = (failed: Alert[]): Alert[] => {
    const cut = Math.max(0, failed.length - MAX_PENDING)
    const dropped = new Set(
        failed
            .slice(0, cut)
            .filter((a) => a.incident?.opens)
            .map((a) => a.incident?.key),
    )
    const open = new Set<string>()
    return failed.slice(cut).filter((a) => {
        const i = a.incident
        if (!i) return true
        if (i.opens) {
            open.add(i.key)
            return true
        }
        // Its problem alert is still queued, or was delivered before: keep.
        return open.has(i.key) || !dropped.has(i.key)
    })
}

/**
 * `scope` names the cron calling, and so which held queue it owns: each cron
 * reads and writes only its own, so overlapping runs can't overwrite each
 * other. A queue is flushed on the next tick of the cron that filled it.
 */
export const dispatch = async (
    env: NotifyEnv,
    incoming: Alert[],
    now: number,
    scope: Scope,
    fetcher: typeof fetch = fetch,
) => {
    // A malformed window must not silently swallow alerts: fail open, which
    // means deliver everything at once, and say so in the log.
    let windows: ReturnType<typeof parseWindows> = null
    try {
        windows = parseWindows(env.ATTENTION_WINDOW)
    } catch (error) {
        console.error('attention window ignored', error)
    }

    const key = heldKey(scope)
    const stored: NotifyState =
        (await env.STATUS.get<NotifyState>(key, 'json')) ?? emptyHeld()
    const { pending = [], ...prev } = stored
    const routed = route(prev, incoming, now, windows)

    // Alert state was already advanced by the caller, so an alert ntfy
    // refuses would otherwise be gone for good. Keep the failures and retry
    // them first next tick. Slack is a best-effort second sink: it gets each
    // alert once and is not retried, so a retry never duplicates there.
    const failed = await sendNtfy(env, [...pending, ...routed.send], fetcher)
    await sendSlack(env, routed.send, fetcher)

    const kept = keepPending(failed)
    const next = JSON.stringify(
        kept.length > 0 ? { ...routed.state, pending: kept } : routed.state,
    )
    if (next !== JSON.stringify(stored)) await env.STATUS.put(key, next)
}
