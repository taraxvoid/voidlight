/**
 * voidlight: read-only fleet status.
 *
 *   GET /status.json        latest snapshot (see src/schema.ts)
 *   GET /badge/<metric>     shields.io endpoint JSON
 *
 * Crons: hourly GitHub collection, uptime probes every 5 minutes.
 */
import { handle, refreshAll, refreshUptime, UPTIME_CRON } from './app'
import type { Env } from './config'

export default {
    fetch: (request, env) => handle(request, env),
    scheduled: async (controller, env, ctx) => {
        const now = controller.scheduledTime
        ctx.waitUntil(
            controller.cron === UPTIME_CRON
                ? refreshUptime(env, now)
                : refreshAll(env, now),
        )
    },
} satisfies ExportedHandler<Env>
