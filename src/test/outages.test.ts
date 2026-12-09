import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import {
    applyFieldResponseToAlmanac,
    getMissedDaysForSensor,
    getOutageDaysForSensor,
    markMissedDayAsOutage,
    markSensorOutageDays,
} from '../almanac';
import { loadArchivedDay, saveArchivedDay } from '../archive-storage';
import { daysFromEpochHours } from '../days';
import { ArchiveMissingError, FetchError, NoDataError } from '../errors';
import {
    EntryIdLoader,
    classifyMissedDay,
    classifyMissedDays,
    defaultSettleDeps,
    settleAgedMissedDays,
} from '../outages';
import { LakeWaterSensorConfig, OutdoorAirSensorConfig, getSensorConfig } from '../sensor-config';
import { FieldResponse, fetchThingSpeakDay } from '../thingspeak-sensor-api';
import { AlmanacWithMetadata, LakeWaterAlmanacFile } from '../types';

/** Loader over a fixed map: day -> entry_ids, missing key = no zip. */
function loaderFrom(days: Record<string, number[]>): EntryIdLoader {
    return async (day) => days[day];
}

function range(first: number, last: number): number[] {
    return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

const OPTIONS = { firstDay: '2021-01-01', endDay: '2021-02-01' };

describe('classifyMissedDay', () => {
    test('consecutive entry_ids across an unarchived day mean an outage', async () => {
        const load = loaderFrom({ '2021-01-09': range(100, 150), '2021-01-11': range(151, 200) });
        const result = await classifyMissedDay('2021-01-10', load, OPTIONS);
        assert.equal(result.kind, 'outage');
        assert.deepEqual(result.kind === 'outage' && [result.before, result.after], [
            { day: '2021-01-09', entryId: 150 },
            { day: '2021-01-11', entryId: 151 },
        ]);
    });

    test('missing entry_ids mean an archive gap, with the count', async () => {
        const load = loaderFrom({ '2021-01-09': range(100, 150), '2021-01-11': range(300, 320) });
        const result = await classifyMissedDay('2021-01-10', load, OPTIONS);
        assert.equal(result.kind, 'archive-gap');
        assert.equal(result.kind === 'archive-gap' && result.missingEntries, 149);
    });

    test('searches past neighbouring days that are empty or not archived', async () => {
        const load = loaderFrom({
            '2021-01-05': range(1, 10),
            '2021-01-06': [], // archived empty response
            // 2021-01-07, 2021-01-09: no zip
            '2021-01-10': range(11, 20),
        });
        const results = await classifyMissedDays(['2021-01-07', '2021-01-08', '2021-01-09'], load, OPTIONS);
        assert.deepEqual(
            results.map((result) => result.kind),
            ['outage', 'outage', 'outage']
        );
    });

    test("the missed day's own blank entries count as archived", async () => {
        const load = loaderFrom({
            '2021-01-09': range(1, 10),
            '2021-01-10': range(11, 160), // entries with every field blank
            '2021-01-11': range(161, 170),
        });
        assert.equal((await classifyMissedDay('2021-01-10', load, OPTIONS)).kind, 'outage');

        const partial = loaderFrom({
            ...{ '2021-01-09': range(1, 10) },
            '2021-01-10': range(11, 100),
            '2021-01-11': range(161, 170),
        });
        const result = await classifyMissedDay('2021-01-10', partial, OPTIONS);
        assert.equal(result.kind === 'archive-gap' && result.missingEntries, 60);
    });

    test('undetermined without archived entries on both sides', async () => {
        const load = loaderFrom({ '2021-01-09': range(1, 10) });
        const after = await classifyMissedDay('2021-01-10', load, OPTIONS);
        assert.equal(after.kind, 'unknown');

        // The forward search stops at endDay (today), and the backward one at the first record.
        const before = await classifyMissedDay('2021-01-01', loaderFrom({ '2021-01-02': [5] }), OPTIONS);
        assert.equal(before.kind, 'unknown');
        const capped = await classifyMissedDay(
            '2021-01-30',
            loaderFrom({ '2021-01-29': [1], '2021-02-01': [2] }),
            OPTIONS
        );
        assert.equal(capped.kind, 'unknown');
    });
});

describe('outage metadata', () => {
    test('markMissedDayAsOutage moves a day; success and later failures treat it correctly', async () => {
        const almanac: AlmanacWithMetadata = {
            _metadata: { missedDays: ['2025-07-01', '2025-07-05'], processedRanges: [] },
        };
        assert.equal(markMissedDayAsOutage(almanac, '2025-07-01'), true);
        assert.equal(markMissedDayAsOutage(almanac, '2025-07-02'), false, 'only missed days move');
        assert.deepEqual(almanac._metadata!.missedDays, ['2025-07-05']);
        assert.deepEqual(almanac._metadata!.outageDays, ['2025-07-01']);

        // A re-fetch that still has no valid readings keeps the day an outage.
        const fixture: FieldResponse = JSON.parse(await readFile('src/test/res/response-2025-07-01.json', 'utf8'));
        const blank: FieldResponse = { ...fixture, feeds: fixture.feeds.map((feed) => ({ ...feed, field2: '' })) };
        assert.equal(applyFieldResponseToAlmanac(almanac, blank, '2025-07-01', 'field2').status, 'missed');
        assert.deepEqual(almanac._metadata!.missedDays, ['2025-07-05']);
        assert.deepEqual(almanac._metadata!.outageDays, ['2025-07-01']);

        // One that finds data clears it.
        assert.equal(applyFieldResponseToAlmanac(almanac, fixture, '2025-07-01', 'field2').status, 'updated');
        assert.equal(almanac._metadata!.outageDays, undefined);
    });
});

describe('error routing', () => {
    let dir: string;
    const realFetch = globalThis.fetch;
    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'outages-'));
    });
    afterEach(async () => {
        globalThis.fetch = realFetch;
        await rm(dir, { recursive: true, force: true });
    });

    const config = { channelId: '581842', earliestRecord: '2018-10-06' };

    test('fetchThingSpeakDay: HTTP and network failures are FetchError, an empty feed is NoDataError', async () => {
        globalThis.fetch = async () => new Response('busy', { status: 503, statusText: 'Service Unavailable' });
        await assert.rejects(fetchThingSpeakDay('2026-01-01', config), (error) => {
            return error instanceof FetchError && error.status === 503;
        });

        globalThis.fetch = async () => {
            throw new TypeError('fetch failed');
        };
        await assert.rejects(fetchThingSpeakDay('2026-01-01', config), FetchError);

        const empty = { channel: { id: 581842 }, feeds: [] };
        globalThis.fetch = async () => new Response(JSON.stringify(empty), { status: 200 });
        await assert.rejects(fetchThingSpeakDay('2026-01-01', config), (error) => {
            return error instanceof NoDataError && error.response?.json.feeds.length === 0;
        });
    });

    test('loadArchivedDay: no zip is ArchiveMissingError, an archived empty response is NoDataError', async () => {
        const sensor: OutdoorAirSensorConfig = {
            ...(getSensorConfig('outdoor-air') as OutdoorAirSensorConfig),
            archiveRoot: dir,
        };
        await assert.rejects(loadArchivedDay(sensor, '2026-01-01'), ArchiveMissingError);

        const fixture: FieldResponse = JSON.parse(await readFile('src/test/res/response-2025-07-01.json', 'utf8'));
        await saveArchivedDay(sensor, { json: { ...fixture, feeds: [] }, day: '2026-01-01' });
        await assert.rejects(loadArchivedDay(sensor, '2026-01-01'), NoDataError);

        await saveArchivedDay(sensor, { json: fixture, day: '2026-01-02' });
        assert.equal((await loadArchivedDay(sensor, '2026-01-02')).json.feeds.length, fixture.feeds.length);
    });
});

describe('settleAgedMissedDays', () => {
    let dir: string;
    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'settle-'));
    });
    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    test('only days past the catch-up window are classified; outages move, gaps stay missed', async () => {
        const sensor: OutdoorAirSensorConfig = {
            ...(getSensorConfig('outdoor-air') as OutdoorAirSensorConfig),
            outputPath: join(dir, 'almanac.json'),
        };
        await writeFile(
            sensor.outputPath,
            JSON.stringify({
                _metadata: { missedDays: ['2026-11-10', '2026-11-20', '2026-12-05'], processedRanges: [] },
            })
        );
        const ids: Record<string, number[]> = {
            '2026-11-09': [10],
            '2026-11-11': [11], // 11-10: consecutive -> outage
            '2026-11-19': [20],
            '2026-11-21': [30], // 11-20: 9 missing -> archive gap
            '2026-12-04': [40],
            '2026-12-06': [41], // 12-05: in the window, left alone
        };
        // 2026-12-09 morning UTC is still 2026-12-08 in Vancouver; window is 12-01..12-07.
        const result = await settleAgedMissedDays(sensor, new Date('2026-12-09T05:17:00Z'), 7, {
            ...defaultSettleDeps,
            loader: () => loaderFrom(ids),
        });

        assert.deepEqual(result.outages, ['2026-11-10']);
        assert.deepEqual(
            result.stillMissed.map((missed) => [missed.day, missed.kind]),
            [['2026-11-20', 'archive-gap']]
        );
        const almanac: AlmanacWithMetadata = JSON.parse(await readFile(sensor.outputPath, 'utf8'));
        assert.deepEqual(almanac._metadata!.missedDays, ['2026-11-20', '2026-12-05']);
        assert.deepEqual(almanac._metadata!.outageDays, ['2026-11-10']);
    });

    test('lake-water: outages move in each metric that has the day missed', async () => {
        const sensor: LakeWaterSensorConfig = {
            ...(getSensorConfig('lake-water') as LakeWaterSensorConfig),
            outputPath: join(dir, 'lake-water.json'),
        };
        const file: LakeWaterAlmanacFile = {
            deepWater: { _metadata: { missedDays: ['2026-10-01'], processedRanges: [] } },
            lakeAir: { _metadata: { missedDays: ['2026-10-01'], processedRanges: [] } },
            surfaceWater: { _metadata: { missedDays: ['2026-10-01', '2026-10-02'], processedRanges: [] } },
        };
        await writeFile(sensor.outputPath, JSON.stringify(file));

        assert.deepEqual(await getMissedDaysForSensor(sensor), ['2026-10-01', '2026-10-02']);
        assert.deepEqual(await markSensorOutageDays(sensor, ['2026-10-01', '2026-10-02']), [
            '2026-10-01',
            '2026-10-02',
        ]);

        const written: LakeWaterAlmanacFile = JSON.parse(await readFile(sensor.outputPath, 'utf8'));
        assert.deepEqual(written.deepWater._metadata!.outageDays, ['2026-10-01']);
        assert.deepEqual(written.surfaceWater._metadata!.outageDays, ['2026-10-01', '2026-10-02']);
        assert.deepEqual(written.surfaceWater._metadata!.missedDays, []);
        // Only a day that is an outage in every metric counts as a channel outage.
        assert.deepEqual(await getOutageDaysForSensor(sensor), ['2026-10-01']);
        assert.deepEqual(await getMissedDaysForSensor(sensor), [], 'retry-missed-days skips outages');
    });
});

describe('daysFromEpochHours', () => {
    test('buckets UTC hours into Vancouver days, not UTC dates', () => {
        const hour = (iso: string) => Temporal.Instant.from(iso).epochMilliseconds / 3_600_000;
        // 06:00Z is the previous Vancouver evening both in PDT (UTC-7) and after the 2026-11-01
        // switch to permanent UTC-7; 07:00Z is that day's midnight.
        assert.deepEqual(
            [...daysFromEpochHours([hour('2026-07-01T06:00:00Z'), hour('2026-12-09T06:00:00Z')])],
            ['2026-06-30', '2026-12-08']
        );
        assert.deepEqual([...daysFromEpochHours([hour('2026-12-09T07:00:00Z')])], ['2026-12-09']);
        // Winter before the switch was PST (UTC-8).
        assert.deepEqual([...daysFromEpochHours([hour('2025-12-09T07:00:00Z')])], ['2025-12-08']);
    });
});
