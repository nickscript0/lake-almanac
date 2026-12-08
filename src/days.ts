/**
 * Calendar-day helpers. Days are plain 'YYYY-MM-DD' strings in sensor (Vancouver) time.
 *
 * Day arithmetic is done on the calendar date in UTC so that it never depends on the
 * machine's local zone or on DST transitions.
 */
import dayjs, { Dayjs } from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
dayjs.extend(utc);
dayjs.extend(timezone);

/** The timezone the sensors (and therefore almanac days) live in. */
export const TIMEZONE = 'America/Vancouver';

/** How many complete days the default (no-argument) archiver run looks back over. */
export const DEFAULT_CATCH_UP_DAYS = 7;

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function isValidDayString(day: string): boolean {
    return DAY_PATTERN.test(day) && dayjs.utc(day).format('YYYY-MM-DD') === day;
}

export function addDays(day: string, n: number): string {
    return dayjs.utc(day).add(n, 'day').format('YYYY-MM-DD');
}

/** Days from `start` (inclusive) to `end` (exclusive). */
export function listDays(start: string, end: string): string[] {
    const days: string[] = [];
    for (let day = start; day < end; day = addDays(day, 1)) {
        days.push(day);
    }
    return days;
}

export interface DayRange {
    /** First day, inclusive. */
    start: string;
    /** Last day, exclusive. */
    end: string;
}

/**
 * The last `days` complete Vancouver days before `now`.
 *
 * `end` is today's Vancouver date (exclusive), so today's still-running day is never included.
 */
export function defaultArchiveRange(now: Date | Dayjs, days: number = DEFAULT_CATCH_UP_DAYS): DayRange {
    if (!Number.isInteger(days) || days < 1) {
        throw new Error(`Catch-up days must be a positive integer, got ${days}`);
    }
    const end = dayjs(now).tz(TIMEZONE).format('YYYY-MM-DD');
    return { start: addDays(end, -days), end };
}
