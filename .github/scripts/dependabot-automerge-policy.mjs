import { isDeepStrictEqual } from 'node:util';
import { settings } from './dependabot-automerge-settings.mjs';

const depName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const sha = /^[a-f0-9]{40}$/;
const version = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
const allowedFiles = new Set(['package.json', 'package-lock.json']);
const depFields = ['dependencies', 'devDependencies', 'optionalDependencies'];

export const { repository } = settings;
// A change to the approved Dependabot config requires a fresh review.
export const approvedDependabotConfig =
    '2ffbda107508f0652e547e74ecea0ab8d681f721';
export const isSha = (value) => typeof value === 'string' && sha.test(value);
const record = (value) =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
const tokenIsRegistryTarball = (url, name, release) =>
    url ===
    'https://registry.npmjs.org/' +
        name +
        '/-/' +
        name.split('/').at(-1) +
        '-' +
        release +
        '.tgz';
const sha512 = (value) =>
    typeof value === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(value);

function patchAdvance(before, after) {
    const a = version.exec(before),
        b = version.exec(after);
    return (
        a &&
        b &&
        a[1] !== '0' &&
        a[1] === b[1] &&
        a[2] === b[2] &&
        Number(b[3]) > Number(a[3])
    );
}

function allowedEntryChange(before, after, name) {
    if (
        !record(before) ||
        !record(after) ||
        !patchAdvance(before.version, after.version)
    )
        return false;
    if (
        !tokenIsRegistryTarball(before.resolved, name, before.version) ||
        !tokenIsRegistryTarball(after.resolved, name, after.version) ||
        !sha512(before.integrity) ||
        !sha512(after.integrity) ||
        before.integrity === after.integrity
    )
        return false;
    const fields = ({
        version: _version,
        resolved: _resolved,
        integrity: _integrity,
        ...other
    }) => other;
    return isDeepStrictEqual(fields(before), fields(after));
}

function expectedManifest(before, name, from, to) {
    const expected = structuredClone(before);
    for (const field of depFields) {
        const range = before[field]?.[name];
        if (typeof range !== 'string') continue;
        const prefix = /^[~^]/.test(range) ? range[0] : '';
        if (range === prefix + from) expected[field][name] = prefix + to;
    }
    return expected;
}

/** Permit exactly one top-level installed package to change, without changing its dependency tree. */
export function patchOnly({ changes, before, after }) {
    if (
        !Array.isArray(changes) ||
        !changes.includes('package-lock.json') ||
        changes.length > 2 ||
        changes.some((path) => !allowedFiles.has(path))
    )
        return null;
    const a = before.lock,
        b = after.lock;
    // Lockfile v2 carries a legacy `dependencies` mirror of `packages`; v3 has none.
    // Both revisions must use the same version, and v3 must not grow a mirror.
    if (
        !record(a) ||
        !record(b) ||
        ![2, 3].includes(a.lockfileVersion) ||
        b.lockfileVersion !== a.lockfileVersion ||
        !record(a.packages) ||
        !record(b.packages)
    )
        return null;
    const legacy = a.lockfileVersion === 2;
    if (
        legacy
            ? !record(a.dependencies) || !record(b.dependencies)
            : Object.hasOwn(a, 'dependencies') ||
              Object.hasOwn(b, 'dependencies')
    )
        return null;
    const changed = [
        ...new Set([...Object.keys(a.packages), ...Object.keys(b.packages)]),
    ].filter(
        (path) =>
            path !== '' &&
            !isDeepStrictEqual(a.packages[path], b.packages[path])
    );
    if (changed.length !== 1 || !changed[0].startsWith('node_modules/'))
        return null;
    const path = changed[0],
        name = path.slice('node_modules/'.length);
    const previous = a.packages[path],
        next = b.packages[path];
    if (
        !depName.test(name) ||
        !allowedEntryChange(previous, next, name) ||
        (legacy &&
            (!allowedEntryChange(
                a.dependencies[name],
                b.dependencies[name],
                name
            ) ||
                !['version', 'resolved', 'integrity'].every(
                    (key) =>
                        a.dependencies[name][key] === previous[key] &&
                        b.dependencies[name][key] === next[key]
                )))
    )
        return null;
    const { version: from } = previous;
    const { version: to } = next;
    const expectedLock = structuredClone(a);
    expectedLock.packages[path] = next;
    if (legacy) expectedLock.dependencies[name] = b.dependencies[name];

    const manifestChanged = changes.includes('package.json');
    if (manifestChanged) {
        const expected = expectedManifest(before.manifest, name, from, to);
        if (
            isDeepStrictEqual(expected, before.manifest) ||
            !isDeepStrictEqual(expected, after.manifest)
        )
            return null;
        expectedLock.packages[''] = expectedManifest(
            a.packages[''],
            name,
            from,
            to
        );
    } else if (!isDeepStrictEqual(before.manifest, after.manifest)) return null;
    if (!isDeepStrictEqual(expectedLock, b)) return null;
    return { name, path, from, to };
}

export function eligiblePull(pr, base) {
    return (
        pr?.state === 'open' &&
        !pr.draft &&
        !pr.merged &&
        Number.isSafeInteger(pr.number) &&
        pr.number > 0 &&
        pr.user?.login === 'dependabot[bot]' &&
        pr.user?.type === 'Bot' &&
        pr.base?.ref === 'main' &&
        pr.base?.repo?.full_name === repository &&
        pr.head?.repo?.full_name === repository &&
        pr.head?.ref?.startsWith('dependabot/npm_and_yarn/') &&
        pr.base.sha === base &&
        isSha(base) &&
        isSha(pr.head.sha)
    );
}

export function eligibleCommit(commit, base, head) {
    return (
        commit?.sha === head &&
        commit.author?.login === 'dependabot[bot]' &&
        commit.commit?.verification?.verified === true &&
        commit.parents?.length === 1 &&
        commit.parents[0].sha === base
    );
}

export function auditPassed(audit, base, head, patch) {
    if (
        audit?.baseSha !== base ||
        audit.headSha !== head ||
        audit.status !== 'pass' ||
        audit.targetedFixes !== 'verified' ||
        !['introduced', 'worsened', 'unresolvedTargets'].every(
            (key) => Array.isArray(audit[key]) && audit[key].length === 0
        ) ||
        !Array.isArray(audit.targets) ||
        !Array.isArray(audit.base?.exposures) ||
        !Array.isArray(audit.head?.exposures)
    )
        return false;
    const affected = audit.base.exposures.filter(
        (item) => item.package === patch.name && item.path === patch.path
    );
    // A passing audit with no fix on this package is not a security patch.
    return (
        affected.length > 0 &&
        affected.every(
            ({ advisory }) =>
                audit.targets.includes(advisory) &&
                !audit.head.exposures.some((item) => item.advisory === advisory)
        )
    );
}
