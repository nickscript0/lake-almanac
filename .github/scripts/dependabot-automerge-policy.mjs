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
/**
 * The package installed at a lockfile path, top-level (`node_modules/<name>`) or nested inside other packages
 * (`node_modules/<parent>/node_modules/<name>`), or null when any segment isn't a plain npm package name.
 */
export function installedAt(path) {
    if (typeof path !== 'string' || !path.startsWith('node_modules/'))
        return null;
    const names = path.slice('node_modules/'.length).split('/node_modules/');
    if (!names.every((name) => depName.test(name))) return null;
    return {
        name: names.at(-1),
        parent: names.length > 1 ? path.slice(0, path.lastIndexOf('/node_modules/')) : null,
    };
}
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

/** A patch or minor advance within the same major version, from 1.0.0 up. */
function sameMajorAdvance(before, after) {
    const a = version.exec(before),
        b = version.exec(after);
    if (!a || !b || a[1] === '0' || a[1] !== b[1]) return false;
    const [minorA, patchA, minorB, patchB] = [a[2], a[3], b[2], b[3]].map(Number);
    return minorB > minorA || (minorB === minorA && patchB > patchA);
}

// Fields an updated entry may change besides its version, tarball and integrity: `engines` is metadata npm only warns on.
const bumpFields = new Set(['version', 'resolved', 'integrity', 'engines']);
function allowedEntryChange(before, after, name) {
    if (
        !record(before) ||
        !record(after) ||
        !sameMajorAdvance(before.version, after.version)
    )
        return false;
    if (
        !tokenIsRegistryTarball(before.resolved, name, before.version) ||
        !tokenIsRegistryTarball(after.resolved, name, after.version) ||
        !sha512(before.integrity) ||
        !sha512(after.integrity) ||
        before.integrity === after.integrity ||
        (after.engines !== undefined && !record(after.engines))
    )
        return false;
    const other = (entry) =>
        Object.fromEntries(Object.entries(entry).filter(([key]) => !bumpFields.has(key)));
    return isDeepStrictEqual(other(before), other(after));
}

// npm rewrites these flags on unrelated entries when it reconciles a lockfile. They pick no code.
const flagFields = ['dev', 'devOptional', 'optional', 'peer'];
function flagsOnly(before, after) {
    if (!record(before) || !record(after)) return false;
    const strip = (entry) =>
        Object.fromEntries(Object.entries(entry).filter(([key]) => !flagFields.includes(key)));
    return (
        flagFields.every((key) => [undefined, true].includes(after[key])) &&
        isDeepStrictEqual(strip(before), strip(after))
    );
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

/**
 * Permit one package to advance within its major version, at one or more installed paths, without changing its
 * dependency tree. Other entries may only lose or gain npm's dev/optional/peer flags, or be removed: nothing is added.
 * A copy nested inside another package qualifies only in a v3 lockfile, with package.json unchanged and its parent
 * installed in both. Returns the package and each updated copy, or null.
 */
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
    const removed = [],
        flagged = [],
        updated = [];
    for (const path of changed) {
        if (!Object.hasOwn(b.packages, path)) removed.push(path);
        else if (!Object.hasOwn(a.packages, path)) return null;
        else if (flagsOnly(a.packages[path], b.packages[path])) flagged.push(path);
        else updated.push(path);
    }
    if (!updated.length) return null;
    // v2's legacy mirror isn't cross-checked for anything but one top-level update.
    if (legacy && (updated.length !== 1 || removed.length || flagged.length))
        return null;
    const installed = updated.map(installedAt);
    if (installed.some((i) => !i)) return null;
    const name = installed[0].name;
    if (installed.some((i) => i.name !== name)) return null;
    for (const [i, path] of updated.entries()) {
        const { parent } = installed[i];
        if (!allowedEntryChange(a.packages[path], b.packages[path], name))
            return null;
        if (
            parent !== null &&
            (legacy ||
                changes.includes('package.json') ||
                !record(a.packages[parent]) ||
                !record(b.packages[parent]) ||
                updated.includes(parent))
        )
            return null;
    }
    if (legacy) {
        const previous = a.packages[updated[0]],
            next = b.packages[updated[0]];
        if (
            !allowedEntryChange(a.dependencies[name], b.dependencies[name], name) ||
            !['version', 'resolved', 'integrity'].every(
                (key) =>
                    a.dependencies[name][key] === previous[key] &&
                    b.dependencies[name][key] === next[key]
            )
        )
            return null;
    }
    const copies = updated
        .map((path) => ({ path, from: a.packages[path].version, to: b.packages[path].version }))
        .sort((x, y) => (x.path < y.path ? -1 : 1));

    const expectedLock = structuredClone(a);
    for (const path of [...updated, ...flagged]) expectedLock.packages[path] = b.packages[path];
    for (const path of removed) delete expectedLock.packages[path];
    if (legacy) expectedLock.dependencies[name] = b.dependencies[name];

    if (changes.includes('package.json')) {
        // Only a top-level copy is declared in package.json.
        const top = copies.find((c) => c.path === 'node_modules/' + name);
        if (!top) return null;
        const expected = expectedManifest(before.manifest, name, top.from, top.to);
        if (
            isDeepStrictEqual(expected, before.manifest) ||
            !isDeepStrictEqual(expected, after.manifest)
        )
            return null;
        expectedLock.packages[''] = expectedManifest(a.packages[''], name, top.from, top.to);
    } else if (!isDeepStrictEqual(before.manifest, after.manifest)) return null;
    if (!isDeepStrictEqual(expectedLock, b)) return null;
    return { name, copies };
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
    // Every advisory at an updated copy must be targeted and gone; at least one copy must have had one.
    const paths = new Set(patch.copies.map((copy) => copy.path));
    const affected = audit.base.exposures.filter(
        (item) => item.package === patch.name && paths.has(item.path)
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
