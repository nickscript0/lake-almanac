import { readFileSync } from 'node:fs';

// The only repository-specific values. They live in .github/dependabot-automerge.json.
// Every other automation file must stay byte-identical to repo-upkeep's template.
// A repository with a Vercel project names it, and merges wait for its Preview.
// A repository without one sets "preview": "none", and merges rely on CI and the audit alone.
const vercelFields = ['repository', 'vercelProject', 'vercelScope'];
const noPreviewFields = ['preview', 'repository'];
const repositoryName = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const slug = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/;

/** Validates settings and fails closed on anything unexpected. */
export function parseSettings(value) {
    const keys =
        value && typeof value === 'object' && !Array.isArray(value)
            ? Object.keys(value).sort()
            : [];
    const same = (fields) =>
        keys.length === fields.length &&
        fields.every((field, i) => keys[i] === field) &&
        fields.every((field) => typeof value[field] === 'string');
    const vercel =
        same(vercelFields) &&
        slug.test(value.vercelProject) &&
        slug.test(value.vercelScope);
    const noPreview = same(noPreviewFields) && value.preview === 'none';
    if (
        !(vercel || noPreview) ||
        !repositoryName.test(value.repository) ||
        value.repository.split('/')[1].startsWith('.')
    )
        throw Error('Invalid .github/dependabot-automerge.json');
    return Object.freeze({ ...value });
}

export const settings = parseSettings(
    JSON.parse(
        readFileSync(
            new URL('../dependabot-automerge.json', import.meta.url),
            'utf8'
        )
    )
);
