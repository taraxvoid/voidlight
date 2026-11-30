/** shields.io endpoint badges (https://shields.io/badges/endpoint-badge). */
import type { StatusSnapshot } from './schema'

export interface Badge {
    schemaVersion: 1
    label: string
    message: string
    color: string
}

export const formatDuration = (seconds: number | null) => {
    if (seconds === null) return 'n/a'
    if (seconds < 90) return `${Math.round(seconds)}s`
    if (seconds < 90 * 60) return `${Math.round(seconds / 60)}m`
    if (seconds < 48 * 3600) return `${(seconds / 3600).toFixed(1)}h`
    return `${(seconds / 86400).toFixed(1)}d`
}

const percent = (rate: number | null, places = 0) =>
    rate === null ? 'n/a' : `${(rate * 100).toFixed(places)}%`

const GREY = 'lightgrey'

const BADGES: Record<
    string,
    (s: StatusSnapshot) => Omit<Badge, 'schemaVersion'>
> = {
    'deploy-frequency': (s) => ({
        label: 'deploys',
        message:
            s.delivery.deploysPerWeek === null
                ? 'n/a'
                : `${s.delivery.deploysPerWeek}/week`,
        color: s.delivery.deploysPerWeek ? 'blue' : GREY,
    }),
    'lead-time': (s) => ({
        label: 'lead time (p50)',
        message: formatDuration(s.delivery.leadTime.median),
        color: s.delivery.leadTime.median === null ? GREY : 'blue',
    }),
    'change-failure-rate': (s) => {
        const rate = s.delivery.changeFailureRate.rate
        return {
            label: 'change failure rate',
            message: percent(rate),
            color:
                rate === null
                    ? GREY
                    : rate <= 0.15
                      ? 'brightgreen'
                      : rate <= 0.3
                        ? 'yellow'
                        : 'orange',
        }
    },
    'time-to-restore': (s) => ({
        label: 'time to restore (p50)',
        message: formatDuration(s.delivery.timeToRestore.median),
        color: s.delivery.timeToRestore.median === null ? GREY : 'blue',
    }),
    'sha-pinned': (s) => {
        const rate = s.supplyChain.pinnedRefs.rate
        return {
            label: 'actions SHA-pinned',
            message: percent(rate),
            color: rate === null ? GREY : rate === 1 ? 'brightgreen' : 'yellow',
        }
    },
    voidflow: (s) => {
        const v = s.voidflow
        if (!v || v.latest === null || v.current === null) {
            return { label: 'voidflow', message: 'n/a', color: GREY }
        }
        return {
            label: 'voidflow',
            message: `v${v.latest} - ${v.current}/${v.consumers} current`,
            color: v.current === v.consumers ? 'brightgreen' : 'yellow',
        }
    },
    uptime: (s) => {
        const rates = s.uptime
            .map((t) => t.uptime30d)
            .filter((r): r is number => r !== null)
        const rate =
            rates.length === 0
                ? null
                : rates.reduce((a, b) => a + b, 0) / rates.length
        return {
            label: 'uptime (30d)',
            message: percent(rate, 2),
            color:
                rate === null
                    ? GREY
                    : rate >= 0.999
                      ? 'brightgreen'
                      : rate >= 0.99
                        ? 'yellow'
                        : 'red',
        }
    },
}

export const badgeNames = Object.keys(BADGES)

export const badge = (name: string, s: StatusSnapshot): Badge | null => {
    const make = Object.hasOwn(BADGES, name) ? BADGES[name] : undefined
    if (!make) return null
    const b = make(s)
    // Stale data keeps its message but loses its colour, so a badge in a
    // README never implies the numbers are current.
    return { schemaVersion: 1, ...b, ...(s.stale ? { color: GREY } : {}) }
}
