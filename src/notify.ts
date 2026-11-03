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
    HELD_STATE,
    type HeldState,
    parseWindows,
    route,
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

export const dispatch = async (
    env: NotifyEnv,
    incoming: Alert[],
    now: number,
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

    const prev =
        (await env.STATUS.get<HeldState>(HELD_STATE, 'json')) ?? emptyHeld()
    const routed = route(prev, incoming, now, windows)

    const next = JSON.stringify(routed.state)
    if (next !== JSON.stringify(prev)) await env.STATUS.put(HELD_STATE, next)

    await sendNtfy(env, routed.send, fetcher)
    await sendSlack(env, routed.send, fetcher)
}
