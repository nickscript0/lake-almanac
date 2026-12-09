import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
    repository,
    isSha,
    eligiblePull,
    eligibleCommit,
    patchOnly,
    approvedDependabotConfig,
    auditPassed,
} from './dependabot-automerge-policy.mjs';
import { settings } from './dependabot-automerge-settings.mjs';

const apiPath = 'repos/' + repository;
const remote = 'https://github.com/' + repository + '.git';
const limit = 2_000_000;
// This repository's Vercel project and team scope, as they appear in its Preview
// deployment URLs (https://<project>-<hash>-<scope>.vercel.app). Set in
// .github/dependabot-automerge.json and validated on load. A repository without
// Vercel sets "preview": "none" instead: nothing then checks that the app runs.
export const { vercelProject, vercelScope } = settings;
export const previewRequired = settings.preview !== 'none';
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const previewUrlPattern = (project, scope) =>
    new RegExp(
        '^https://' +
            escapeRegExp(project) +
            '-[a-z0-9-]+-' +
            escapeRegExp(scope) +
            '\\.vercel\\.app/?$'
    );
export const vercelPreviewUrl = previewRequired
    ? previewUrlPattern(vercelProject, vercelScope)
    : null;

export const jobsRequired = [
    'Validate (base)',
    'Validate (head)',
    'Audit advisory and dependency paths',
];

function command(executable, args, options = {}) {
    return execFileSync(executable, args, {
        timeout: 45_000,
        maxBuffer: limit,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...options,
    });
}

const json = (path) =>
    JSON.parse(command('gh', ['api', path], { encoding: 'utf8' }));

function signedGit(args, extraEnv = {}) {
    const header =
        'AUTHORIZATION: basic ' +
        Buffer.from('x-access-token:' + process.env.GH_TOKEN).toString(
            'base64'
        );
    return command('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
        encoding: 'utf8',
        env: {
            ...process.env,
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
            GIT_CONFIG_VALUE_0: header,
            GIT_TERMINAL_PROMPT: '0',
            GIT_NO_REPLACE_OBJECTS: '1',
            ...extraEnv,
        },
    });
}

const gitRef = (path) => signedGit(['rev-parse', path]).trim();
const mainSha = () => json(apiPath + '/git/ref/heads/main').object.sha;
const pull = (number) => json(apiPath + '/pulls/' + number);

function snapshot(number, base, head) {
    signedGit([
        'fetch',
        '--no-tags',
        '--no-recurse-submodules',
        remote,
        '+refs/heads/main:refs/automerge/base',
        '+refs/pull/' + number + '/head:refs/automerge/head',
    ]);
    if (
        gitRef('refs/automerge/base') !== base ||
        gitRef('refs/automerge/head') !== head
    )
        return null;
    const changes = signedGit([
        'diff',
        '--name-status',
        '--no-renames',
        base,
        head,
        '--',
    ])
        .trim()
        .split('\n')
        .map((line) => /^M\t(package(?:-lock)?\.json)$/.exec(line)?.[1]);
    if (!changes.length || changes.some((path) => path === undefined))
        return null;
    const regularFiles = [base, head].every((revision) =>
        signedGit(['ls-tree', revision, '--', ...changes])
            .trimEnd()
            .split('\n')
            .every((line) =>
                /^100644 blob [a-f0-9]{40}\tpackage(?:-lock)?\.json$/.test(line)
            )
    );
    if (!regularFiles) return null;
    function files(revision) {
        return {
            manifest: JSON.parse(
                signedGit(['show', revision + ':package.json'])
            ),
            lock: JSON.parse(
                signedGit(['show', revision + ':package-lock.json'])
            ),
        };
    }
    return patchOnly({ changes, before: files(base), after: files(head) });
}

export function greenJobs(jobs) {
    return jobsRequired.every((name) => {
        const found = jobs.filter((job) => job.name === name);
        return (
            found.length === 1 &&
            found[0].status === 'completed' &&
            found[0].conclusion === 'success' &&
            Number.isFinite(Date.parse(found[0].started_at))
        );
    });
}

function verifiedAudit(base, head, patch) {
    const {
        workflow_runs: [run],
    } = json(
        apiPath +
            '/actions/workflows/ci.yml/runs?event=pull_request&per_page=5&head_sha=' +
            head
    );
    if (
        run?.event !== 'pull_request' ||
        run.status !== 'completed' ||
        run.conclusion !== 'success' ||
        run.head_sha !== head ||
        run.head_repository?.full_name !== repository ||
        run.path !== '.github/workflows/ci.yml' ||
        !Number.isSafeInteger(run.id)
    )
        return false;
    const { jobs, total_count } = json(
        apiPath + '/actions/runs/' + run.id + '/jobs?per_page=50&filter=latest'
    );
    if (total_count !== jobs.length || !greenJobs(jobs)) return false;
    const started = Date.parse(
        jobs.find((job) => job.name === jobsRequired[2]).started_at
    );
    const { artifacts, total_count: count } = json(
        apiPath + '/actions/runs/' + run.id + '/artifacts?per_page=50'
    );
    if (count !== artifacts.length) return false;
    const matches = artifacts.filter(
        (artifact) =>
            artifact.name === 'audit-' + head &&
            artifact.expired === false &&
            artifact.workflow_run?.id === run.id &&
            artifact.workflow_run.head_sha === head &&
            Number.isSafeInteger(artifact.id) &&
            artifact.size_in_bytes <= 64_000 &&
            Date.parse(artifact.created_at) >= started
    );
    if (matches.length !== 1) return false;

    const temp = mkdtempSync(join(tmpdir(), 'dependabot-audit-'));
    try {
        const zip = join(temp, 'audit.zip');
        writeFileSync(
            zip,
            command('gh', [
                'api',
                apiPath + '/actions/artifacts/' + matches[0].id + '/zip',
            ])
        );
        const audit = JSON.parse(
            command('unzip', ['-p', zip, 'audit-summary.json'], {
                encoding: 'utf8',
            })
        );
        return auditPassed(audit, base, head, patch);
    } finally {
        rmSync(temp, { recursive: true, force: true });
    }
}

export function successfulPreview(
    deployments,
    statusesFor,
    head,
    previewUrl = vercelPreviewUrl
) {
    if (!Array.isArray(deployments) || deployments.length >= 30) return false;
    const newest = deployments
        .filter(
            (deploy) =>
                Number.isSafeInteger(deploy.id) &&
                deploy.sha === head &&
                deploy.environment === 'Preview' &&
                deploy.production_environment === false &&
                deploy.creator?.login === 'vercel[bot]' &&
                deploy.creator.type === 'Bot'
        )
        .sort((a, b) => b.id - a.id)[0];
    if (!newest) return false;
    const statuses = statusesFor(newest.id);
    if (!Array.isArray(statuses) || statuses.length >= 30) return false;
    const status = statuses
        .filter(
            (item) =>
                Number.isSafeInteger(item.id) &&
                item.creator?.login === 'vercel[bot]' &&
                item.creator.type === 'Bot'
        )
        .sort((a, b) => b.id - a.id)[0];
    return (
        status?.state === 'success' &&
        previewUrl?.test(status.environment_url ?? '') === true
    );
}

/** The Preview must pass when the repository has one. Without one, it isn't looked up at all. */
export const previewGate = (required, passed) => !required || passed();

function assessment(number) {
    const base = mainSha();
    const pr = pull(number);
    if (!eligiblePull(pr, base))
        return { skip: 'PR is outside the auto-merge policy or its base moved' };
    const head = pr.head.sha;
    if (!eligibleCommit(json(apiPath + '/commits/' + head), base, head))
        return {
            skip: 'PR needs one verified Dependabot commit directly on current main',
        };
    const patch = snapshot(number, base, head);
    if (!patch)
        return { skip: 'diff is outside the single-package npm patch policy' };
    if (gitRef(base + ':.github/dependabot.yml') !== approvedDependabotConfig)
        return {
            skip: 'reviewed security-only Dependabot configuration changed',
        };
    if (!verifiedAudit(base, head, patch))
        return {
            skip: 'exact-revision CI or targeted audit evidence missing or failing',
        };
    const preview = previewGate(previewRequired, () =>
        successfulPreview(
            json(
                apiPath +
                    '/deployments?per_page=30&sha=' +
                    head +
                    '&environment=Preview'
            ),
            (id) =>
                json(apiPath + '/deployments/' + id + '/statuses?per_page=30'),
            head
        )
    );
    if (!preview)
        return { skip: 'Vercel Preview is missing, pending or failing' };
    return { base, head, patch };
}

function choose() {
    const pulls = json(apiPath + '/pulls?state=open&base=main&per_page=50');
    if (pulls.length >= 50) throw Error('Open PR list exceeds the assessment limit');
    for (const pr of pulls) {
        if (
            pr.user?.login !== 'dependabot[bot]' ||
            !pr.head?.ref?.startsWith('dependabot/npm_and_yarn/')
        )
            continue;
        if (!Number.isSafeInteger(pr.number) || pr.number < 1) continue;
        const result = assessment(pr.number);
        if (result.skip) {
            console.log('PR #' + pr.number + ': ' + result.skip);
            continue;
        }
        console.log(
            'PR #' +
                pr.number +
                ' eligible: ' +
                result.patch.name +
                ' ' +
                result.patch.copies
                    .map((copy) => copy.from + ' → ' + copy.to)
                    .join(', ')
        );
        return { number: pr.number, base: result.base, head: result.head };
    }
    return null;
}

export function exactMainPush(merge, base) {
    if (!isSha(merge) || !isSha(base)) throw Error('Invalid merge or base SHA');
    return [
        'push',
        '--porcelain',
        '--force-with-lease=refs/heads/main:' + base,
        remote,
        merge + ':refs/heads/main',
    ];
}

function apply() {
    const number = Number(process.env.PILOT_PR);
    const base = process.env.PILOT_BASE,
        head = process.env.PILOT_HEAD;
    if (
        !Number.isSafeInteger(number) ||
        number < 1 ||
        !isSha(base) ||
        !isSha(head)
    )
        throw Error('Invalid assessment outputs');
    const refreshed = assessment(number);
    if (refreshed.skip || refreshed.base !== base || refreshed.head !== head) {
        console.log(
            'PR #' +
                number +
                ': evidence changed before the merge. Leaving it open.'
        );
        return;
    }
    // The verified head is directly on base, so its entire tree is the tested result.
    // Commit only those immutable bytes and require an exact compare-and-set on main.
    const tree = gitRef(head + '^{tree}');
    const author = {
        GIT_AUTHOR_NAME: 'github-actions[bot]',
        GIT_COMMITTER_NAME: 'github-actions[bot]',
        GIT_AUTHOR_EMAIL:
            '41898282+github-actions[bot]@users.noreply.github.com',
        GIT_COMMITTER_EMAIL:
            '41898282+github-actions[bot]@users.noreply.github.com',
    };
    const merge = signedGit(
        [
            'commit-tree',
            tree,
            '-p',
            base,
            '-p',
            head,
            '-m',
            'Merge Dependabot npm security fix (#' + number + ')',
        ],
        author
    ).trim();
    if (
        !isSha(merge) ||
        gitRef(merge + '^1') !== base ||
        gitRef(merge + '^2') !== head ||
        gitRef(merge + '^{tree}') !== tree
    )
        throw Error('Merge commit does not match the approved inputs');
    const latest = pull(number);
    if (!eligiblePull(latest, base) || latest.head.sha !== head) {
        console.log(
            'PR #' + number + ': its current revision changed. Leaving it open.'
        );
        return;
    }
    signedGit(exactMainPush(merge, base));
    console.log('Merged PR #' + number + ' into main at ' + merge);
}

function main() {
    if (
        process.env.GITHUB_REPOSITORY !== repository ||
        process.env.GITHUB_REF !== 'refs/heads/main' ||
        !process.env.GH_TOKEN
    )
        throw Error('Expected the trusted workflow on main');
    if (process.argv[2] === 'assess') {
        const selection = choose();
        if (selection)
            appendFileSync(
                process.env.GITHUB_OUTPUT,
                'pr=' +
                    selection.number +
                    '\nbase=' +
                    selection.base +
                    '\nhead=' +
                    selection.head +
                    '\n'
            );
        else console.log('No eligible Dependabot npm security patch');
    } else if (
        process.argv[2] === 'merge' &&
        process.env.PILOT_AUTOMERGE === 'true'
    )
        apply();
    else throw Error('Unexpected or disabled merge operation');
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    try {
        main();
    } catch {
        // Provider errors may contain private data. Fail closed without logging raw output.
        console.error(
            'Dependabot automation stopped. Check permissions and evidence before rerunning.'
        );
        process.exitCode = 1;
    }
}
