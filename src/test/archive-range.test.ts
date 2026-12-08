import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CATCH_UP_DAYS, addDays, defaultArchiveRange, isValidDayString, listDays } from '../days';

/** [UTC instant, expected exclusive end (today's Vancouver date)] */
type Case = [string, string];

function assertCases(cases: Case[]) {
    for (const [instant, expectedEnd] of cases) {
        const range = defaultArchiveRange(new Date(instant));
        assert.equal(range.end, expectedEnd, `end for ${instant}`);
        assert.equal(range.start, addDays(expectedEnd, -DEFAULT_CATCH_UP_DAYS), `start for ${instant}`);
        const days = listDays(range.start, range.end);
        assert.equal(days.length, DEFAULT_CATCH_UP_DAYS, `day count for ${instant}`);
        // The newest day processed is always yesterday in Vancouver, i.e. a complete day.
        assert.equal(days[days.length - 1], addDays(expectedEnd, -1), `last day for ${instant}`);
    }
}

describe('defaultArchiveRange', () => {
    test('PST (UTC-8): Vancouver midnight is 08:00 UTC', () => {
        assertCases([
            ['2026-01-15T00:00:00Z', '2026-01-14'],
            ['2026-01-15T05:17:00Z', '2026-01-14'], // scheduled cron time
            ['2026-01-15T07:59:00Z', '2026-01-14'],
            ['2026-01-15T08:00:00Z', '2026-01-15'],
        ]);
    });

    test('PDT (UTC-7): Vancouver midnight is 07:00 UTC', () => {
        assertCases([
            ['2026-07-15T00:00:00Z', '2026-07-14'],
            ['2026-07-15T05:17:00Z', '2026-07-14'],
            ['2026-07-15T07:59:00Z', '2026-07-15'],
            ['2026-07-15T08:00:00Z', '2026-07-15'],
        ]);
    });

    // DST cases use 2025: every tzdata agrees on them. (tzdata 2026a puts BC on permanent UTC-7
    // from 2026-11-01, so there is no 2026 fall-back on an up-to-date runner.)
    test('day after spring-forward (2025-03-09) is PDT', () => {
        assertCases([
            ['2025-03-10T00:00:00Z', '2025-03-09'],
            ['2025-03-10T05:17:00Z', '2025-03-09'],
            ['2025-03-10T07:59:00Z', '2025-03-10'],
            ['2025-03-10T08:00:00Z', '2025-03-10'],
        ]);
        // At 05:17 UTC it is still 03-09 in Vancouver, so the 23-hour day is not yet complete.
        const spring = defaultArchiveRange(new Date('2025-03-10T05:17:00Z'));
        assert.deepEqual(listDays(spring.start, spring.end), [
            '2025-03-02',
            '2025-03-03',
            '2025-03-04',
            '2025-03-05',
            '2025-03-06',
            '2025-03-07',
            '2025-03-08',
        ]);
    });

    test('day after fall-back (2025-11-02) is PST', () => {
        assertCases([
            ['2025-11-03T00:00:00Z', '2025-11-02'],
            ['2025-11-03T05:17:00Z', '2025-11-02'],
            ['2025-11-03T07:59:00Z', '2025-11-02'],
            ['2025-11-03T08:00:00Z', '2025-11-03'],
        ]);
        // At 05:17 UTC it is still 11-02 in Vancouver, so the 25-hour day is not yet complete.
        const fall = defaultArchiveRange(new Date('2025-11-03T05:17:00Z'));
        assert.deepEqual(listDays(fall.start, fall.end), [
            '2025-10-26',
            '2025-10-27',
            '2025-10-28',
            '2025-10-29',
            '2025-10-30',
            '2025-10-31',
            '2025-11-01',
        ]);
    });

    test('agrees with Intl for whatever offset the installed tzdata uses', () => {
        const vancouverDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Vancouver' });
        for (let h = 0; h < 72; h++) {
            const now = new Date(Date.UTC(2026, 10, 1, 0, 30) + h * 3600_000); // 2026-11-01..03
            assert.equal(defaultArchiveRange(now).end, vancouverDate.format(now), now.toISOString());
        }
    });

    test('does not depend on the machine time zone', () => {
        const original = process.env.TZ;
        try {
            const results = ['UTC', 'Asia/Tokyo', 'America/Vancouver', 'Pacific/Kiritimati'].map((tz) => {
                process.env.TZ = tz;
                return defaultArchiveRange(new Date('2026-01-15T05:17:00Z'));
            });
            for (const r of results) assert.deepEqual(r, { start: '2026-01-07', end: '2026-01-14' });
        } finally {
            if (original === undefined) delete process.env.TZ;
            else process.env.TZ = original;
        }
    });

    test('respects the catch-up day count', () => {
        assert.deepEqual(defaultArchiveRange(new Date('2026-01-15T05:17:00Z'), 1), {
            start: '2026-01-13',
            end: '2026-01-14',
        });
        assert.deepEqual(defaultArchiveRange(new Date('2026-01-15T05:17:00Z'), 30).start, '2025-12-15');
        assert.throws(() => defaultArchiveRange(new Date(), 0));
        assert.throws(() => defaultArchiveRange(new Date(), 1.5));
    });
});

describe('day helpers', () => {
    test('listDays is end-exclusive and crosses month/year boundaries', () => {
        assert.deepEqual(listDays('2025-12-30', '2026-01-02'), ['2025-12-30', '2025-12-31', '2026-01-01']);
        assert.deepEqual(listDays('2026-01-01', '2026-01-01'), []);
    });

    test('isValidDayString', () => {
        assert.equal(isValidDayString('2026-11-30'), true);
        assert.equal(isValidDayString('2026-02-30'), false);
        assert.equal(isValidDayString('2026-1-3'), false);
        assert.equal(isValidDayString('yesterday'), false);
    });
});
