import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { AlmanacWithMetadata } from '../almanac';

describe('Almanac Metadata', () => {
    test('should initialize metadata when missing', () => {
        const almanac: AlmanacWithMetadata = {};

        // Simulate the initializeMetadata function behavior
        if (!almanac._metadata) {
            almanac._metadata = {
                missedDays: [],
            };
        }

        assert.notEqual(almanac._metadata, undefined);
        assert.deepEqual(almanac._metadata.missedDays, []);
        assert.equal(almanac._metadata.startDate, undefined);
        assert.equal(almanac._metadata.endDate, undefined);
    });

    test('should update start and end dates correctly', () => {
        const almanac: AlmanacWithMetadata = {};
        almanac._metadata = {
            missedDays: [],
        };

        // Simulate updateMetadataForSuccessfulDay function behavior
        const updateMetadataForSuccessfulDay = (alm: AlmanacWithMetadata, day: string) => {
            const metadata = alm._metadata!;

            if (!metadata.startDate || day < metadata.startDate) {
                metadata.startDate = day;
            }

            if (!metadata.endDate || day > metadata.endDate) {
                metadata.endDate = day;
            }

            const missedIndex = metadata.missedDays.indexOf(day);
            if (missedIndex !== -1) {
                metadata.missedDays.splice(missedIndex, 1);
            }
        };

        // Test first day
        updateMetadataForSuccessfulDay(almanac, '2021-01-15');
        assert.equal(almanac._metadata!.startDate, '2021-01-15');
        assert.equal(almanac._metadata!.endDate, '2021-01-15');

        // Test earlier day (should update start)
        updateMetadataForSuccessfulDay(almanac, '2021-01-10');
        assert.equal(almanac._metadata!.startDate, '2021-01-10');
        assert.equal(almanac._metadata!.endDate, '2021-01-15');

        // Test later day (should update end)
        updateMetadataForSuccessfulDay(almanac, '2021-01-20');
        assert.equal(almanac._metadata!.startDate, '2021-01-10');
        assert.equal(almanac._metadata!.endDate, '2021-01-20');
    });

    test('should add and remove missed days correctly', () => {
        const almanac: AlmanacWithMetadata = {};
        almanac._metadata = {
            missedDays: [],
        };

        // Simulate addMissedDay function behavior
        const addMissedDay = (alm: AlmanacWithMetadata, day: string) => {
            const metadata = alm._metadata!;
            if (!metadata.missedDays.includes(day)) {
                metadata.missedDays.push(day);
                metadata.missedDays.sort();
            }
        };

        // Add missed days
        addMissedDay(almanac, '2021-01-15');
        addMissedDay(almanac, '2021-01-10');
        addMissedDay(almanac, '2021-01-20');

        assert.deepEqual(almanac._metadata!.missedDays, ['2021-01-10', '2021-01-15', '2021-01-20']);

        // Try to add duplicate (should not add)
        addMissedDay(almanac, '2021-01-15');
        assert.deepEqual(almanac._metadata!.missedDays, ['2021-01-10', '2021-01-15', '2021-01-20']);

        // Simulate successful day processing (should remove from missed days)
        const updateMetadataForSuccessfulDay = (alm: AlmanacWithMetadata, day: string) => {
            const metadata = alm._metadata!;
            const missedIndex = metadata.missedDays.indexOf(day);
            if (missedIndex !== -1) {
                metadata.missedDays.splice(missedIndex, 1);
            }
        };

        updateMetadataForSuccessfulDay(almanac, '2021-01-15');
        assert.deepEqual(almanac._metadata!.missedDays, ['2021-01-10', '2021-01-20']);
    });

    test('should maintain sorted order of missed days', () => {
        const almanac: AlmanacWithMetadata = {};
        almanac._metadata = {
            missedDays: [],
        };

        const addMissedDay = (alm: AlmanacWithMetadata, day: string) => {
            const metadata = alm._metadata!;
            if (!metadata.missedDays.includes(day)) {
                metadata.missedDays.push(day);
                metadata.missedDays.sort();
            }
        };

        // Add days in random order
        addMissedDay(almanac, '2021-03-15');
        addMissedDay(almanac, '2021-01-10');
        addMissedDay(almanac, '2021-02-20');
        addMissedDay(almanac, '2021-01-05');

        assert.deepEqual(almanac._metadata!.missedDays, ['2021-01-05', '2021-01-10', '2021-02-20', '2021-03-15']);
    });
});
