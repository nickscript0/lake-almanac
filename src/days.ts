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

/**
 * The zone ThingSpeak is asked to use for `start`/`end` and `created_at`. It used to equal TIMEZONE,
 * but British Columbia moved to permanent UTC-7 on 2026-11-01 while Los Angeles still falls back
 * to UTC-8 each winter. It stays Los Angeles because ThingSpeak's tz data is known to handle it;
 * we convert Vancouver day boundaries into its wall-clock time ourselves.
 */
export const THINGSPEAK_REQUEST_TIMEZONE = 'America/Los_Angeles';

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

/** The instant a Vancouver day starts (its midnight). */
export function startOfDayInstant(day: string): Dayjs {
    if (!isValidDayString(day)) {
        throw new Error(`Invalid day ${day}`);
    }
    return dayjs.tz(`${day} 00:00:00`, TIMEZONE);
}

/**
 * The `start`/`end` values for a ThingSpeak request covering exactly one Vancouver day, written as
 * wall-clock times in THINGSPEAK_REQUEST_TIMEZONE. In winter (Vancouver UTC-7, Los Angeles UTC-8)
 * that is 23:00 the evening before to 23:00 on the day.
 */
export interface WallClockRange {
    /** 'YYYY-MM-DD HH:mm:ss' */
    start: string;
    /** 'YYYY-MM-DD HH:mm:ss' */
    end: string;
}

export function thingSpeakDayRange(day: string): WallClockRange {
    const format = (d: Dayjs) => d.tz(THINGSPEAK_REQUEST_TIMEZONE).format('YYYY-MM-DD HH:mm:ss');
    return { start: format(startOfDayInstant(day)), end: format(startOfDayInstant(addDays(day, 1))) };
}
