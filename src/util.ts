/**
 * Comparisons between instants. Temporal objects throw on `<`, `>` and `-`, so compare them with
 * Temporal.Instant.compare (or these helpers) instead.
 */
export function isAfter(a: Temporal.Instant, b: Temporal.Instant): boolean {
    return Temporal.Instant.compare(a, b) > 0;
}

export function isBefore(a: Temporal.Instant, b: Temporal.Instant): boolean {
    return Temporal.Instant.compare(a, b) < 0;
}

export function isSame(a: Temporal.Instant, b: Temporal.Instant): boolean {
    return Temporal.Instant.compare(a, b) === 0;
}
