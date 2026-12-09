import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
    SensorGapResult,
    backfillCommand,
    formatDayRanges,
    formatGapReport,
    groupDayRanges,
    isFailure,
} from '../db-gap-report';

const outdoor: SensorGapResult = {
    sensor: 'outdoor-air',
    start: '2018-10-06',
    end: '2026-12-08',
    latestDate: '2026-12-08',
    databaseOnly: ['2025-12-29', '2026-03-07', '2026-03-08', '2026-03-09'],
    alsoMissedInAlmanac: ['2026-12-07'],
    outageDates: ['2021-09-23', '2021-09-24'],
};
const lake: SensorGapResult = {
    sensor: 'lake-water',
    start: '2026-05-03',
    end: '2026-12-08',
    latestDate: '2026-12-08',
    databaseOnly: [],
    alsoMissedInAlmanac: [],
    outageDates: ['2026-09-30'],
};

describe('db gap report', () => {
    test('groupDayRanges merges consecutive days, across month ends', () => {
        assert.deepEqual(groupDayRanges(['2021-10-01', '2021-09-30', '2021-10-03', '2021-09-29']), [
            ['2021-09-29', '2021-10-01'],
            ['2021-10-03', '2021-10-03'],
        ]);
        assert.deepEqual(groupDayRanges([]), []);
    });

    test('formatDayRanges counts days in a run and caps the list', () => {
        assert.deepEqual(formatDayRanges(['2021-09-23', '2021-09-24', '2021-09-25', '2021-10-05']), [
            '  2021-09-23 … 2021-09-25 (3 days)',
            '  2021-10-05',
        ]);
        const days = ['2021-01-01', '2021-01-03', '2021-01-05'];
        assert.deepEqual(formatDayRanges(days, 2), [
            '  2021-01-01',
            '  2021-01-03',
            '  … and 1 more (use --list-missing to see all)',
        ]);
    });

    test('backfillCommand uses -s/-e for one run and -d otherwise', () => {
        assert.equal(
            backfillCommand('outdoor-air', ['2026-03-07', '2026-03-08']),
            'npm run backfill-database -- --sensor outdoor-air -s 2026-03-07 -e 2026-03-08'
        );
        assert.equal(
            backfillCommand('outdoor-air', ['2026-03-07', '2025-12-29']),
            'npm run backfill-database -- --sensor outdoor-air -d 2025-12-29,2026-03-07'
        );
        assert.equal(
            backfillCommand('outdoor-air', ['2026-03-07']),
            'npm run backfill-database -- --sensor outdoor-air -d 2026-03-07'
        );
    });

    test('only database-only gaps or an empty channel fail CI', () => {
        assert.equal(isFailure(outdoor), true);
        assert.equal(isFailure(lake), false);
        assert.equal(isFailure({ ...outdoor, databaseOnly: [] }), false, 'almanac-missed days alone do not fail');
        assert.equal(isFailure({ ...lake, latestDate: null }), true);
    });

    test('report: summary lines first, then gaps grouped by cause', () => {
        assert.deepEqual(formatGapReport([outdoor, lake]), [
            'Database gap check (America/Vancouver days, through 2026-12-08)',
            '',
            'outdoor-air  ✗ 5 days missing       since 2018-10-06   latest 2026-12-08   2 outage days excluded',
            'lake-water   ✓ complete             since 2026-05-03   latest 2026-12-08   1 outage day excluded',
            '',
            'outdoor-air: in the almanac but not the database (4). Backfill them from the archive:',
            '  2025-12-29',
            '  2026-03-07 … 2026-03-09 (3 days)',
            '  npm run backfill-database -- --sensor outdoor-air -d 2025-12-29,2026-03-07,2026-03-08,2026-03-09',
            '',
            'outdoor-air: missing from the almanac too (1). The daily run retries these; ' +
                'run npm run classify-missed-days for older ones:',
            '  2026-12-07',
        ]);
    });
});
