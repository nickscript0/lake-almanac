/**
 * Exact tracking of which days have been applied to an almanac.
 *
 * Processed days are stored as sorted, non-overlapping, inclusive [first, last] ranges so the
 * committed almanac JSON stays small (one entry per contiguous run instead of one per day).
 */
import { addDays } from './days';
import { AlmanacMetadata, ProcessedRange } from './types';

export function isDayInRanges(ranges: ProcessedRange[], day: string): boolean {
    return ranges.some(([first, last]) => day >= first && day <= last);
}

/** Returns a new, merged range list that includes `day`. */
export function addDayToRanges(ranges: ProcessedRange[], day: string): ProcessedRange[] {
    if (isDayInRanges(ranges, day)) {
        return ranges.map(([first, last]) => [first, last]);
    }
    const sorted = [...ranges.map(([first, last]): ProcessedRange => [first, last]), [day, day] as ProcessedRange].sort(
        (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
    );
    const merged: ProcessedRange[] = [];
    for (const range of sorted) {
        const prev = merged[merged.length - 1];
        if (prev && range[0] <= addDays(prev[1], 1)) {
            if (range[1] > prev[1]) prev[1] = range[1];
        } else {
            merged.push(range);
        }
    }
    return merged;
}

/**
 * One-time migration for metadata written before `processedRanges` existed: everything in
 * [startDate, endDate] except `missedDays` counts as processed.
 */
export function legacyProcessedRanges(metadata: AlmanacMetadata): ProcessedRange[] {
    if (!metadata.startDate || !metadata.endDate) {
        return [];
    }
    const missed = [...metadata.missedDays]
        .filter((day) => day >= metadata.startDate! && day <= metadata.endDate!)
        .sort();
    const ranges: ProcessedRange[] = [];
    let first = metadata.startDate;
    for (const day of missed) {
        if (day > first) ranges.push([first, addDays(day, -1)]);
        if (addDays(day, 1) > first) first = addDays(day, 1);
    }
    if (first <= metadata.endDate) ranges.push([first, metadata.endDate]);
    return ranges;
}

export function getProcessedRanges(metadata: AlmanacMetadata | undefined): ProcessedRange[] {
    if (!metadata) return [];
    return metadata.processedRanges ?? legacyProcessedRanges(metadata);
}

/** Writes the migrated ranges onto legacy metadata so later edits to start/end/missed can't change them. */
export function ensureProcessedRanges(metadata: AlmanacMetadata): void {
    if (!metadata.processedRanges) {
        metadata.processedRanges = legacyProcessedRanges(metadata);
    }
}

export function isDayProcessed(day: string, metadata: AlmanacMetadata | undefined): boolean {
    return isDayInRanges(getProcessedRanges(metadata), day);
}
