import dayjs, { Dayjs } from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
dayjs.extend(utc);
dayjs.extend(timezone);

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
// This doesn't seem to do anything???
// dayjs.tz.setDefault(TIMEZONE);

import { access, readFile, writeFile } from 'fs/promises';

import { NumericValue, FieldResponse, DayResponse } from './thingspeak-sensor-api';
import { saveDayToDatabase } from './database';
import { LakeWaterSensorConfig, SensorConfig, getSensorConfig } from './sensor-config';
import { addDayToRanges, ensureProcessedRanges, isDayProcessed } from './processed-days';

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

        // Do not set dayjs.tz here (it will cause incorrect dates). created_at carries its UTC offset
        // (THINGSPEAK_REQUEST_TIMEZONE), so this is the exact instant; day logic converts to TIMEZONE.
        return [{ date: dayjs(feed.created_at), value }];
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
}

function addMissedDay(almanac: AlmanacWithMetadata, day: string): void {
    initializeMetadata(almanac);
    const metadata = almanac._metadata!;

    // Add to missed days if not already present
    if (!metadata.missedDays.includes(day)) {
        metadata.missedDays.push(day);
        metadata.missedDays.sort(); // Keep sorted for easier reading
    }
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

    console.log(`Recorded missed day ${day} for sensor ${sensor.key} due to error:`, error.message);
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
    const year = dayjs(temperatureDay.day).year().toString();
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

        const season = getSeason(dayjs(temperatureDay.day));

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
    // Convert to UTC before writing to JSON
    return { date: tr.date.utc().format('YYYY-MM-DD HH:mm:ss[Z]'), value: tr.value };
}

function dayjsToStr(d: Dayjs) {
    return `${d.utc().format('YYYY-MM-DD HH:mm:ss[Z]')} UTC=${d.toISOString()}`;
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
        } else if (isBefore(tempReading.date, dayjs(last(seq).date))) {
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
        } else if (isAfter(tempReading.date, dayjs(last(seq).date))) {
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
        return new Date(a.date.toDate()).getTime() - new Date(b.date.toDate()).getTime();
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
    return a.date.toDate().getTime() - b.date.toDate().getTime();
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
    // TODO: Pacific is [utc - 7], but this will be an hour off during daylight

    // 6am Pacific
    // const DAY_START = dayjs(`${td.day} 13:00:00-00:00Z`);
    const DAY_START: Dayjs = dayjs.tz(`${td.day} 06:00:00`, TIMEZONE);

    // DEBUG LOGGING TO REMOVE
    // console.log(`DAY_START IS`, dayjsToStr(DAY_START));
    // 6pm Pacific
    const DAY_END = DAY_START.add(12, 'hour');
    const PREV_DAY_END = DAY_END.subtract(1, 'day');
    const NEXT_DAY_START = DAY_START.add(1, 'day');
    const SUMMER_SPLIT: Dayjs = dayjs.tz(`${td.day.split('-')[0]}-07-01`, TIMEZONE);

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
            // console.log(
            //     `DAYTIME READING`,
            //     toReading(r),
            //     `isAfter`,
            //     dayjsToStr(DAY_START),
            //     `isBefore`,
            //     dayjsToStr(DAY_END)
            // );
            daytimeReadings.push(r);
        } else if (
            (isAfter(r.date, DAY_END) && isBefore(r.date, NEXT_DAY_START)) ||
            (isBefore(r.date, DAY_START) && isAfter(r.date, PREV_DAY_END))
        ) {
            // DEBUG LOGGING TO REMOVE
            // const a = isAfter(r.date, DAY_END) && isBefore(r.date, NEXT_DAY_START);
            // const b = isBefore(r.date, DAY_START) && isAfter(r.date, PREV_DAY_END);
            // if (r.value === 0.3125) {
            //     console.log(
            //         `NIGHTTIME READING`,
            //         dayjsToStr(r.date),
            //         `isAfter`,
            //         dayjsToStr(DAY_END),
            //         isAfter(r.date, DAY_END),
            //         `isBefore`,
            //         dayjsToStr(DAY_START),
            //         isBefore(r.date, DAY_START),
            //         'conditions',
            //         a,
            //         b
            //     );
            // }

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
function getSeason(origDate: Dayjs): Season {
    // Normalize incoming date's year to the season boundaries year
    const d = origDate.set('year', 2021);
    const MARCH_EQUINOX: Dayjs = dayjs('2021-03-20 9:37:00-00:00Z');
    const JUNE_SOLSTICE: Dayjs = dayjs('2021-06-21 3:32:00-00:00Z');
    const SEPT_EQUINOX: Dayjs = dayjs('2021-09-22 19:21:00-00:00Z');
    const DEC_SOLSTICE: Dayjs = dayjs('2021-12-21 15:59:00-00:00Z');
    const NEXT_MARCH_EQUINOX: Dayjs = dayjs('2022-03-20 9:37:00-00:00Z');
    const PREV_DEC_SOLSTICE: Dayjs = dayjs('2020-12-21 15:59:00-00:00Z');

    if (isAfter(d, MARCH_EQUINOX.subtract(1, 'second')) && isBefore(d, JUNE_SOLSTICE)) return 'Spring';
    else if (isAfter(d, JUNE_SOLSTICE.subtract(1, 'second')) && isBefore(d, SEPT_EQUINOX)) return 'Summer';
    else if (isAfter(d, SEPT_EQUINOX.subtract(1, 'second')) && isBefore(d, DEC_SOLSTICE)) return 'Fall';
    else if (
        (isAfter(d, DEC_SOLSTICE.subtract(1, 'second')) && isBefore(d, NEXT_MARCH_EQUINOX)) ||
        (isAfter(d, PREV_DEC_SOLSTICE.subtract(1, 'second')) && isBefore(d, MARCH_EQUINOX))
    )
        return 'Winter';
    else {
        console.log(`Warning: getSeason(${d}) could not be categorized in a season`);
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

/**
 * Finds the nearest reading to a given time, useful for finding say mindnight and noon readings
 */
// const MIDNIGHT = dayjs('2001-01-01 00:00-07:00Z');
const MIDNIGHT = dayjs.tz(`2001-01-01 00:00`, TIMEZONE);
// const NOON = dayjs('2001-01-01 12:00-07:00Z');
const NOON = dayjs.tz('2001-01-01 12:00', TIMEZONE);
export function findNearestReadingToTime(findDate: Dayjs, readings: TemperatureReading[]): TemperatureReading {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const timeOfDayMs = (d: Dayjs) => {
        const inSensorTz = d.tz(TIMEZONE);
        return (
            ((inSensorTz.hour() * 60 + inSensorTz.minute()) * 60 + inSensorTz.second()) * 1000 +
            inSensorTz.millisecond()
        );
    };
    const circularClockDiffMs = (a: number, b: number) => {
        const direct = Math.abs(a - b);
        return Math.min(direct, DAY_MS - direct);
    };

    const desiredTimeMs = timeOfDayMs(findDate);
    let closest = readings[0];
    let closestDiffMs = circularClockDiffMs(timeOfDayMs(closest.date), desiredTimeMs);

    for (const r of readings.slice(1)) {
        const currentDiffMs = circularClockDiffMs(timeOfDayMs(r.date), desiredTimeMs);
        if (currentDiffMs < closestDiffMs) {
            closest = r;
            closestDiffMs = currentDiffMs;
        }
    }
    // console.log(`findNearestReadingToTime(findDate: ${dayjsToStr(findDate)} ...)`);
    return closest;
}
