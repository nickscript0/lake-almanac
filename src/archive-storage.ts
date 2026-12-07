import { readFile } from 'fs/promises';
import { strFromU8, unzipSync } from 'fflate';

import { DayResponse, FieldResponse } from './thingspeak-sensor-api';
import { SensorConfig, getSensorArchiveFolder } from './sensor-config';
import { writeZippedStringToFile } from './writer';

export async function saveArchivedDay(sensor: SensorConfig, response: DayResponse): Promise<void> {
    await writeZippedStringToFile(
        getSensorArchiveFolder(sensor, response.day),
        response.day,
        JSON.stringify(response.json)
    );
}

export async function loadArchivedDay(sensor: SensorConfig, day: string): Promise<DayResponse> {
    const archivePath = `${getSensorArchiveFolder(sensor, day)}/${day}.zip`;

    try {
        const zipBuffer = await readFile(archivePath);
        const jsonFileName = `${day}.json`;
        const jsonFile = unzipSync(new Uint8Array(zipBuffer), { filter: (file) => file.name === jsonFileName })[
            jsonFileName
        ];

        if (!jsonFile) {
            throw new Error(`JSON file not found in archive: ${jsonFileName}`);
        }

        const jsonContent = strFromU8(jsonFile);
        const json: FieldResponse = JSON.parse(jsonContent);

        if (!json.feeds || json.feeds.length === 0) {
            throw new Error(`No data feeds in archived file for day ${day}`);
        }

        return { json, day };
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        throw new Error(`Failed to load archived day ${day} for sensor ${sensor.key}: ${errorMessage}`);
    }
}
