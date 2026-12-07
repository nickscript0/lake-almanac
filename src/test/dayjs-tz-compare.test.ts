import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import dayjs, { Dayjs } from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';

dayjs.extend(utc);
dayjs.extend(timezone);

describe('dayjs timezone comparison tests', () => {
    test('Dayjs timezone comparison', () => {
        const d1 = '2021-01-02 17:07:54';
        const d2 = '2021-01-02 18:00:00';
        const tz = 'America/Vancouver';

        const dayjs1 = dayjs.tz(d1, tz);
        const dayjs2 = dayjs.tz(d2, tz);

        assert.equal(dayjs1.isBefore(dayjs2), true);
        assert.equal(dayjs1.isAfter(dayjs2), false);
        assert.equal(dayjs1.isSame(dayjs2), false);

        const diffMinutes = dayjs2.diff(dayjs1, 'minute');
        assert.ok(diffMinutes > 0);
        assert.equal(diffMinutes, 52); // Approximately 52 minutes difference
    });
});
