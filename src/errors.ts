/**
 * Why a day could not be applied to an almanac. All of these leave the day in `missedDays`, where
 * the daily run retries it. Only the entry_id check in `outages.ts` moves a day to `outageDays`.
 */
import type { DayResponse } from './thingspeak-sensor-api';

/** ThingSpeak (or an archived response) returned no feed entries for the day. */
export class NoDataError extends Error {
    readonly day: string;
    /** The empty response, when there was one, so it can still be archived. */
    readonly response?: DayResponse;

    constructor(day: string, message: string, response?: DayResponse) {
        super(message);
        this.name = 'NoDataError';
        this.day = day;
        this.response = response;
    }
}

/** The ThingSpeak request failed: a network error or a non-2xx HTTP status. */
export class FetchError extends Error {
    readonly day: string;
    readonly status?: number;

    constructor(day: string, message: string, status?: number) {
        super(message);
        this.name = 'FetchError';
        this.day = day;
        this.status = status;
    }
}

/** `--use-local-archive` found no zip for the day. */
export class ArchiveMissingError extends Error {
    readonly day: string;
    readonly path: string;

    constructor(day: string, path: string) {
        super(`No archived response for day ${day} at ${path}`);
        this.name = 'ArchiveMissingError';
        this.day = day;
        this.path = path;
    }
}

/** Short label for logs. */
export function describeFailure(error: Error): string {
    if (error instanceof NoDataError) return 'no data';
    if (error instanceof FetchError) return 'fetch failed';
    if (error instanceof ArchiveMissingError) return 'not archived';
    return 'error';
}
