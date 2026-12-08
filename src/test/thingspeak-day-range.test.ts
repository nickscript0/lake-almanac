import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { TIMEZONE, startOfDayInstant, thingSpeakDayRange } from '../days';
import { thingSpeakDayUrl } from '../thingspeak-sensor-api';

/** UTC offset of a zone at an instant, as '+HH:MM'/'-HH:MM', from the runtime's own tz data. */
function intlOffset(timeZone: string, instant: Date): string {
    const name = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
        .formatToParts(instant)
        .find((part) => part.type === 'timeZoneName')!.value;
    return name === 'GMT' ? '+00:00' : name.replace('GMT', '');
}

describe('time zone data', () => {
    // The day boundaries below depend on the runtime knowing that British Columbia moved to
    // permanent UTC-7 on 2026-11-01 (tzdata 2026a). Older tz data says -08:00 here; if this fails,
    // upgrade Node (or its ICU data) before running the archiver.
    test('America/Vancouver is -07:00 on 2026-12-01', () => {
        assert.equal(intlOffset('America/Vancouver', new Date('2026-12-01T12:00:00Z')), '-07:00');
    });
});

describe('thingSpeakDayRange', () => {
    test('winter after BC went permanent UTC-7: Vancouver midnight is 23:00 the previous day in LA', () => {
        assert.deepEqual(thingSpeakDayRange('2026-12-01'), {
            start: '2026-11-30 23:00:00',
            end: '2026-12-01 23:00:00',
        });
        // Day of the 2026 LA fall-back: Vancouver did not change, LA gained an hour.
        assert.deepEqual(thingSpeakDayRange('2026-11-01'), {
            start: '2026-11-01 00:00:00',
            end: '2026-11-01 23:00:00',
        });
        // New Year: the window starts on Dec 31 in LA.
        assert.deepEqual(thingSpeakDayRange('2027-01-01'), {
            start: '2026-12-31 23:00:00',
            end: '2027-01-01 23:00:00',
        });
    });

    test('summer and pre-2026 days are midnight to midnight, as before', () => {
        for (const day of ['2026-07-15', '2026-10-31', '2025-01-15', '2025-03-09', '2025-11-02', '2018-10-06']) {
            const next = startOfDayInstant(day).add(30, 'hour').tz(TIMEZONE).format('YYYY-MM-DD');
            assert.deepEqual(thingSpeakDayRange(day), { start: `${day} 00:00:00`, end: `${next} 00:00:00` }, day);
        }
    });

    test('every day from 2025 to 2027 starts at Vancouver midnight (checked against Intl)', () => {
        const vancouver = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Vancouver',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
        });
        let day = '2025-01-01';
        while (day < '2028-01-01') {
            const instant = startOfDayInstant(day).toDate();
            assert.equal(vancouver.format(instant), `${day}, 00:00`, day);
            day = startOfDayInstant(day).add(26, 'hour').tz(TIMEZONE).format('YYYY-MM-DD');
        }
    });

    test('URL keeps the Los Angeles timezone parameter', () => {
        assert.equal(
            thingSpeakDayUrl('2026-12-01', '581842'),
            'https://api.thingspeak.com/channels/581842/feed.json?start=2026-11-30%2023%3A00%3A00&end=2026-12-01%2023%3A00%3A00&timezone=America%2FLos_Angeles'
        );
    });
});
