/**
 * Formatting for `npm run check-db-gaps`, kept apart from the database code so it can be tested.
 */
import { addDays, listDays } from './days';

export interface SensorGapResult {
    sensor: string;
    /** First and last day checked, both inclusive. */
    start: string;
    end: string;
    /** Latest Vancouver day with a row, or null when the channel has no rows at all. */
    latestDate: string | null;
    /** Days with no rows that the almanac has applied: a database write failed. */
    databaseOnly: string[];
    /** Days with no rows that the almanac is missing too (missedDays): the archiver retries these. */
    alsoMissedInAlmanac: string[];
    /** Days with no rows that the almanac records as sensor outages: not gaps. */
    outageDates: string[];
}

/** Sorted days grouped into inclusive [first, last] runs of consecutive days. */
export function groupDayRanges(days: string[]): [string, string][] {
    const ranges: [string, string][] = [];
    for (const day of [...new Set(days)].sort()) {
        const last = ranges[ranges.length - 1];
        if (last && addDays(last[1], 1) === day) {
            last[1] = day;
        } else {
            ranges.push([day, day]);
        }
    }
    return ranges;
}

function formatRange([first, last]: [string, string]): string {
    if (first === last) return first;
    const count = listDays(first, addDays(last, 1)).length;
    return `${first} … ${last} (${count} days)`;
}

/** Day runs as indented lines, at most `limit` of them (all when undefined). */
export function formatDayRanges(days: string[], limit?: number): string[] {
    const ranges = groupDayRanges(days);
    const shown = limit === undefined ? ranges : ranges.slice(0, limit);
    const lines = shown.map((range) => `  ${formatRange(range)}`);
    if (shown.length < ranges.length) {
        lines.push(`  … and ${ranges.length - shown.length} more (use --list-missing to see all)`);
    }
    return lines;
}

/** The backfill command for `days`: a start/end pair for one run of days, else a date list. */
export function backfillCommand(sensor: string, days: string[]): string {
    const ranges = groupDayRanges(days);
    const dates =
        ranges.length === 1 && ranges[0][0] !== ranges[0][1]
            ? `-s ${ranges[0][0]} -e ${ranges[0][1]}`
            : `-d ${[...new Set(days)].sort().join(',')}`;
    return `npm run backfill-database -- --sensor ${sensor} ${dates}`;
}

function plural(n: number, word: string): string {
    return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** True when `--fail-on-gaps` should fail: no rows at all, or days the almanac has are missing. */
export function isFailure(result: SensorGapResult): boolean {
    return result.latestDate === null || result.databaseOnly.length > 0;
}

/** The whole report: one summary line per sensor, then details for sensors with gaps. */
export function formatGapReport(results: SensorGapResult[], options: { listAll?: boolean } = {}): string[] {
    const limit = options.listAll ? undefined : 10;
    const ends = [...new Set(results.map((result) => result.end))];
    const lines = [`Database gap check (America/Vancouver days, through ${ends.join(', ')})`, ''];

    const width = Math.max(...results.map((result) => result.sensor.length));
    for (const result of results) {
        const name = result.sensor.padEnd(width);
        if (result.latestDate === null) {
            lines.push(`${name}  ✗ no rows in the database`);
            continue;
        }
        const missing = result.databaseOnly.length + result.alsoMissedInAlmanac.length;
        const status = missing === 0 ? '✓ complete' : `✗ ${plural(missing, 'day')} missing`;
        const parts = [status.padEnd(20), `since ${result.start}`, `latest ${result.latestDate}`];
        if (result.outageDates.length > 0) {
            parts.push(`${plural(result.outageDates.length, 'outage day')} excluded`);
        }
        lines.push(`${name}  ${parts.join('   ')}`);
    }

    for (const result of results) {
        if (result.databaseOnly.length > 0) {
            lines.push(
                '',
                `${result.sensor}: in the almanac but not the database (${result.databaseOnly.length}). ` +
                    `Backfill them from the archive:`,
                ...formatDayRanges(result.databaseOnly, limit),
                `  ${backfillCommand(result.sensor, result.databaseOnly)}`
            );
        }
        if (result.alsoMissedInAlmanac.length > 0) {
            lines.push(
                '',
                `${result.sensor}: missing from the almanac too (${result.alsoMissedInAlmanac.length}). ` +
                    `The daily run retries these; run npm run classify-missed-days for older ones:`,
                ...formatDayRanges(result.alsoMissedInAlmanac, limit)
            );
        }
    }
    return lines;
}
