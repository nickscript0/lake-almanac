import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'fs/promises';

import { applyFieldResponseToAlmanac } from '../almanac';
import { FieldResponse } from '../thingspeak-sensor-api';
import { AlmanacWithMetadata, AlmanacYear, LakeWaterAlmanacFile } from '../types';

/** Equivalent of Jest's toBeCloseTo default (2 decimal digits). */
function assertCloseTo(actual: number | undefined, expected: number, digits = 2): void {
    assert.ok(actual !== undefined, `expected a number close to ${expected}, got undefined`);
    assert.ok(Math.abs(actual - expected) < 10 ** -digits / 2, `expected ${actual} to be close to ${expected}`);
}

async function readResJson<T>(filename: string): Promise<T> {
    return JSON.parse(await readFile(`src/test/res/${filename}`, 'utf8'));
}

function createEmptyLakeWaterAlmanacFile(): LakeWaterAlmanacFile {
    return {
        deepWater: {},
        lakeAir: {},
        surfaceWater: {},
    };
}

function getYearAverage(almanac: AlmanacWithMetadata, year: string): number | undefined {
    return (almanac[year] as AlmanacYear | undefined)?.Year.Average?.average;
}

describe('lake-water almanac processing', () => {
    it('should update deep water, lake air, and surface water within one grouped file', async () => {
        const response = await readResJson<FieldResponse>('response-lake-water-2026-05-09.json');
        const lakeWaterAlmanac = createEmptyLakeWaterAlmanacFile();

        const deepWaterResult = applyFieldResponseToAlmanac(
            lakeWaterAlmanac.deepWater,
            response,
            '2026-05-09',
            'field1'
        );
        const lakeAirResult = applyFieldResponseToAlmanac(lakeWaterAlmanac.lakeAir, response, '2026-05-09', 'field2');
        const surfaceWaterResult = applyFieldResponseToAlmanac(
            lakeWaterAlmanac.surfaceWater,
            response,
            '2026-05-09',
            'field3'
        );

        assert.equal(deepWaterResult.status, 'updated');
        assert.equal(lakeAirResult.status, 'updated');
        assert.equal(surfaceWaterResult.status, 'updated');

        assert.deepEqual(lakeWaterAlmanac.deepWater._metadata, {
            startDate: '2026-05-09',
            endDate: '2026-05-09',
            missedDays: [],
            processedRanges: [['2026-05-09', '2026-05-09']],
        });
        assert.deepEqual(lakeWaterAlmanac.lakeAir._metadata, {
            startDate: '2026-05-09',
            endDate: '2026-05-09',
            missedDays: [],
            processedRanges: [['2026-05-09', '2026-05-09']],
        });
        assert.deepEqual(lakeWaterAlmanac.surfaceWater._metadata, {
            startDate: '2026-05-09',
            endDate: '2026-05-09',
            missedDays: [],
            processedRanges: [['2026-05-09', '2026-05-09']],
        });

        assertCloseTo(getYearAverage(lakeWaterAlmanac.deepWater, '2026'), 13.1333333333);
        assertCloseTo(getYearAverage(lakeWaterAlmanac.lakeAir, '2026'), 9.5333333333);
        assertCloseTo(getYearAverage(lakeWaterAlmanac.surfaceWater, '2026'), 13.2);
    });

    it('should mark only the missing field as missed when a fetched day lacks one metric', async () => {
        const response = await readResJson<FieldResponse>('response-lake-water-missing-surface-2026-05-10.json');
        const lakeWaterAlmanac = createEmptyLakeWaterAlmanacFile();

        const deepWaterResult = applyFieldResponseToAlmanac(
            lakeWaterAlmanac.deepWater,
            response,
            '2026-05-10',
            'field1'
        );
        const lakeAirResult = applyFieldResponseToAlmanac(lakeWaterAlmanac.lakeAir, response, '2026-05-10', 'field2');
        const surfaceWaterResult = applyFieldResponseToAlmanac(
            lakeWaterAlmanac.surfaceWater,
            response,
            '2026-05-10',
            'field3'
        );

        assert.equal(deepWaterResult.status, 'updated');
        assert.equal(lakeAirResult.status, 'updated');
        assert.equal(surfaceWaterResult.status, 'missed');

        assert.deepEqual(lakeWaterAlmanac.deepWater._metadata?.missedDays, []);
        assert.deepEqual(lakeWaterAlmanac.lakeAir._metadata?.missedDays, []);
        assert.deepEqual(lakeWaterAlmanac.surfaceWater._metadata, {
            missedDays: ['2026-05-10'],
            processedRanges: [],
        });
    });
});
