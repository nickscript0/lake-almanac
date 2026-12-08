import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'fs/promises';

import { applyFieldResponseToAlmanac, isDayProcessed } from '../almanac';
import { addDayToRanges, legacyProcessedRanges } from '../processed-days';
import { FieldResponse } from '../thingspeak-sensor-api';
import { AlmanacWithMetadata } from '../types';

async function readResJson<T>(filename: string): Promise<T> {
    return JSON.parse(await readFile(`src/test/res/${filename}`, 'utf8'));
}

describe('processed day ranges', () => {
    test('addDayToRanges merges adjacent and keeps gaps', () => {
        let ranges = addDayToRanges([], '2026-01-05');
        ranges = addDayToRanges(ranges, '2026-01-07');
        assert.deepEqual(ranges, [
            ['2026-01-05', '2026-01-05'],
            ['2026-01-07', '2026-01-07'],
        ]);
        ranges = addDayToRanges(ranges, '2026-01-06');
        assert.deepEqual(ranges, [['2026-01-05', '2026-01-07']]);
        ranges = addDayToRanges(ranges, '2026-01-01');
        ranges = addDayToRanges(ranges, '2026-01-06'); // already present
        assert.deepEqual(ranges, [
            ['2026-01-01', '2026-01-01'],
            ['2026-01-05', '2026-01-07'],
        ]);
        // across a month boundary
        assert.deepEqual(addDayToRanges([['2026-01-25', '2026-01-31']], '2026-02-01'), [['2026-01-25', '2026-02-01']]);
    });

    test('legacy migration: [startDate, endDate] minus missedDays', () => {
        assert.deepEqual(
            legacyProcessedRanges({
                startDate: '2026-01-01',
                endDate: '2026-01-10',
                missedDays: ['2025-12-01', '2026-01-01', '2026-01-04', '2026-01-05', '2026-01-10'],
            }),
            [
                ['2026-01-02', '2026-01-03'],
                ['2026-01-06', '2026-01-09'],
            ]
        );
        assert.deepEqual(legacyProcessedRanges({ missedDays: [] }), []);
    });

    test('legacy metadata still reads as before (migrated range is processed, missed days are not)', () => {
        const metadata = { startDate: '2026-01-01', endDate: '2026-01-10', missedDays: ['2026-01-04'] };
        assert.equal(isDayProcessed('2026-01-03', metadata), true);
        assert.equal(isDayProcessed('2026-01-04', metadata), false);
        assert.equal(isDayProcessed('2026-01-11', metadata), false);
    });
});

describe('gap inside the start/end range', () => {
    test('a dropped day is not treated as processed once a later day widens endDate', async () => {
        const fr = await readResJson<FieldResponse>('response-2025-07-01.json');
        const almanac: AlmanacWithMetadata = {};

        assert.equal(applyFieldResponseToAlmanac(almanac, fr, '2025-07-01', 'field2').status, 'updated');
        // 2025-07-02's scheduled run never happened.
        assert.equal(applyFieldResponseToAlmanac(almanac, fr, '2025-07-03', 'field2').status, 'updated');

        assert.equal(almanac._metadata!.startDate, '2025-07-01');
        assert.equal(almanac._metadata!.endDate, '2025-07-03');
        assert.deepEqual(almanac._metadata!.missedDays, []);
        assert.equal(isDayProcessed('2025-07-02', almanac._metadata), false);

        // A later run without --force picks it up instead of skipping it.
        const fr2 = await readResJson<FieldResponse>('response-2025-07-02.json');
        assert.equal(applyFieldResponseToAlmanac(almanac, fr2, '2025-07-02', 'field2').status, 'updated');
        assert.deepEqual(almanac._metadata!.processedRanges, [['2025-07-01', '2025-07-03']]);
        assert.equal(applyFieldResponseToAlmanac(almanac, fr2, '2025-07-02', 'field2').status, 'skipped');
    });

    test('legacy file is migrated before new days are added, so its gaps stay frozen', async () => {
        const fr = await readResJson<FieldResponse>('response-2025-07-01.json');
        const almanac: AlmanacWithMetadata = {
            _metadata: { startDate: '2025-06-01', endDate: '2025-06-30', missedDays: ['2025-06-10'] },
        };
        applyFieldResponseToAlmanac(almanac, fr, '2025-07-02', 'field2');
        assert.deepEqual(almanac._metadata!.processedRanges, [
            ['2025-06-01', '2025-06-09'],
            ['2025-06-11', '2025-06-30'],
            ['2025-07-02', '2025-07-02'],
        ]);
        assert.equal(isDayProcessed('2025-07-01', almanac._metadata), false);
        assert.equal(isDayProcessed('2025-06-10', almanac._metadata), false);
    });

    test('a missed (empty) day is not marked processed', () => {
        const almanac: AlmanacWithMetadata = {};
        const empty = { channel: {}, feeds: [] } as unknown as FieldResponse;
        assert.equal(applyFieldResponseToAlmanac(almanac, empty, '2025-07-02', 'field2').status, 'missed');
        assert.deepEqual(almanac._metadata!.missedDays, ['2025-07-02']);
        assert.equal(isDayProcessed('2025-07-02', almanac._metadata), false);
    });
});
