/**
 * Slack incoming-webhook delivery, an optional second sink beside ntfy. The
 * webhook URL is a secret and is pinned to hooks.slack.com, so a mistyped or
 * hostile value can't point alerts (or the Worker's requests) elsewhere.
 * Alerts reaching here are already sanitized: private repos and domains are
 * never named, same as for ntfy.
 */
import type { Alert } from './alerts'

export const slackUrl = (value: string | undefined): string | null => {
    if (!value) return null
    const url = new URL(value)
    if (url.protocol !== 'https:')
        throw new Error('SLACK_WEBHOOK_URL must be https')
    if (url.hostname !== 'hooks.slack.com')
        throw new Error('SLACK_WEBHOOK_URL must be on hooks.slack.com')
    if (!url.pathname.startsWith('/services/'))
        throw new Error('SLACK_WEBHOOK_URL needs a /services/ path')
    return url.href
}

/** Slack mrkdwn reserves & < > for its own markup. */
const escapeMrkdwn = (text: string) =>
    text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export const slackText = (a: Alert) =>
    `${a.tags.map((t) => `:${t}:`).join('')} *${escapeMrkdwn(a.title)}*\n${escapeMrkdwn(a.body)}`.trim()

export const slackRequest = (url: string, a: Alert) =>
    new Request(url, {
        method: 'POST',
        body: JSON.stringify({ text: slackText(a) }),
        headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'voidlight',
        },
    })

/** Sends each alert; a failed send is logged and never fails the cron. */
export const sendSlack = async (
    env: { SLACK_WEBHOOK_URL?: string },
    alerts: Alert[],
    fetcher: typeof fetch = fetch,
) => {
    if (alerts.length === 0) return
    let url: string | null
    try {
        url = slackUrl(env.SLACK_WEBHOOK_URL)
    } catch (error) {
        console.error('slack disabled', error)
        return
    }
    if (!url) return
    for (const a of alerts) {
        try {
            const res = await fetcher(slackRequest(url, a), {
                signal: AbortSignal.timeout(10_000),
            })
            await res.body?.cancel()
            if (!res.ok) console.error('slack send failed', res.status)
        } catch (error) {
            console.error('slack send failed', error)
        }
    }
}
