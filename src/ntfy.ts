/**
 * ntfy (https://ntfy.sh, or a self-hosted server) push delivery. The topic URL
 * is a secret: on ntfy.sh, anyone who knows a topic can read it, so use an
 * unguessable topic name, or a reserved topic plus an access token.
 */
import type { Alert } from './alerts'

const PRIORITY = { default: '3', high: '4', urgent: '5' } as const

export const ntfyUrl = (value: string | undefined): string | null => {
    if (!value) return null
    const url = new URL(value)
    if (url.protocol !== 'https:') throw new Error('NTFY_URL must be https')
    if (url.pathname.length < 2) throw new Error('NTFY_URL needs a topic')
    return url.href
}

export const request = (url: string, token: string | undefined, a: Alert) =>
    new Request(url, {
        method: 'POST',
        body: a.body,
        headers: {
            Title: a.title.replace(/[^\x20-\x7e]/g, ''),
            Priority: PRIORITY[a.priority],
            Tags: a.tags.join(','),
            'User-Agent': 'voidlight',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
    })

/**
 * Sends each alert and returns the ones ntfy didn't accept, in order, so the
 * caller can retry them. A failed send is logged and never fails the cron.
 * Disabled (no or invalid NTFY_URL) returns nothing to retry.
 */
export const send = async (
    env: { NTFY_URL?: string; NTFY_TOKEN?: string },
    alerts: Alert[],
    fetcher: typeof fetch = fetch,
): Promise<Alert[]> => {
    if (alerts.length === 0) return []
    let url: string | null
    try {
        url = ntfyUrl(env.NTFY_URL)
    } catch (error) {
        console.error('ntfy disabled', error)
        return []
    }
    if (!url) return []
    const failed: Alert[] = []
    for (const a of alerts) {
        try {
            const res = await fetcher(request(url, env.NTFY_TOKEN, a), {
                signal: AbortSignal.timeout(10_000),
            })
            // The status decides; a cleanup error can't turn an accepted
            // alert into a retry (and a duplicate push).
            if (!res.ok) {
                console.error('ntfy send failed', res.status)
                failed.push(a)
            }
            await res.body?.cancel().catch(() => {})
        } catch (error) {
            console.error('ntfy send failed', error)
            failed.push(a)
        }
    }
    return failed
}
