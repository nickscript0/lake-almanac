import { isBefore, isAfter, isSame } from './util';
import {
    Almanac,
    AlmanacYear,
    AlmanacSeason,
    AlmanacHiLows,
    AlmanacAverages,
    TemperatureReading,
    TemperatureDay,
    Sequence,
    Reading,
    ReadingType,
    DailyMetrics,
    MovingAverage,
    Season,
    ALL,
    seasons,
    AlmanacWithMetadata,
    AlmanacMetadata,
    LakeWaterAlmanacFile,
    LakeWaterAlmanacMetricKey,
    ThingSpeakFieldKey,
} from './types';

export type {
    Almanac,
    TemperatureReading,
    TemperatureDay,
    Sequence,
    Reading,
    AlmanacWithMetadata,
    AlmanacMetadata,
    LakeWaterAlmanacFile,
} from './types';

/**
 * The fixed timezone to perform date logic with, this makes most sense to be the tz where.
 * This makes most sense to be tz that the temperature readings are from.
 */
import { TIMEZONE } from './days';

import { access, readFile, writeFile } from 'fs/promises';

import { NumericValue, FieldResponse, DayResponse } from './thingspeak-sensor-api';
import { saveDayToDatabase } from './database';
import { LakeWaterSensorConfig, SensorConfig, getSensorConfig } from './sensor-config';
import { addDayToRanges, ensureProcessedRanges, isDayProcessed } from './processed-days';
import { describeFailure } from './errors';

// The size of metric sequences to store e.g., top N coldest days
const SEQUENCE_SIZE = 5;

export interface AlmanacMetricUpdateResult {
    status: 'skipped' | 'updated' | 'missed';
}

/**
 * Almanac Metrics:
 * - Sequences are always in asc order
 *   e.g. ColdestDays[0] is the coldest day, last(HottestDays) is the hottest
 * - All dates are in sensor time, Pacific Time
 */

export function fieldResponseToTemperatureReadings(
    fieldResponse: FieldResponse,
    fieldKey: ThingSpeakFieldKey
): TemperatureReading[] {
    return fieldResponse.feeds.flatMap((feed) => {
        const rawValue = feed[fieldKey];
        if (rawValue === undefined || rawValue === null || rawValue === '') {
            return [];
        }

        const value = parseFloat(rawValue);
        if (Number.isNaN(value)) {
            return [];
        }

        // created_at carries its UTC offset (THINGSPEAK_REQUEST_TIMEZONE), e.g. 2026-12-01T00:07:42-08:00,
        // so it is an exact instant; day logic converts to TIMEZONE where it needs wall-clock time.
        return [{ date: Temporal.Instant.from(feed.created_at), value }];
    });
}

export function frToOutdoorReadingDay(fr: FieldResponse): TemperatureReading[] {
    return fieldResponseToTemperatureReadings(fr, 'field2');
}

const EmptyAlmanacYear: AlmanacYear = {
    Year: EmptyAlmanacSeason(),
    Spring: EmptyAlmanacSeason(),
    Summer: EmptyAlmanacSeason(),
    Fall: EmptyAlmanacSeason(),
    Winter: EmptyAlmanacSeason(),

    FirstFreezesAfterSummer: [],
    FirstFreezesBeforeSummer: [],
    LastFreezesBeforeSummer: [],

    // LargestVariationDays: [],
};

function EmptyAlmanacSeason(): AlmanacSeason {
    return {
        HottestDays: [],
        ColdestDays: [],
        Average: undefined,

        HottestNightime: [],
        ColdestNighttime: [],
        AverageNighttime: undefined,

        HottestDaytime: [],
        ColdestDaytime: [],
        AverageDaytime: undefined,

        AverageNoon: undefined,
        AverageMidnight: undefined,
    };
}

const AlmanacPropertyDesc: Record<keyof AlmanacSeason, ReadingType> = {
    HottestDays: 'high',
    ColdestDays: 'low',
    Average: 'avg',

    HottestNightime: 'high',
    ColdestNighttime: 'low',
    AverageNighttime: 'avg',
    HottestDaytime: 'high',
    ColdestDaytime: 'low',
    AverageDaytime: 'avg',

    AverageNoon: 'avg',
    AverageMidnight: 'avg',

    // LargestVariationDays: 'other',
};

const last = <T>(arr: T[]) => arr[arr.length - 1];
const first = <T>(arr: T[]) => arr[0];

function createEmptyLakeWaterAlmanacFile(): LakeWaterAlmanacFile {
    return {
        deepWater: {},
        lakeAir: {},
        surfaceWater: {},
    };
}

async function getAlmanacFromPath(almanacPath: string): Promise<AlmanacWithMetadata> {
    try {
        await access(almanacPath);
        return JSON.parse(await readFile(almanacPath, 'utf8'));
    } catch {
        return {};
    }
}

async function getLakeWaterAlmanacFile(almanacPath: string): Promise<LakeWaterAlmanacFile> {
    try {
        await access(almanacPath);
        const lakeWaterAlmanac: Partial<LakeWaterAlmanacFile> = JSON.parse(await readFile(almanacPath, 'utf8'));
        return {
            deepWater: lakeWaterAlmanac.deepWater ?? {},
            lakeAir: lakeWaterAlmanac.lakeAir ?? {},
            surfaceWater: lakeWaterAlmanac.surfaceWater ?? {},
        };
    } catch {
        return createEmptyLakeWaterAlmanacFile();
    }
}

function getLakeWaterMetricAlmanac(
    lakeWaterAlmanac: LakeWaterAlmanacFile,
    metricKey: LakeWaterAlmanacMetricKey
): AlmanacWithMetadata {
    return lakeWaterAlmanac[metricKey];
}

function initializeMetadata(almanac: AlmanacWithMetadata): void {
    if (!almanac._metadata) {
        almanac._metadata = {
            missedDays: [],
            processedRanges: [],
        };
    }
    // Migrate legacy metadata before anything changes startDate/endDate/missedDays.
    ensureProcessedRanges(almanac._metadata);
}

export { isDayProcessed };

function updateMetadataForSuccessfulDay(almanac: AlmanacWithMetadata, day: string): void {
    initializeMetadata(almanac);
    const metadata = almanac._metadata!;

    metadata.processedRanges = addDayToRanges(metadata.processedRanges!, day);

    // Update start date if this is the first day or earlier than current start
    if (!metadata.startDate || day < metadata.startDate) {
        metadata.startDate = day;
    }

    // Update end date if this is later than current end
    if (!metadata.endDate || day > metadata.endDate) {
        metadata.endDate = day;
    }

    // Remove from missed days if it was previously missed
    const missedIndex = metadata.missedDays.indexOf(day);
    if (missedIndex !== -1) {
        metadata.missedDays.splice(missedIndex, 1);
    }

    // A day recorded as an outage that later yields data (a manual re-fetch) was not an outage.
    removeOutageDay(metadata, day);
}

function removeOutageDay(metadata: AlmanacMetadata, day: string): void {
    if (!metadata.outageDays) return;
    metadata.outageDays = metadata.outageDays.filter((outageDay) => outageDay !== day);
    if (metadata.outageDays.length === 0) delete metadata.outageDays;
}

function addMissedDay(almanac: AlmanacWithMetadata, day: string): void {
    initializeMetadata(almanac);
    const metadata = almanac._metadata!;

    // A confirmed outage stays an outage when a manual re-fetch still finds nothing.
    if (metadata.outageDays?.includes(day)) {
        return;
    }

    // Add to missed days if not already present
    if (!metadata.missedDays.includes(day)) {
        metadata.missedDays.push(day);
        metadata.missedDays.sort(); // Keep sorted for easier reading
    }
}

/**
 * Moves `day` from missedDays to outageDays. Returns false (and changes nothing) when the day is
 * not in missedDays.
 */
export function markMissedDayAsOutage(almanac: AlmanacWithMetadata, day: string): boolean {
    const metadata = almanac._metadata;
    if (!metadata || !metadata.missedDays.includes(day)) {
        return false;
    }
    metadata.missedDays = metadata.missedDays.filter((missedDay) => missedDay !== day);
    metadata.outageDays = [...new Set([...(metadata.outageDays ?? []), day])].sort();
    return true;
}

export function applyFieldResponseToAlmanac(
    almanac: AlmanacWithMetadata,
    fieldResponse: FieldResponse,
    day: string,
    fieldKey: ThingSpeakFieldKey,
    force: boolean = false
): AlmanacMetricUpdateResult {
    if (!force && isDayProcessed(day, almanac._metadata)) {
        return { status: 'skipped' };
    }

    const readings = fieldResponseToTemperatureReadings(fieldResponse, fieldKey);
    if (readings.length === 0) {
        addMissedDay(almanac, day);
        return { status: 'missed' };
    }

    updateAlmanac(almanac, { readings, day });
    updateMetadataForSuccessfulDay(almanac, day);
    return { status: 'updated' };
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
    await writeFile(filePath, JSON.stringify(value, undefined, 2), 'utf8');
}

async function processSingleMetricSensorDay(
    sensor: SensorConfig,
    response: DayResponse,
    force: boolean
): Promise<AlmanacMetricUpdateResult> {
    const almanac = await getAlmanacFromPath(sensor.outputPath);
    const metric = sensor.metrics[0];
    const result = applyFieldResponseToAlmanac(almanac, response.json, response.day, metric.field, force);

    if (result.status === 'skipped') {
        console.log(`Day ${response.day} already processed for sensor ${sensor.key}, skipping.`);
        return result;
    }

    await writeJsonFile(sensor.outputPath, almanac);
    console.log(`Wrote ${sensor.outputPath} for date ${response.day}`);
    return result;
}

async function processGroupedSensorDay(
    sensor: LakeWaterSensorConfig,
    response: DayResponse,
    force: boolean
): Promise<AlmanacMetricUpdateResult[]> {
    const lakeWaterAlmanac = await getLakeWaterAlmanacFile(sensor.outputPath);
    const results = sensor.metrics.map((metric) => {
        const result = applyFieldResponseToAlmanac(
            getLakeWaterMetricAlmanac(lakeWaterAlmanac, metric.key),
            response.json,
            response.day,
            metric.field,
            force
        );

        if (result.status === 'skipped') {
            console.log(`Day ${response.day} already processed for ${metric.key}, skipping.`);
        } else if (result.status === 'missed') {
            console.log(`No valid ${metric.label.toLowerCase()} readings for ${response.day}, marked as missed.`);
        } else {
            console.log(`Updated ${metric.label.toLowerCase()} almanac for ${response.day}.`);
        }

        return result;
    });

    if (results.some((result) => result.status !== 'skipped')) {
        await writeJsonFile(sensor.outputPath, lakeWaterAlmanac);
        console.log(`Wrote ${sensor.outputPath} for date ${response.day}`);
    }

    return results;
}

export async function processSensorDay(
    sensor: SensorConfig,
    response: DayResponse,
    force: boolean = false
): Promise<void> {
    const results =
        sensor.kind === 'single'
            ? [await processSingleMetricSensorDay(sensor, response, force)]
            : await processGroupedSensorDay(sensor, response, force);

    if (results.every((result) => result.status === 'skipped')) {
        return;
    }

    try {
        await saveDayToDatabase(response.json);
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        console.warn(`Warning: Failed to save day ${response.day} to database: ${errorMessage}`);
    }
}

export async function processSensorDayFailure(sensor: SensorConfig, day: string, error: Error): Promise<void> {
    if (sensor.kind === 'single') {
        const almanac = await getAlmanacFromPath(sensor.outputPath);
        addMissedDay(almanac, day);
        await writeJsonFile(sensor.outputPath, almanac);
    } else {
        const lakeWaterAlmanac = await getLakeWaterAlmanacFile(sensor.outputPath);
        sensor.metrics.forEach((metric) => {
            addMissedDay(getLakeWaterMetricAlmanac(lakeWaterAlmanac, metric.key), day);
        });
        await writeJsonFile(sensor.outputPath, lakeWaterAlmanac);
    }

    console.log(`Recorded missed day ${day} for sensor ${sensor.key} (${describeFailure(error)}):`, error.message);
}

/**
 * True when every metric of `sensor` already has `day` applied, so the day can be skipped
 * without fetching it.
 */
export async function isSensorDayProcessed(sensor: SensorConfig, day: string): Promise<boolean> {
    if (sensor.kind === 'single') {
        const almanac = await getAlmanacFromPath(sensor.outputPath);
        return isDayProcessed(day, almanac._metadata);
    }

    const lakeWaterAlmanac = await getLakeWaterAlmanacFile(sensor.outputPath);
    return sensor.metrics.every((metric) =>
        isDayProcessed(day, getLakeWaterMetricAlmanac(lakeWaterAlmanac, metric.key)._metadata)
    );
}

/**
 * True when every metric of `sensor` has `day` either applied or recorded as an outage. The daily
 * catch-up run skips these; an explicit date range only skips processed days, so an outage can
 * be re-fetched by hand.
 */
export async function isSensorDaySettled(sensor: SensorConfig, day: string): Promise<boolean> {
    const settled = (metadata: AlmanacMetadata | undefined) =>
        isDayProcessed(day, metadata) || (metadata?.outageDays ?? []).includes(day);
    if (sensor.kind === 'single') {
        return settled((await getAlmanacFromPath(sensor.outputPath))._metadata);
    }
    const lakeWaterAlmanac = await getLakeWaterAlmanacFile(sensor.outputPath);
    return sensor.metrics.every((metric) => settled(getLakeWaterMetricAlmanac(lakeWaterAlmanac, metric.key)._metadata));
}

/** Days that are an outage for every metric of `sensor`, i.e. the channel recorded nothing usable. */
export async function getOutageDaysForSensor(sensor: SensorConfig): Promise<string[]> {
    if (sensor.kind === 'single') {
        return [...((await getAlmanacFromPath(sensor.outputPath))._metadata?.outageDays ?? [])].sort();
    }
    const lakeWaterAlmanac = await getLakeWaterAlmanacFile(sensor.outputPath);
    const perMetric = sensor.metrics.map(
        (metric) => new Set(getLakeWaterMetricAlmanac(lakeWaterAlmanac, metric.key)._metadata?.outageDays ?? [])
    );
    return [...perMetric[0]].filter((day) => perMetric.every((days) => days.has(day))).sort();
}

/**
 * Moves each of `days` from missedDays to outageDays in every metric of `sensor` that has it
 * missed, and writes the file. Returns the days that moved in at least one metric.
 */
export async function markSensorOutageDays(sensor: SensorConfig, days: string[]): Promise<string[]> {
    const moved = new Set<string>();
    if (sensor.kind === 'single') {
        const almanac = await getAlmanacFromPath(sensor.outputPath);
        days.forEach((day) => markMissedDayAsOutage(almanac, day) && moved.add(day));
        if (moved.size > 0) await writeJsonFile(sensor.outputPath, almanac);
    } else {
        const lakeWaterAlmanac = await getLakeWaterAlmanacFile(sensor.outputPath);
        sensor.metrics.forEach((metric) => {
            const almanac = getLakeWaterMetricAlmanac(lakeWaterAlmanac, metric.key);
            days.forEach((day) => markMissedDayAsOutage(almanac, day) && moved.add(day));
        });
        if (moved.size > 0) await writeJsonFile(sensor.outputPath, lakeWaterAlmanac);
    }
    return [...moved].sort();
}

export async function getMissedDaysForSensor(sensor: SensorConfig): Promise<string[]> {
    if (sensor.kind === 'single') {
        const almanac = await getAlmanacFromPath(sensor.outputPath);
        return almanac._metadata?.missedDays ?? [];
    }

    const lakeWaterAlmanac = await getLakeWaterAlmanacFile(sensor.outputPath);
    const missedDays = new Set<string>();

    sensor.metrics.forEach((metric) => {
        const metricMissedDays = getLakeWaterMetricAlmanac(lakeWaterAlmanac, metric.key)._metadata?.missedDays ?? [];
        metricMissedDays.forEach((day) => missedDays.add(day));
    });

    return Array.from(missedDays).sort();
}

export async function processDay(response: DayResponse, force: boolean = false): Promise<void> {
    await processSensorDay(getSensorConfig('outdoor-air'), response, force);
}

export async function processDayFailure(day: string, error: Error): Promise<void> {
    await processSensorDayFailure(getSensorConfig('outdoor-air'), day, error);
}

export function updateAlmanac(almanac: AlmanacWithMetadata, temperatureDay: TemperatureDay) {
    const year = Temporal.PlainDate.from(temperatureDay.day).year.toString();
    if (!almanac[year]) almanac[year] = JSON.parse(JSON.stringify(EmptyAlmanacYear));
    if (!almanac[ALL]) almanac[ALL] = JSON.parse(JSON.stringify(EmptyAlmanacYear));

    // Type assertions for year data access
    const yearData = almanac[year] as AlmanacYear;
    const allData = almanac[ALL] as AlmanacYear;

    // DEBUG LOGGING TO REMOVE
    temperatureDay.readings.sort(ascDateTempReadingSort);
    // console.log(`DEBUG all Readings1`, temperatureDay.readings.map(toReading).slice(0, 40));
    // console.log(`DEBUG all Readings2`, temperatureDay.readings.map(toReading).slice(40, 80));
    // console.log(
    //     `DEBUG all Readings2`,
    //     temperatureDay.readings.map(toReading).slice(80, temperatureDay.readings.length)
    // );

    temperatureDay.readings.sort(ascValueThenDateTempReadingSort);
    const { daytimeReadings, nighttimeReadings, afterSummerReadings, beforeSummerReadings } =
        getSubsetReadings(temperatureDay);
    const dailyMetrics = getDailyMetrics(temperatureDay, daytimeReadings, nighttimeReadings);

    // DEBUG LOGGING TO REMOVE
    // daytimeReadings.sort(ascDateTempReadingSort);
    // nighttimeReadings.sort(ascDateTempReadingSort);
    // console.log(`DEBUG daytimeReadings`, daytimeReadings.map(toReading));
    // console.log(`DEBUG nighttimeReadings`, nighttimeReadings.map(toReading));
    // console.log(
    //     `DEBUG dailyMetrics.hiLows.ColdestDaytime`,
    //     dailyMetrics.hiLows.ColdestDaytime && toReading(dailyMetrics.hiLows.ColdestDaytime)
    // );

    for (const [k, type] of Object.entries(AlmanacPropertyDesc)) {
        // We know key is 'keyof AlmanacMonth' but it's typing as string, I wonder why ts has this limitation?

        const season = getSeason(temperatureDay.day);

        if (type === 'high' || type === 'low') {
            const key = k as keyof AlmanacHiLows;

            const metric = dailyMetrics.hiLows[key];
            if (metric) {
                // Year
                updateHiLowSequence(metric, yearData.Year[key], type);
                updateHiLowSequence(metric, allData.Year[key], type);
                // Season
                updateHiLowSequence(metric, yearData[season][key], type);
                updateHiLowSequence(metric, allData[season][key], type);
            }
        } else if (type === 'avg') {
            const key = k as keyof AlmanacAverages;
            const metric = dailyMetrics.averages[key];
            if (metric) {
                // Year
                yearData.Year[key] = combineMovingAverages(yearData.Year[key], metric);
                allData.Year[key] = combineMovingAverages(allData.Year[key], metric);
                // Season
                yearData[season][key] = combineMovingAverages(yearData[season][key], metric);
                allData[season][key] = combineMovingAverages(allData[season][key], metric);
            }
        }
    }

    // Freezes
    updateFirstFreezeSequence(firstFreeze(afterSummerReadings), yearData.FirstFreezesAfterSummer);
    updateFirstFreezeSequence(firstFreeze(beforeSummerReadings), yearData.FirstFreezesBeforeSummer);
    updateLastFreezeSequence(lastFreeze(beforeSummerReadings), yearData.LastFreezesBeforeSummer);
}

function toReading(tr: TemperatureReading): Reading {
    // Written to JSON in UTC as 'YYYY-MM-DD HH:mm:ssZ' (seconds truncated), e.g. '2026-11-22 06:59:07Z'
    return { date: tr.date.toString({ smallestUnit: 'second' }).replace('T', ' '), value: tr.value };
}

/**
 * All Sequences are assumed sorted in asc order by `value`
 * For 'high' type, add the reading if it is higher than the 1st element
 * For 'low' type, add the reading if it is lower than the last element
 * @param tempReading
 * @param seq
 * @param asc
 */
function updateHiLowSequence(tempReading: TemperatureReading, seq: Sequence<Reading>, type: ReadingType) {
    const reading = toReading(tempReading);

    // Skip if already exists
    if (seq.some((e) => e.date === reading.date && e.value === reading.value)) {
        return seq;
    }
    if (seq.length < SEQUENCE_SIZE) {
        seq.push(reading);
        seq.sort(ascValueThenDateReadingSort);
    } else if (type !== 'high' && type !== 'low') {
        throw new Error(`${type} readings are not compatible with this function`);
    } else if (type === 'high' && reading.value > first(seq).value) {
        seq[0] = reading;
        seq.sort(ascValueThenDateReadingSort);
    } else if (type === 'low' && reading.value < last(seq).value) {
        seq[seq.length - 1] = reading;
        seq.sort(ascValueThenDateReadingSort);
    }
    return seq;
}

function updateFirstFreezeSequence(tempReading: TemperatureReading | undefined, seq: Sequence<Reading>) {
    if (tempReading) {
        const reading = toReading(tempReading);
        // Skip if already exists
        if (seq.some((e) => e.date === reading.date && e.value === reading.value)) {
            return seq;
        }

        if (seq.length < SEQUENCE_SIZE) {
            seq.push(reading);
            seq.sort(ascDateSort);
        } else if (isBefore(tempReading.date, Temporal.Instant.from(last(seq).date))) {
            seq[seq.length - 1] = reading;
            seq.sort(ascDateSort);
        }
    }
    return seq;
}

function updateLastFreezeSequence(tempReading: TemperatureReading | undefined, seq: Sequence<Reading>) {
    if (tempReading) {
        const reading = toReading(tempReading);
        // Skip if already exists
        if (seq.some((e) => e.date === reading.date && e.value === reading.value)) {
            return seq;
        }

        if (seq.length < SEQUENCE_SIZE) {
            seq.push(reading);
            seq.sort(descDateSort);
        } else if (isAfter(tempReading.date, Temporal.Instant.from(last(seq).date))) {
            seq[seq.length - 1] = reading;
            seq.sort(descDateSort);
        }
    }
    return seq;
}

// Assumes ascValueSorted readings
function getDailyMetrics(
    temperatureDay: TemperatureDay,
    daytimeReadings: TemperatureReading[],
    nighttimeReadings: TemperatureReading[]
): DailyMetrics {
    const allReadings = temperatureDay.readings;

    if (allReadings.length > 0) {
        const nearestMidnight = findNearestReadingToTime(MIDNIGHT, allReadings);
        const nearestNoon = findNearestReadingToTime(NOON, allReadings);
        // console.log('nearestMidnight', toReading(nearestMidnight));
        // console.log('nearestNoon', toReading(nearestNoon));
    }
    const AverageMidnight =
        allReadings.length > 0 ? { average: findNearestReadingToTime(MIDNIGHT, allReadings).value, n: 1 } : undefined;
    const AverageNoon =
        allReadings.length > 0 ? { average: findNearestReadingToTime(NOON, allReadings).value, n: 1 } : undefined;

    // console.log(`AVERAGE MIDNIGHT`, AverageMidnight);
    // console.log(`AVERAGE NOON`, AverageNoon);
    return {
        hiLows: {
            HottestDays: last(allReadings),
            ColdestDays: first(allReadings),
            HottestDaytime: last(daytimeReadings),
            ColdestDaytime: first(daytimeReadings),
            HottestNightime: last(nighttimeReadings),
            ColdestNighttime: first(nighttimeReadings),
        },
        averages: {
            Average: allReadings.length > 0 ? valueAverage(allReadings) : undefined,
            AverageDaytime: daytimeReadings.length > 0 ? valueAverage(daytimeReadings) : undefined,

            AverageNighttime: daytimeReadings.length > 0 ? valueAverage(nighttimeReadings) : undefined,
            AverageMidnight,
            AverageNoon,
        },
    };
}

function ascValueThenDateTempReadingSort(a: TemperatureReading, b: TemperatureReading) {
    if (a.value === b.value) {
        return Temporal.Instant.compare(a.date, b.date);
    }
    return ascValueSort(a, b);
}

function ascValueThenDateReadingSort(a: Reading, b: Reading) {
    if (a.value === b.value) {
        return new Date(a.date).getTime() - new Date(b.date).getTime();
    }
    return ascValueSort(a, b);
}

function ascValueSort(a: NumericValue, b: NumericValue) {
    return a.value - b.value;
}

function ascDateSort(a: Reading, b: Reading) {
    return new Date(a.date).getTime() - new Date(b.date).getTime();
}

function descDateSort(a: Reading, b: Reading) {
    return new Date(b.date).getTime() - new Date(a.date).getTime();
}

function ascDateTempReadingSort(a: TemperatureReading, b: TemperatureReading) {
    return Temporal.Instant.compare(a.date, b.date);
}

function firstFreeze(ascReadings: TemperatureReading[]) {
    for (const r of ascReadings) {
        if (r.value <= 0) {
            return r;
        }
    }
    return undefined;
}

function lastFreeze(ascReadings: TemperatureReading[]) {
    for (let i = ascReadings.length - 1; i >= 0; i--) {
        const r = ascReadings[i];
        if (r.value <= 0) {
            return r;
        }
    }
    return undefined;
}

// Assumes sortAscValue readings
function getSubsetReadings(td: TemperatureDay) {
    const date = Temporal.PlainDate.from(td.day);
    // Daytime is 6am to 6pm Vancouver time; nighttime is the rest of the day.
    const dayStart = date.toZonedDateTime({ timeZone: TIMEZONE, plainTime: '06:00' });
    const dayEnd = dayStart.add({ hours: 12 });
    const DAY_START = dayStart.toInstant();
    const DAY_END = dayEnd.toInstant();
    const PREV_DAY_END = dayEnd.subtract({ days: 1 }).toInstant();
    const NEXT_DAY_START = dayStart.add({ days: 1 }).toInstant();
    // Midnight starting July 1st in Vancouver
    const SUMMER_SPLIT = date.with({ month: 7, day: 1 }).toZonedDateTime(TIMEZONE).toInstant();

    const daytimeReadings: TemperatureReading[] = [];
    const nighttimeReadings: TemperatureReading[] = [];
    const afterSummerReadings: TemperatureReading[] = [];
    const beforeSummerReadings: TemperatureReading[] = [];

    for (const r of td.readings) {
        // Daytime / Nighttime
        if (
            (isAfter(r.date, DAY_START) || isSame(r.date, DAY_START)) &&
            (isBefore(r.date, DAY_END) || isSame(r.date, DAY_END))
        ) {
            daytimeReadings.push(r);
        } else if (
            (isAfter(r.date, DAY_END) && isBefore(r.date, NEXT_DAY_START)) ||
            (isBefore(r.date, DAY_START) && isAfter(r.date, PREV_DAY_END))
        ) {
            nighttimeReadings.push(r);
        }

        // After / Before Summer
        if (isBefore(r.date, SUMMER_SPLIT)) {
            beforeSummerReadings.push(r);
        } else {
            afterSummerReadings.push(r);
        }
    }
    return { daytimeReadings, nighttimeReadings, afterSummerReadings, beforeSummerReadings };
}

/**
 * Returns the Astronomical Season (the normal season definition used based on equinox and solstice)
 * The equinox/solstic always fall between two days in the next 10 years so we use the equinoxes and sostices for 2021
 * for a reasonable approximation.
 */
function getSeason(day: string): Season {
    // Normalize the day's year to the season boundaries year (Feb 29 becomes Feb 28), and compare
    // the day's midnight UTC with the boundary instants.
    const d = Temporal.PlainDate.from(day).with({ year: 2021 }).toZonedDateTime('UTC').toInstant();
    const MARCH_EQUINOX = Temporal.Instant.from('2021-03-20T09:37:00Z');
    const JUNE_SOLSTICE = Temporal.Instant.from('2021-06-21T03:32:00Z');
    const SEPT_EQUINOX = Temporal.Instant.from('2021-09-22T19:21:00Z');
    const DEC_SOLSTICE = Temporal.Instant.from('2021-12-21T15:59:00Z');
    const NEXT_MARCH_EQUINOX = Temporal.Instant.from('2022-03-20T09:37:00Z');
    const PREV_DEC_SOLSTICE = Temporal.Instant.from('2020-12-21T15:59:00Z');
    const ONE_SECOND = { seconds: 1 };

    if (isAfter(d, MARCH_EQUINOX.subtract(ONE_SECOND)) && isBefore(d, JUNE_SOLSTICE)) return 'Spring';
    else if (isAfter(d, JUNE_SOLSTICE.subtract(ONE_SECOND)) && isBefore(d, SEPT_EQUINOX)) return 'Summer';
    else if (isAfter(d, SEPT_EQUINOX.subtract(ONE_SECOND)) && isBefore(d, DEC_SOLSTICE)) return 'Fall';
    else if (
        (isAfter(d, DEC_SOLSTICE.subtract(ONE_SECOND)) && isBefore(d, NEXT_MARCH_EQUINOX)) ||
        (isAfter(d, PREV_DEC_SOLSTICE.subtract(ONE_SECOND)) && isBefore(d, MARCH_EQUINOX))
    )
        return 'Winter';
    else {
        console.log(`Warning: getSeason(${day}) could not be categorized in a season`);
        return 'Spring';
    }
}

function cumulativeMovingAverage(tempReading: TemperatureReading, cma: MovingAverage): MovingAverage {
    const reading = toReading(tempReading);

    const n = cma.n + 1;
    const average = (reading.value + cma.n * cma.average) / n;
    return {
        average,
        n,
    };
}

/**
 * Combine two moving averages.
 */
function combineMovingAverages(
    cma1: MovingAverage | undefined,
    cma2: MovingAverage | undefined
): MovingAverage | undefined {
    if (cma1 === undefined) return cma2;
    if (cma2 === undefined) return cma1;

    const total1 = cma1.average * cma1.n;
    const total2 = cma2.average * cma2.n;
    const total = total1 + total2;
    const n = cma1.n + cma2.n;
    return {
        average: total / n,
        n,
    };
}

function valueAverage(readings: TemperatureReading[]): MovingAverage {
    let sum = 0;
    for (const r of readings) {
        sum += r.value;
    }
    return {
        average: sum / readings.length,
        n: readings.length,
    };
}

const MIDNIGHT = new Temporal.PlainTime(0, 0);
const NOON = new Temporal.PlainTime(12, 0);

/**
 * Finds the reading whose Vancouver time of day is nearest `findTime`, e.g. the midnight and noon
 * readings. Distance wraps around midnight, so 23:53 is 7 minutes from 00:00.
 */
export function findNearestReadingToTime(
    findTime: Temporal.PlainTime,
    readings: TemperatureReading[]
): TemperatureReading {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const timeOfDayMs = (t: Temporal.PlainTime) => ((t.hour * 60 + t.minute) * 60 + t.second) * 1000 + t.millisecond;
    const readingTimeOfDayMs = (instant: Temporal.Instant) =>
        timeOfDayMs(instant.toZonedDateTimeISO(TIMEZONE).toPlainTime());
    const circularClockDiffMs = (a: number, b: number) => {
        const direct = Math.abs(a - b);
        return Math.min(direct, DAY_MS - direct);
    };

    const desiredTimeMs = timeOfDayMs(findTime);
    let closest = readings[0];
    let closestDiffMs = circularClockDiffMs(readingTimeOfDayMs(closest.date), desiredTimeMs);

    for (const r of readings.slice(1)) {
        const currentDiffMs = circularClockDiffMs(readingTimeOfDayMs(r.date), desiredTimeMs);
        if (currentDiffMs < closestDiffMs) {
            closest = r;
            closestDiffMs = currentDiffMs;
        }
    }
    return closest;
}
