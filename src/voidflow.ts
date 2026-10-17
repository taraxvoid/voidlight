/**
 * Which voidflow release each consumer is on. Pure parsing over workflow
 * files and package.json; the GitHub reads live in src/collect.ts.
 */
import type { VoidflowAdoption, VoidflowConsumer } from './schema'

export const VOIDFLOW_REPO = 'taraxvoid/voidflow'

const SEMVER = /^v?(\d+\.\d+\.\d+)$/
// `uses: taraxvoid/voidflow/<path>@<ref> # vX.Y.Z`. The ref is a full SHA
// (version in the comment) or, against house rules, a tag.
const USES =
    /taraxvoid\/voidflow\/[^@\s]+@([^\s#]+)(?:\s*#\s*(v?\d+\.\d+\.\d+))?/g
const PACKAGES = ['@taraxvoid/voidflow', 'voidflow']

export const compareVersions = (a: string, b: string) => {
    const pa = a.split('.').map(Number)
    const pb = b.split('.').map(Number)
    for (let i = 0; i < 3; i++) {
        const d = (pa[i] ?? 0) - (pb[i] ?? 0)
        if (d !== 0) return d
    }
    return 0
}

const clean = (v: string | undefined) => SEMVER.exec(v ?? '')?.[1] ?? null

/** Distinct voidflow versions referenced by `uses:` lines, ascending. */
export const workflowVersions = (yamls: string[]): string[] => {
    const found = new Set<string>()
    for (const yaml of yamls) {
        for (const m of yaml.matchAll(USES)) {
            const v = clean(m[1]) ?? clean(m[2])
            if (v) found.add(v)
        }
    }
    return [...found].sort(compareVersions)
}

/**
 * The voidflow version a package.json depends on. A range (`^0.12.3`) is
 * reported by its floor; `exact` says whether it was pinned.
 */
export const packageVersion = (
    text: string | null,
): { version: string; exact: boolean } | null => {
    if (!text) return null
    let pkg: Record<string, Record<string, string> | undefined>
    try {
        pkg = JSON.parse(text)
    } catch {
        return null
    }
    for (const field of ['devDependencies', 'dependencies']) {
        for (const name of PACKAGES) {
            const spec = pkg[field]?.[name]
            if (typeof spec !== 'string') continue
            const version = clean(spec.replace(/^[\^~=]/, ''))
            if (version) return { version, exact: /^\d/.test(spec) }
        }
    }
    return null
}

export interface ConsumerRaw {
    /** owner/name; null for private repositories. */
    name: string | null
    workflows: string[]
    package: { version: string; exact: boolean } | null
}

const isCurrent = (c: ConsumerRaw, latest: string) =>
    c.workflows.every((v) => v === latest) &&
    (c.package === null || c.package.version === latest)

/**
 * Fleet adoption of the latest voidflow release. Repositories that reference
 * no voidflow version at all are not consumers.
 */
export const adoption = (
    raws: ConsumerRaw[],
    latest: string | null,
): VoidflowAdoption => {
    const consumers = raws.filter(
        (c) => c.workflows.length > 0 || c.package !== null,
    )
    const repos: VoidflowConsumer[] = consumers
        .filter((c): c is ConsumerRaw & { name: string } => c.name !== null)
        .map((c) => ({
            name: c.name,
            workflows: c.workflows,
            package: c.package?.version ?? null,
            packagePinned: c.package?.exact ?? null,
            current: latest === null ? null : isCurrent(c, latest),
        }))
    return {
        latest,
        consumers: consumers.length,
        current:
            latest === null
                ? null
                : consumers.filter((c) => isCurrent(c, latest)).length,
        repos,
    }
}
