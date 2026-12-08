import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const severities = ['info', 'low', 'moderate', 'high', 'critical'];
const fail = () => {
    throw new Error('Audit evidence is incomplete or invalid');
};
const record = (value) =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

/** Compare advisory identities AND installed dependency paths, never just counts. */
export function normalizeAudit(report, exitCode) {
    if (
        ![0, 1].includes(exitCode) ||
        !record(report) ||
        report.error ||
        report.auditReportVersion !== 2 ||
        !record(report.vulnerabilities) ||
        !record(report.metadata?.vulnerabilities)
    )
        fail();
    const entries = Object.entries(report.vulnerabilities);
    if (entries.length > 10000) fail();
    const counts = report.metadata.vulnerabilities;
    if (
        counts.total !== entries.length ||
        severities.some(
            (s) => !Number.isSafeInteger(counts[s]) || counts[s] < 0
        ) ||
        severities.reduce((sum, s) => sum + counts[s], 0) !== counts.total ||
        (exitCode === 0) !== (entries.length === 0)
    )
        fail();
    for (const [name, item] of entries) {
        if (
            !record(item) ||
            item.name !== name ||
            !severities.includes(item.severity) ||
            !Array.isArray(item.nodes) ||
            !item.nodes.length ||
            item.nodes.length > 1000 ||
            !Array.isArray(item.via) ||
            !item.via.length ||
            item.via.length > 1000
        )
            fail();
        if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name)) fail();
        for (const path of item.nodes)
            if (
                typeof path !== 'string' ||
                path.length > 1500 ||
                !/^(?:node_modules\/(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+\/?)+$/i.test(
                    path
                ) ||
                path.split('/').some((part) => part === '.' || part === '..')
            )
                fail();
    }
    const roots = (name, visited = new Set()) => {
        if (visited.has(name) || !Object.hasOwn(report.vulnerabilities, name))
            fail();
        const next = new Set(visited).add(name);
        return report.vulnerabilities[name].via.flatMap((via) => {
            if (typeof via === 'string') return roots(via, next);
            if (
                !record(via) ||
                !Number.isSafeInteger(via.source) ||
                via.source <= 0 ||
                !severities.includes(via.severity)
            )
                fail();
            const match =
                typeof via.url === 'string' &&
                /^https:\/\/github\.com\/advisories\/(GHSA-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4})$/.exec(
                    via.url
                );
            return [
                {
                    advisory: match ? match[1] : `npm:${via.source}`,
                    severity: via.severity,
                },
            ];
        });
    };
    const exposures = new Map();
    for (const [name, item] of entries)
        for (const root of roots(name))
            for (const path of item.nodes) {
                const exposure = { ...root, package: name, path };
                exposures.set(
                    JSON.stringify([root.advisory, name, path]),
                    exposure
                );
                if (exposures.size > 50000) fail();
            }
    return {
        vulnerablePackages: entries.length,
        exposures: [...exposures.values()].sort((a, b) =>
            JSON.stringify(a).localeCompare(JSON.stringify(b))
        ),
    };
}

/** Lockfile changes select targets as data; no PR title/body, secrets or execution. */
export function changedTargets(base, head, locks) {
    if (!record(locks) || !record(locks.base) || !record(locks.head)) fail();
    for (const lock of [locks.base, locks.head]) {
        if (![2, 3].includes(lock.lockfileVersion) || !record(lock.packages))
            fail();
    }
    for (const [audit, lock] of [
        [base, locks.base],
        [head, locks.head],
    ]) {
        for (const exposure of audit.exposures) {
            if (
                !Object.hasOwn(lock.packages, exposure.path) ||
                !record(lock.packages[exposure.path]) ||
                typeof lock.packages[exposure.path].version !== 'string' ||
                !lock.packages[exposure.path].version.length
            )
                fail();
        }
    }
    return [
        ...new Set(
            base.exposures
                .filter((exposure) => {
                    const previous = locks.base.packages[exposure.path];
                    if (!Object.hasOwn(locks.head.packages, exposure.path))
                        return true;
                    const current = locks.head.packages[exposure.path];
                    if (
                        !record(current) ||
                        typeof current.version !== 'string' ||
                        !current.version.length
                    )
                        fail();
                    return current.version !== previous.version;
                })
                .map((exposure) => exposure.advisory)
        ),
    ];
}

export function compareAudits(
    baseReport,
    headReport,
    baseExit,
    headExit,
    targets = [],
    locks
) {
    if (
        !Array.isArray(targets) ||
        targets.length > 100 ||
        targets.some(
            (id) =>
                typeof id !== 'string' ||
                !/^(?:GHSA-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}|npm:\d+)$/.test(
                    id
                )
        )
    )
        fail();
    const base = normalizeAudit(baseReport, baseExit);
    const head = normalizeAudit(headReport, headExit);
    const inferredTargets =
        locks === undefined ? [] : changedTargets(base, head, locks);
    targets = [...new Set([...targets, ...inferredTargets])];
    const key = (e) => JSON.stringify([e.advisory, e.package, e.path]);
    const before = new Map(base.exposures.map((e) => [key(e), e.severity]));
    const after = new Set(head.exposures.map(key));
    const introduced = head.exposures.filter((e) => !before.has(key(e)));
    const removed = base.exposures.filter((e) => !after.has(key(e)));
    const remaining = head.exposures.filter((e) => before.has(key(e)));
    const worsened = remaining.filter(
        (e) =>
            severities.indexOf(e.severity) >
            severities.indexOf(before.get(key(e)))
    );
    const unresolvedTargets = targets.filter(
        (id) =>
            !base.exposures.some((e) => e.advisory === id) ||
            head.exposures.some((e) => e.advisory === id)
    );
    return {
        status:
            introduced.length || worsened.length || unresolvedTargets.length
                ? 'blocked'
                : 'pass',
        base,
        head,
        introduced,
        removed,
        remaining,
        worsened,
        warnings: remaining.length ? ['existing_vulnerabilities'] : [],
        targets,
        targetSelection:
            locks === undefined
                ? 'reviewed_ids_only'
                : 'changed_vulnerable_lockfile_nodes_and_reviewed_ids',
        targetedFixes: targets.length
            ? unresolvedTargets.length
                ? 'unverified_or_remaining'
                : 'verified'
            : locks === undefined
              ? 'not_supplied'
              : 'not_identified',
        unresolvedTargets,
    };
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    try {
        const [
            baseFile,
            headFile,
            baseSha,
            headSha,
            baseExit,
            headExit,
            baseLockFile,
            headLockFile,
            targetFile,
        ] = process.argv.slice(2);
        if (
            process.argv.length < 10 ||
            process.argv.length > 11 ||
            !/^[a-f0-9]{40}$/.test(baseSha ?? '') ||
            !/^[a-f0-9]{40}$/.test(headSha ?? '')
        )
            fail();
        const read = (path) => {
            const bytes = readFileSync(path);
            if (bytes.length > 8000000) fail();
            return JSON.parse(bytes);
        };
        const comparison = compareAudits(
            read(baseFile),
            read(headFile),
            Number(baseExit),
            Number(headExit),
            targetFile ? read(targetFile) : [],
            { base: read(baseLockFile), head: read(headLockFile) }
        );
        const summary = { baseSha, headSha, ...comparison };
        writeFileSync(
            'audit-summary.json',
            `${JSON.stringify(summary, null, 2)}\n`,
            { mode: 0o600 }
        );
        console.log(
            `Audit comparison: ${comparison.status}; base packages: ${comparison.base.vulnerablePackages}; head packages: ${comparison.head.vulnerablePackages}; new advisory/path exposures: ${comparison.introduced.length}; remaining known exposures: ${comparison.remaining.length}; worsened exposures: ${comparison.worsened.length}; targeted fixes: ${comparison.targetedFixes}`
        );
        if (comparison.remaining.length)
            console.log(
                '::warning::Existing vulnerabilities remain visible in audit-summary.json; this result is not a clean security audit.'
            );
        if (comparison.status !== 'pass') process.exitCode = 1;
    } catch {
        console.error(
            'Audit evidence is incomplete or invalid; no pass can be established'
        );
        process.exitCode = 1;
    }
}
