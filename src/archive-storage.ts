import { readFile } from 'fs/promises';
import { strFromU8, unzipSync } from 'fflate';

import { ArchiveMissingError, NoDataError } from './errors';
import { DayResponse, FieldResponse } from './thingspeak-sensor-api';
import { SensorConfig, getSensorArchiveFolder } from './sensor-config';
import { writeZippedStringToFile } from './writer';

/**
 * Saves the response as `<day>.zip`. Empty responses (`feeds: []`) are saved too, so a rebuild from
 * the archive sees "ThingSpeak had nothing" rather than "we never fetched it".
 */
export async function saveArchivedDay(sensor: SensorConfig, response: DayResponse): Promise<void> {
    await writeZippedStringToFile(
        getSensorArchiveFolder(sensor, response.day),
        response.day,
        JSON.stringify(response.json)
    );
}

export function archivedDayPath(sensor: SensorConfig, day: string): string {
    return `${getSensorArchiveFolder(sensor, day)}/${day}.zip`;
}

/** The archived response for `day`, or undefined when there is no zip. Empty feeds are returned as-is. */
export async function readArchivedResponse(sensor: SensorConfig, day: string): Promise<FieldResponse | undefined> {
    const archivePath = archivedDayPath(sensor, day);
    let zipBuffer: Buffer;
    try {
        zipBuffer = await readFile(archivePath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }

    const jsonFileName = `${day}.json`;
    const jsonFile = unzipSync(new Uint8Array(zipBuffer), { filter: (file) => file.name === jsonFileName })[
        jsonFileName
    ];
    if (!jsonFile) {
        throw new Error(`JSON file not found in archive ${archivePath}: ${jsonFileName}`);
    }
    return JSON.parse(strFromU8(jsonFile)) as FieldResponse;
}

/**
 * Loads an archived day for processing. Throws ArchiveMissingError when there is no zip and
 * NoDataError when the archived response is empty.
 */
export async function loadArchivedDay(sensor: SensorConfig, day: string): Promise<DayResponse> {
    let json: FieldResponse | undefined;
    try {
        json = await readArchivedResponse(sensor, day);
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        throw new Error(`Failed to load archived day ${day} for sensor ${sensor.key}: ${errorMessage}`);
    }

    if (!json) {
        throw new ArchiveMissingError(day, archivedDayPath(sensor, day));
    }
    if (!json.feeds || json.feeds.length === 0) {
        throw new NoDataError(day, `No data feeds in archived file for day ${day} (sensor ${sensor.key})`, {
            json,
            day,
        });
    }
    return { json, day };
}
