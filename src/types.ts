import { NumericValue } from './thingspeak-sensor-api';

export type Year = string;
export const ALL = 'All';
export const seasons = ['Spring', 'Summer', 'Fall', 'Winter'] as const;
export type Season = (typeof seasons)[number];
export type ThingSpeakFieldKey = 'field1' | 'field2' | 'field3' | 'field4' | 'field5' | 'field6' | 'field7' | 'field8';
export type LakeWaterAlmanacMetricKey = 'deepWater' | 'lakeAir' | 'surfaceWater';

export interface AlmanacMetadata {
    startDate?: string; // First day with data (YYYY-MM-DD)
    endDate?: string; // Last day with data (YYYY-MM-DD)
    /**
     * Days we have no data for yet (YYYY-MM-DD): the fetch failed, the response was empty, or the
     * archive has no zip. The daily run retries them while they are in its catch-up window.
     */
    missedDays: string[];
    /**
     * Days the sensor recorded nothing (YYYY-MM-DD), confirmed by consecutive ThingSpeak entry_ids
     * across the day. Never retried automatically; absent in files written before it existed.
     */
    outageDays?: string[];
    /**
     * Days applied to the almanac, as sorted inclusive [first, last] ranges. This is the source of
     * truth for "already processed"; startDate/endDate only describe the overall span.
     * Absent in files written before it existed; see legacyProcessedRanges for the migration.
     */
    processedRanges?: ProcessedRange[];
}

/** Inclusive [first, last] range of 'YYYY-MM-DD' days. */
export type ProcessedRange = [string, string];

export type Almanac = Record<Year, AlmanacYear>;

export interface AlmanacWithMetadata {
    _metadata?: AlmanacMetadata;
    [year: string]: AlmanacYear | AlmanacMetadata | undefined;
}

export interface LakeWaterAlmanacFile {
    deepWater: AlmanacWithMetadata;
    lakeAir: AlmanacWithMetadata;
    surfaceWater: AlmanacWithMetadata;
}

export interface AlmanacYear {
    Year: AlmanacSeason;
    Spring: AlmanacSeason;
    Summer: AlmanacSeason;
    Fall: AlmanacSeason;
    Winter: AlmanacSeason;

    FirstFreezesBeforeSummer: Sequence<Reading>;
    FirstFreezesAfterSummer: Sequence<Reading>;
    LastFreezesBeforeSummer: Sequence<Reading>;
}

export interface AlmanacHiLows {
    HottestDays: Sequence<Reading>;
    ColdestDays: Sequence<Reading>;

    HottestNightime: Sequence<Reading>;
    ColdestNighttime: Sequence<Reading>;

    HottestDaytime: Sequence<Reading>;
    ColdestDaytime: Sequence<Reading>;
}

export interface AlmanacAverages {
    Average: MovingAverage | undefined;
    AverageNighttime: MovingAverage | undefined;
    AverageDaytime: MovingAverage | undefined;

    AverageNoon: MovingAverage | undefined;
    AverageMidnight: MovingAverage | undefined;
}

export type AlmanacSeason = AlmanacHiLows & AlmanacAverages;

export type TemperatureReading = {
    date: Temporal.Instant;
} & NumericValue;

export interface TemperatureDay {
    readings: TemperatureReading[];
    day: string;
}

export type Sequence<T> = T[];

export interface MovingAverage {
    average: number;
    n: number;
}

export type Reading = {
    date: string;
} & NumericValue;

export type ReadingType = 'high' | 'low' | 'avg';

export interface DailyMetrics {
    hiLows: Record<keyof AlmanacHiLows, TemperatureReading | undefined>;
    averages: Record<keyof AlmanacAverages, MovingAverage | undefined>;
}
