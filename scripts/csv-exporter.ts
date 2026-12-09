/**
 * Exports archived temperature data to CSV format for PostgreSQL import.
 *
 * Usage: csv-exporter.ts <start-date> <end-date> [output-file]
 * Example: csv-exporter.ts 2020-01-01 2020-12-31 lake-data-2020.csv
 */
import { Command } from 'commander';
import { createWriteStream } from 'fs';

import { loadArchivedDay } from '../src/archive-storage';
import { transformFieldResponseToReadings } from '../src/database';
import { isValidDayString, listDays } from '../src/days';
import { SensorConfig, resolveSensorConfigs, supportsSensorDay } from '../src/sensor-config';

interface CsvRow {
    date_recorded: string;
    entry_id: number;
    indoor_temp: number | null;
    outdoor_temp: number | null;
    deep_water_temp: number | null;
    lake_air_temp: number | null;
    surface_water_temp: number | null;
    channel_id: number;
}

async function main() {
    const config = parseArgs();

    console.log(`Exporting data from ${config.start} to ${config.end}`);
    console.log(`Output file: ${config.outputFile}`);

    const days = listDays(config.start, config.end);
    const numDays = days.length;
    let processedDays = 0;
    let totalRowsBeforeDedup = 0;
    let skippedDays = 0;
    const allTimestamps: Array<{ timestamp: string; dayFile: string }> = [];
    const allRows: CsvRow[] = [];
    const seenKeys = new Set<string>();

    for (const sensor of config.sensors) {
        console.log(`Processing sensor: ${sensor.key}`);

        for (let i = 0; i < numDays; i++) {
            const dayString = days[i];

            if (!supportsSensorDay(sensor, dayString)) {
                continue;
            }

            try {
                const response = await loadArchivedDay(sensor, dayString);
                const rows = convertToCSVRows(response.json);
                for (const row of rows) {
                    allTimestamps.push({ timestamp: row.date_recorded, dayFile: `${sensor.key}:${dayString}` });
                    totalRowsBeforeDedup++;

                    const key = `${row.channel_id}|${row.entry_id}|${row.date_recorded}`;
                    if (!seenKeys.has(key)) {
                        seenKeys.add(key);
                        allRows.push(row);
                    }
                }
                processedDays++;
            } catch (error) {
                const err = error instanceof Error ? error : new Error(String(error));
                console.warn(`Failed to process ${sensor.key} ${dayString}: ${err.message}`);
                skippedDays++;
            }

            if ((i + 1) % 30 === 0 || i === numDays - 1) {
                console.log(
                    `Progress for ${sensor.key}: ${i + 1}/${numDays} day slots scanned, ${totalRowsBeforeDedup} rows collected`
                );
            }
        }
    }

    const writeStream = createWriteStream(config.outputFile);
    const header =
        'date_recorded,entry_id,indoor_temp,outdoor_temp,deep_water_temp,lake_air_temp,surface_water_temp,channel_id\n';
    writeStream.write(header);

    for (const row of allRows) {
        writeStream.write(formatCSVRow(row) + '\n');
    }

    writeStream.end();

    // Calculate timestamp gap statistics
    const gapStats = calculateTimestampGaps(allTimestamps);
    const duplicatesRemoved = totalRowsBeforeDedup - allRows.length;

    console.log(`\nExport completed:`);
    console.log(`- Days processed: ${processedDays}`);
    console.log(`- Days skipped: ${skippedDays}`);
    console.log(`- Total rows before deduplication: ${totalRowsBeforeDedup}`);
    console.log(`- Duplicates removed: ${duplicatesRemoved}`);
    console.log(`- Final rows exported: ${allRows.length}`);
    console.log(`- Output file: ${config.outputFile}`);

    if (gapStats) {
        console.log(`\nTimestamp Gap Statistics (between files only):`);
        console.log(`- Total gaps analyzed: ${gapStats.totalGaps}`);
        console.log(`- Average gap (≤ 10 min only): ${gapStats.avgGapMinutes.toFixed(1)} minutes`);
        console.log(`- Minimum gap: ${gapStats.minGapMinutes.toFixed(1)} minutes`);
        console.log(`- Maximum gap: ${gapStats.maxGapMinutes.toFixed(1)} minutes`);
        console.log(`- Files with gaps > 10 minutes: ${gapStats.largeGaps.length}`);
        console.log(`- Files with gaps ≤ 10 minutes: ${gapStats.totalGaps - gapStats.largeGaps.length}`);

        if (gapStats.largeGaps.length > 0) {
            console.log(`\nFiles with gaps > 10 minutes:`);
            for (const gap of gapStats.largeGaps) {
                console.log(`- ${gap.fromFile} to ${gap.toFile}: ${gap.gapMinutes.toFixed(1)} minutes`);
            }
        }
    } else {
        console.log(`\nNo inter-file gaps found (only one file or no valid timestamps)`);
    }

    console.log(`\nPostgreSQL COPY command:`);
    console.log(
        `COPY lake_temperature_readings (date_recorded, entry_id, indoor_temp, outdoor_temp, deep_water_temp, lake_air_temp, surface_water_temp, channel_id)`
    );
    console.log(`FROM '${config.outputFile}' WITH (FORMAT CSV, HEADER);`);
}

function parseArgs(): { start: string; end: string; outputFile: string; sensors: SensorConfig[] } {
    const program = new Command();
    program
        .argument('[start-date]', 'Start date (YYYY-MM-DD)')
        .argument('[end-date]', 'End date (YYYY-MM-DD)')
        .argument('[output-file]', 'Output CSV file path', 'lake-data-export.csv')
        .option('--sensor <sensor>', 'Export data for only one sensor (outdoor-air or lake-water)')
        .option('-h, --help', 'Show help')
        .parse();

    const args = program.args;
    const options = program.opts();

    if (options.help || args.length < 2) {
        console.log(`
Usage: csv-exporter.ts <start-date> <end-date> [output-file]

Examples:
  csv-exporter.ts 2020-01-01 2020-12-31
  csv-exporter.ts --sensor lake-water 2026-05-03 2026-05-09 lake-water-export.csv
  csv-exporter.ts 2018-10-06 2025-01-01 full-dataset.csv

The script will create a CSV file suitable for PostgreSQL COPY command.
        `);
        process.exit(args.length < 2 ? 1 : 0);
    }

    const startInput = args[0];
    const endInput = args[1];
    const outputFile = args[2] || 'lake-data-export.csv';

    const start = startInput;
    const end = endInput;

    if (!isValidDayString(start)) {
        console.error(`Error: Invalid start date: ${startInput}`);
        process.exit(1);
    }
    if (!isValidDayString(end)) {
        console.error(`Error: Invalid end date: ${endInput}`);
        process.exit(1);
    }
    // Both are 'YYYY-MM-DD', so string order is date order.
    if (end < start) {
        console.error(`Error: End date must be after start date`);
        process.exit(1);
    }

    return { start, end, outputFile, sensors: resolveSensorConfigs(options.sensor) };
}

function convertToCSVRows(response: Parameters<typeof transformFieldResponseToReadings>[0]): CsvRow[] {
    return transformFieldResponseToReadings(response).map((reading) => ({
        date_recorded: reading.date_recorded.toISOString(),
        entry_id: reading.entry_id,
        indoor_temp: reading.indoor_temp,
        outdoor_temp: reading.outdoor_temp,
        deep_water_temp: reading.deep_water_temp,
        lake_air_temp: reading.lake_air_temp,
        surface_water_temp: reading.surface_water_temp,
        channel_id: reading.channel_id,
    }));
}

function formatCSVRow(row: CsvRow): string {
    const fields = [
        escapeCSVField(row.date_recorded),
        row.entry_id.toString(),
        row.indoor_temp?.toString() ?? '',
        row.outdoor_temp?.toString() ?? '',
        row.deep_water_temp?.toString() ?? '',
        row.lake_air_temp?.toString() ?? '',
        row.surface_water_temp?.toString() ?? '',
        row.channel_id.toString(),
    ];

    return fields.join(',');
}

function escapeCSVField(value: string): string {
    if (value.includes(',') || value.includes('"') || value.includes('\n') || value.includes('\r')) {
        return '"' + value.replace(/"/g, '""') + '"';
    }
    return value;
}

function parseInstant(timestamp: string): Temporal.Instant | undefined {
    try {
        return Temporal.Instant.from(timestamp);
    } catch {
        return undefined;
    }
}

function calculateTimestampGaps(timestampData: Array<{ timestamp: string; dayFile: string }>): {
    totalGaps: number;
    avgGapMinutes: number;
    minGapMinutes: number;
    maxGapMinutes: number;
    largeGaps: Array<{ fromFile: string; toFile: string; gapMinutes: number }>;
} | null {
    if (timestampData.length < 2) {
        return null;
    }

    // Sort timestamps chronologically
    const sortedData = timestampData
        .map((item) => ({ ...item, instant: parseInstant(item.timestamp) }))
        .filter((item): item is typeof item & { instant: Temporal.Instant } => item.instant !== undefined)
        .sort((a, b) => Temporal.Instant.compare(a.instant, b.instant));

    if (sortedData.length < 2) {
        return null;
    }

    // Calculate gaps in minutes - only between different files
    const gaps: number[] = [];
    const smallGaps: number[] = [];
    const largeGaps: Array<{ fromFile: string; toFile: string; gapMinutes: number }> = [];

    for (let i = 1; i < sortedData.length; i++) {
        // Only count gaps between different files
        if (sortedData[i].dayFile !== sortedData[i - 1].dayFile) {
            const gapMinutes =
                (sortedData[i].instant.epochMilliseconds - sortedData[i - 1].instant.epochMilliseconds) / 60_000;
            gaps.push(gapMinutes);

            // Track gaps larger than 10 minutes
            if (gapMinutes > 10) {
                largeGaps.push({
                    fromFile: sortedData[i - 1].dayFile,
                    toFile: sortedData[i].dayFile,
                    gapMinutes,
                });
            } else {
                smallGaps.push(gapMinutes);
            }
        }
    }

    if (gaps.length === 0) {
        return null;
    }

    const totalGaps = gaps.length;
    // Calculate average only for gaps <= 10 minutes
    const avgGapMinutes = smallGaps.length > 0 ? smallGaps.reduce((sum, gap) => sum + gap, 0) / smallGaps.length : 0;
    const minGapMinutes = Math.min(...gaps);
    const maxGapMinutes = Math.max(...gaps);

    return {
        totalGaps,
        avgGapMinutes,
        minGapMinutes,
        maxGapMinutes,
        largeGaps,
    };
}

main().catch((error) => {
    console.error('Export failed:', error);
    process.exit(1);
});
