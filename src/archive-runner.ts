/**
 * The archiver's per-day loop, separated from CLI parsing so it can be tested with fake I/O.
 */
import { fetchThingSpeakDay, DayResponse } from './thingspeak-sensor-api';
import { isSensorDayProcessed, isSensorDaySettled, processSensorDay, processSensorDayFailure } from './almanac';
import { NoDataError, describeFailure } from './errors';
import { loadArchivedDay, saveArchivedDay } from './archive-storage';
import { SensorConfig, supportsSensorDay } from './sensor-config';

export interface ArchiveOptions {
    saveResponses: boolean;
    useLocalArchive: boolean;
    /** Reprocess days the almanac already has. */
    force: boolean;
    /**
     * Also skip days recorded as outages (the daily catch-up run). Off for explicit date ranges, so
     * a wrongly recorded outage can be re-fetched by naming its date.
     */
    skipOutageDays?: boolean;
}

export interface ArchiveDeps {
    fetchDay: (sensor: SensorConfig, day: string) => Promise<DayResponse>;
    loadArchivedDay: (sensor: SensorConfig, day: string) => Promise<DayResponse>;
    saveArchivedDay: (sensor: SensorConfig, response: DayResponse) => Promise<void>;
    isSensorDayProcessed: (sensor: SensorConfig, day: string) => Promise<boolean>;
    isSensorDaySettled: (sensor: SensorConfig, day: string) => Promise<boolean>;
    processSensorDay: (sensor: SensorConfig, response: DayResponse, force: boolean) => Promise<void>;
    processSensorDayFailure: (sensor: SensorConfig, day: string, error: Error) => Promise<void>;
}

export const defaultArchiveDeps: ArchiveDeps = {
    fetchDay: (sensor, day) =>
        fetchThingSpeakDay(day, { channelId: sensor.channelId, earliestRecord: sensor.earliestRecord }),
    loadArchivedDay,
    saveArchivedDay,
    isSensorDayProcessed,
    isSensorDaySettled,
    processSensorDay,
    processSensorDayFailure,
};

export interface ArchiveSummary {
    /** `${sensor.key} ${day}` for each day that was fetched/loaded and handed to the almanac. */
    attempted: string[];
    /** Days skipped because the almanac already had them. */
    skipped: string[];
    /** Days whose fetch or processing threw; recorded in missedDays. */
    failed: string[];
}

export async function archiveDays(
    sensors: SensorConfig[],
    days: string[],
    options: ArchiveOptions,
    deps: ArchiveDeps = defaultArchiveDeps
): Promise<ArchiveSummary> {
    const summary: ArchiveSummary = { attempted: [], skipped: [], failed: [] };

    for (const sensor of sensors) {
        for (const day of days) {
            if (!supportsSensorDay(sensor, day)) {
                continue;
            }
            const label = `${sensor.key} ${day}`;

            // Check before fetching so already-processed days cost no API call and no archive write.
            const done = options.skipOutageDays ? deps.isSensorDaySettled : deps.isSensorDayProcessed;
            if (!options.force && (await done(sensor, day))) {
                console.log(`Day ${day} already processed for sensor ${sensor.key}, skipping.`);
                summary.skipped.push(label);
                continue;
            }

            try {
                let response: DayResponse;
                if (options.useLocalArchive) {
                    response = await deps.loadArchivedDay(sensor, day);
                } else {
                    response = await deps.fetchDay(sensor, day);
                    if (options.saveResponses) {
                        await deps.saveArchivedDay(sensor, response);
                    }
                }
                summary.attempted.push(label);
                await deps.processSensorDay(sensor, response, options.force);
            } catch (error) {
                const err = error instanceof Error ? error : new Error(String(error));
                // Archive empty responses too, so a rebuild from the archive sees the same thing.
                if (err instanceof NoDataError && err.response && options.saveResponses && !options.useLocalArchive) {
                    await deps.saveArchivedDay(sensor, err.response);
                }
                console.error(`Failed to process ${sensor.key} day ${day} (${describeFailure(err)}):`, err.message);
                summary.failed.push(label);
                await deps.processSensorDayFailure(sensor, day, err);
            }
        }
    }

    return summary;
}
