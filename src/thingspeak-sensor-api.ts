import dayjs, { Dayjs } from 'dayjs';
import { isBefore } from './util';
import { THINGSPEAK_REQUEST_TIMEZONE, thingSpeakDayRange } from './days';

// Thingspeak API response
export interface FieldResponse {
    channel: Channel;
    feeds: FieldFeed[];
}

export interface Channel {
    id: number;
    name: string;
    latitude: string;
    longitude: string;
    field1: string;
    field2?: string;
    field3?: string;
    field4?: string;
    field5?: string;
    field6?: string;
    field7?: string;
    field8?: string;
    created_at: string;
    updated_at: string;
    last_entry_id: number;
}

export interface FieldFeed {
    created_at: string;
    entry_id: number;
    field1: string;
    field2?: string | null;
    field3?: string | null;
    field4?: string | null;
    field5?: string | null;
    field6?: string | null;
    field7?: string | null;
    field8?: string | null;
}

const THINGSPEAK_URL_START_FRAGMENT = `https://api.thingspeak.com/channels/`;

export interface ThingSpeakRequestConfig {
    channelId: string;
    earliestRecord: string;
}

function encodeGetParams(params: { [key: string]: string | number }): string {
    return Object.entries(params)
        .map((kv) => kv.map(encodeURIComponent).join('='))
        .join('&');
}

export interface DateRange {
    start: string;
    end: string;
}

function dateRangeToUrl(range: DateRange, channelId: string): string {
    const getParams = {
        start: range.start,
        end: range.end,
        // start/end are wall-clock times in this zone; see thingSpeakDayRange.
        timezone: THINGSPEAK_REQUEST_TIMEZONE,
    };
    const url = `${THINGSPEAK_URL_START_FRAGMENT}${channelId}` + `/feed.json?${encodeGetParams(getParams)}`;
    return url;
}

/** URL for one America/Vancouver day of a channel's feed. */
export function thingSpeakDayUrl(day: string, channelId: string): string {
    return dateRangeToUrl(thingSpeakDayRange(day), channelId);
}

// day of form '2021-07-02'
export async function fetchThingSpeakDay(day: string, config: ThingSpeakRequestConfig): Promise<DayResponse> {
    const startDayjs = dayjs(day);
    // Assert day is valid
    if (!startDayjs.isValid()) throw new Error(`Invalid day requested ${day}`);
    if (isBefore(startDayjs, dayjs(config.earliestRecord)))
        throw new Error(`Invalid day requested ${day}, no data before ${config.earliestRecord}`);

    const url = thingSpeakDayUrl(day, config.channelId);
    console.log(`fetch`, url);

    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText} for day ${day}`);
    }

    const json: FieldResponse = (await response.json()) as FieldResponse;

    // Validate that we got meaningful data
    if (!json.feeds || json.feeds.length === 0) {
        throw new Error(`No data feeds returned for day ${day}`);
    }

    return { json, day };
}

export interface NumericValue {
    value: number;
}

export interface DayResponse {
    json: FieldResponse;
    /**
     * Date only string e.g. '2021-07-02'
     */
    day: string;
}
