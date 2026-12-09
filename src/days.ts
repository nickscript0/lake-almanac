/**
 * Calendar-day helpers. Days are plain 'YYYY-MM-DD' strings in sensor (Vancouver) time.
 *
 * Day arithmetic uses Temporal.PlainDate, a calendar date with no time zone, so it never depends
 * on the machine's local zone or on DST transitions.
 */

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
    if (!DAY_PATTERN.test(day)) return false;
    try {
        Temporal.PlainDate.from(day, { overflow: 'reject' });
        return true;
    } catch {
        return false;
    }
}

export function addDays(day: string, n: number): string {
    return Temporal.PlainDate.from(day).add({ days: n }).toString();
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
export function defaultArchiveRange(now: Date | Temporal.Instant, days: number = DEFAULT_CATCH_UP_DAYS): DayRange {
    if (!Number.isInteger(days) || days < 1) {
        throw new Error(`Catch-up days must be a positive integer, got ${days}`);
    }
    const instant = now instanceof Date ? Temporal.Instant.fromEpochMilliseconds(now.getTime()) : now;
    const end = instant.toZonedDateTimeISO(TIMEZONE).toPlainDate().toString();
    return { start: addDays(end, -days), end };
}

/** The instant a Vancouver day starts (its midnight). */
export function startOfDayInstant(day: string): Temporal.Instant {
    if (!isValidDayString(day)) {
        throw new Error(`Invalid day ${day}`);
    }
    return Temporal.PlainDate.from(day).toZonedDateTime(TIMEZONE).toInstant();
}

/** The Vancouver day an instant falls on. */
export function dayOfInstant(instant: Temporal.Instant): string {
    return instant.toZonedDateTimeISO(TIMEZONE).toPlainDate().toString();
}

/**
 * Vancouver days covered by UTC hour buckets (epoch hours, i.e. floor(epochSeconds / 3600)).
 * Vancouver's offset is a whole number of hours, so an hour never spans two of its days.
 */
export function daysFromEpochHours(epochHours: number[]): Set<string> {
    return new Set(epochHours.map((hour) => dayOfInstant(Temporal.Instant.fromEpochMilliseconds(hour * 3_600_000))));
}

/** Today's date in Vancouver. */
export function todayInVancouver(now: Temporal.Instant = Temporal.Now.instant()): string {
    return dayOfInstant(now);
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
    const format = (instant: Temporal.Instant) =>
        instant
            .toZonedDateTimeISO(THINGSPEAK_REQUEST_TIMEZONE)
            .toPlainDateTime()
            .toString({ smallestUnit: 'second' })
            .replace('T', ' ');
    return { start: format(startOfDayInstant(day)), end: format(startOfDayInstant(addDays(day, 1))) };
}
