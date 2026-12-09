import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { ArchiveDeps, ArchiveOptions, archiveDays, defaultArchiveDeps } from '../archive-runner';
import { applyFieldResponseToAlmanac } from '../almanac';
import { defaultArchiveRange, listDays } from '../days';
import { LakeWaterSensorConfig, OutdoorAirSensorConfig, getSensorConfig } from '../sensor-config';
import { DayResponse, FieldResponse } from '../thingspeak-sensor-api';
import { AlmanacWithMetadata, LakeWaterAlmanacFile } from '../types';
import { FetchError, NoDataError } from '../errors';

const DAILY: ArchiveOptions = { saveResponses: true, useLocalArchive: false, force: false };

let dir: string;
let fixture: FieldResponse;

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'archive-runner-'));
    fixture = JSON.parse(await readFile('src/test/res/response-2025-07-01.json', 'utf8'));
});
afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
});

function outdoorSensor(): OutdoorAirSensorConfig {
    return { ...(getSensorConfig('outdoor-air') as OutdoorAirSensorConfig), outputPath: join(dir, 'almanac.json') };
}

/**
 * Real "already processed?" check against the file on disk; fake fetch/archive; processing applies
 * the fixture to the almanac file (no database).
 */
function fakeDeps() {
    const fetched: string[] = [];
    const saved: string[] = [];
    const deps: ArchiveDeps = {
        isSensorDayProcessed: defaultArchiveDeps.isSensorDayProcessed,
        isSensorDaySettled: defaultArchiveDeps.isSensorDaySettled,
        fetchDay: async (sensor, day) => {
            fetched.push(`${sensor.key} ${day}`);
            return { json: fixture, day };
        },
        loadArchivedDay: async () => {
            throw new Error('not used');
        },
        saveArchivedDay: async (sensor, response: DayResponse) => {
            saved.push(`${sensor.key} ${response.day}`);
        },
        processSensorDay: async (sensor, response, force) => {
            const almanac: AlmanacWithMetadata = JSON.parse(
                await readFile(sensor.outputPath, 'utf8').catch(() => '{}')
            );
            applyFieldResponseToAlmanac(almanac, response.json, response.day, sensor.metrics[0].field, force);
            await writeFile(sensor.outputPath, JSON.stringify(almanac));
        },
        processSensorDayFailure: async () => {
            throw new Error('not expected');
        },
    };
    return { deps, fetched, saved };
}

describe('archiveDays', () => {
    test('processed days are skipped without a fetch or archive write', async () => {
        const sensor = outdoorSensor();
        await writeFile(
            sensor.outputPath,
            JSON.stringify({
                _metadata: {
                    startDate: '2026-01-01',
                    endDate: '2026-01-05',
                    missedDays: [],
                    processedRanges: [
                        ['2026-01-01', '2026-01-02'],
                        ['2026-01-04', '2026-01-05'],
                    ],
                },
            })
        );
        const { deps, fetched, saved } = fakeDeps();

        const summary = await archiveDays([sensor], listDays('2026-01-01', '2026-01-07'), DAILY, deps);

        assert.deepEqual(fetched, ['outdoor-air 2026-01-03', 'outdoor-air 2026-01-06']);
        assert.deepEqual(saved, fetched);
        assert.equal(summary.skipped.length, 4);
        assert.deepEqual(summary.attempted, fetched);
    });

    test('--force fetches processed days anyway', async () => {
        const sensor = outdoorSensor();
        await writeFile(
            sensor.outputPath,
            JSON.stringify({ _metadata: { missedDays: [], processedRanges: [['2026-01-01', '2026-01-02']] } })
        );
        const { deps, fetched } = fakeDeps();
        await archiveDays([sensor], ['2026-01-01', '2026-01-02'], { ...DAILY, force: true }, deps);
        assert.deepEqual(fetched, ['outdoor-air 2026-01-01', 'outdoor-air 2026-01-02']);
    });

    test('a dropped scheduled run self-heals on the next run', async () => {
        const sensor = outdoorSensor();
        const { deps, fetched } = fakeDeps();

        // Runs on Nov 29 and Dec 1 (late), then GitHub skips Dec 2: 2026-11-30 is never the target day.
        await archiveDays([sensor], ['2026-11-28'], DAILY, deps);
        await archiveDays([sensor], ['2026-11-29'], DAILY, deps);
        await archiveDays([sensor], ['2026-12-01'], DAILY, deps);
        fetched.length = 0;

        // Next scheduled run with the default window.
        const range = defaultArchiveRange(new Date('2026-12-03T05:17:00Z'));
        assert.deepEqual(range, { start: '2026-11-25', end: '2026-12-02' });
        await archiveDays([sensor], listDays(range.start, range.end), DAILY, deps);
        assert.deepEqual(fetched, [
            'outdoor-air 2026-11-25',
            'outdoor-air 2026-11-26',
            'outdoor-air 2026-11-27',
            'outdoor-air 2026-11-30',
        ]);

        // And the run after that has nothing to do.
        fetched.length = 0;
        await archiveDays([sensor], listDays(range.start, range.end), DAILY, deps);
        assert.deepEqual(fetched, []);
    });

    test('grouped sensor is only skipped when every metric has the day', async () => {
        const sensor: LakeWaterSensorConfig = {
            ...(getSensorConfig('lake-water') as LakeWaterSensorConfig),
            outputPath: join(dir, 'lake-water.json'),
        };
        const done: AlmanacWithMetadata['_metadata'] = {
            missedDays: [],
            processedRanges: [['2026-06-01', '2026-06-02']],
        };
        const file: LakeWaterAlmanacFile = {
            deepWater: { _metadata: done },
            lakeAir: { _metadata: done },
            surfaceWater: {
                _metadata: { missedDays: ['2026-06-02'], processedRanges: [['2026-06-01', '2026-06-01']] },
            },
        };
        await writeFile(sensor.outputPath, JSON.stringify(file));
        const { deps, fetched } = fakeDeps();
        deps.processSensorDay = async () => {};

        await archiveDays([sensor], ['2026-06-01', '2026-06-02'], DAILY, deps);
        assert.deepEqual(fetched, ['lake-water 2026-06-02']);
    });

    test('fetch failures are recorded as missed', async () => {
        const sensor = outdoorSensor();
        const { deps } = fakeDeps();
        const failures: string[] = [];
        deps.fetchDay = async () => {
            throw new Error('HTTP 500');
        };
        deps.processSensorDayFailure = async (_sensor, day) => {
            failures.push(day);
        };
        const summary = await archiveDays([sensor], ['2026-01-01'], DAILY, deps);
        assert.deepEqual(failures, ['2026-01-01']);
        assert.deepEqual(summary.failed, ['outdoor-air 2026-01-01']);
    });

    test('empty responses are archived and recorded as missed; fetch errors save nothing', async () => {
        const sensor = outdoorSensor();
        const { deps, saved } = fakeDeps();
        const failures: string[] = [];
        deps.fetchDay = async (_sensor, day) => {
            if (day === '2026-01-01') {
                const empty: FieldResponse = { ...fixture, feeds: [] };
                throw new NoDataError(day, 'No data feeds', { json: empty, day });
            }
            throw new FetchError(day, 'HTTP 503', 503);
        };
        deps.processSensorDayFailure = async (_sensor, day, error) => {
            failures.push(`${day} ${error.name}`);
        };

        await archiveDays([sensor], ['2026-01-01', '2026-01-02'], DAILY, deps);
        assert.deepEqual(saved, ['outdoor-air 2026-01-01']);
        assert.deepEqual(failures, ['2026-01-01 NoDataError', '2026-01-02 FetchError']);

        // Without --save-responses the empty response is not archived.
        saved.length = 0;
        await archiveDays([sensor], ['2026-01-01'], { ...DAILY, saveResponses: false }, deps);
        assert.deepEqual(saved, []);
    });

    test('catch-up runs skip outage days; an explicit range re-fetches them', async () => {
        const sensor = outdoorSensor();
        await writeFile(
            sensor.outputPath,
            JSON.stringify({
                _metadata: {
                    missedDays: [],
                    outageDays: ['2026-01-02'],
                    processedRanges: [['2026-01-01', '2026-01-01']],
                },
            })
        );
        const { deps, fetched } = fakeDeps();

        await archiveDays([sensor], ['2026-01-01', '2026-01-02'], { ...DAILY, skipOutageDays: true }, deps);
        assert.deepEqual(fetched, []);

        await archiveDays([sensor], ['2026-01-01', '2026-01-02'], DAILY, deps);
        assert.deepEqual(fetched, ['outdoor-air 2026-01-02']);
        const almanac: AlmanacWithMetadata = JSON.parse(await readFile(sensor.outputPath, 'utf8'));
        assert.equal(almanac._metadata?.outageDays, undefined, 'data for an outage day clears it');
        assert.deepEqual(almanac._metadata?.processedRanges, [['2026-01-01', '2026-01-02']]);
    });
});
