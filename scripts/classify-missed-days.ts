/**
 * Classifies each almanac missed day as a sensor outage or an archive gap, offline, from the
 * ThingSpeak entry_ids in output/responses-archive/. Read-only unless --write is given.
 */
import { Command } from 'commander';

import { getMissedDaysForSensor, markSensorOutageDays } from '../src/almanac';
import { DEFAULT_CATCH_UP_DAYS, defaultArchiveRange } from '../src/days';
import { archiveEntryIdLoader, classifyMissedDays, describeClassification } from '../src/outages';
import { resolveSensorConfigs } from '../src/sensor-config';

async function main() {
    const program = new Command();
    program
        .option('--sensor <sensor>', 'Classify only one sensor (outdoor-air or lake-water)')
        .option(
            '--write',
            `Move outage days older than the ${DEFAULT_CATCH_UP_DAYS}-day catch-up window from missedDays to outageDays`
        )
        .addHelpText(
            'after',
            `
For each missed day, finds the last archived entry_id before it and the first after it. ThingSpeak
entry_ids are consecutive per channel, so no missing ids means the sensor recorded nothing (outage);
missing ids mean entries exist that we never archived (archive gap: re-fetch the day with
"npm run archiver -- --save-responses <day> <day+1>").

Examples:
  npm run classify-missed-days
  npm run classify-missed-days -- --sensor lake-water --write`
        )
        .parse();
    const options = program.opts();

    const window = defaultArchiveRange(new Date());
    let gaps = 0;

    for (const sensor of resolveSensorConfigs(options.sensor)) {
        const missedDays = await getMissedDaysForSensor(sensor);
        console.log(`\n${sensor.key}: ${missedDays.length} missed day(s)`);
        if (missedDays.length === 0) continue;

        const results = await classifyMissedDays(missedDays, archiveEntryIdLoader(sensor), {
            firstDay: sensor.earliestRecord,
            endDay: window.end,
        });
        for (const result of results) {
            const recent = result.day >= window.start ? ' [in catch-up window]' : '';
            console.log(`  ${result.day}  ${describeClassification(result)}${recent}`);
        }

        const counts = { outage: 0, 'archive-gap': 0, unknown: 0 };
        results.forEach((result) => counts[result.kind]++);
        gaps += counts['archive-gap'];
        console.log(
            `  => ${counts.outage} outage, ${counts['archive-gap']} archive gap, ${counts.unknown} undetermined`
        );

        if (options.write) {
            // Days still in the window are left to the daily run's retries.
            const outages = results
                .filter((result) => result.kind === 'outage' && result.day < window.start)
                .map((result) => result.day);
            const moved = outages.length > 0 ? await markSensorOutageDays(sensor, outages) : [];
            console.log(`  Wrote ${moved.length} day(s) to outageDays in ${sensor.outputPath}`);
        }
    }

    if (!options.write) {
        console.log('\nRead-only report. Pass --write to record outages in the almanac metadata.');
    }
    if (gaps > 0) {
        process.exitCode = 2;
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
