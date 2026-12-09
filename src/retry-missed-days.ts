/**
 * Utility script to retry fetching data for missed days recorded in the almanac.
 */
import { loadEnvFiles } from './env';
import { Command } from 'commander';

// Load environment variables from .env.local (and .env as fallback)
loadEnvFiles();
import { fetchThingSpeakDay } from './thingspeak-sensor-api';
import { getMissedDaysForSensor, processSensorDay, processSensorDayFailure } from './almanac';
import { resolveSensorConfigs } from './sensor-config';
import { saveArchivedDay } from './archive-storage';
import { NoDataError, describeFailure } from './errors';

async function main() {
    const options = parseArgs();

    try {
        for (const sensor of options.sensors) {
            const missedDays = await getMissedDaysForSensor(sensor);

            if (missedDays.length === 0) {
                console.log(`No missed days found for sensor ${sensor.key}.`);
                continue;
            }

            console.log(`Found ${missedDays.length} missed day(s) to retry for ${sensor.key}:`, missedDays);

            for (const day of missedDays) {
                console.log(`\nRetrying ${sensor.key} day: ${day}`);

                try {
                    const response = await fetchThingSpeakDay(day, {
                        channelId: sensor.channelId,
                        earliestRecord: sensor.earliestRecord,
                    });

                    if (options.saveResponses) {
                        await saveArchivedDay(sensor, response);
                    }

                    await processSensorDay(sensor, response);
                    console.log(`✓ Successfully processed ${sensor.key} day ${day}`);
                } catch (error) {
                    const err = error instanceof Error ? error : new Error(String(error));
                    if (err instanceof NoDataError && err.response && options.saveResponses) {
                        await saveArchivedDay(sensor, err.response);
                    }
                    console.error(`✗ Failed to retry ${sensor.key} day ${day} (${describeFailure(err)}):`, err.message);

                    if (!options.removeFailedRetries) {
                        await processSensorDayFailure(sensor, day, err);
                    }
                }
            }
        }

        console.log('\nRetry process completed.');
    } catch (error) {
        console.error('Error reading almanac:', error);
        process.exit(1);
    }
}

function parseArgs(): {
    saveResponses: boolean;
    removeFailedRetries: boolean;
    sensors: ReturnType<typeof resolveSensorConfigs>;
} {
    const program = new Command();
    program
        .option('--save-responses', 'Save API responses to archive')
        .option('--remove-failed-retries', 'Remove days from missed list even if retry fails')
        .option('--sensor <sensor>', 'Retry missed days for only one sensor (outdoor-air or lake-water)')
        .option('-h, --help', 'Show help')
        .parse();

    const options = program.opts();

    if (options.help) {
        console.log(`
Usage: retry-missed-days.ts [options]

Retries fetching data for all days marked as missed in the almanac metadata.
Days recorded as outages (outageDays) are not retried; re-fetch one with
  npm run archiver -- --save-responses <day> <day+1>

Options:
  --save-responses         Save successful API responses to archive
  --remove-failed-retries  Remove days from missed list even if retry fails
  --sensor <sensor>        Retry only one sensor (outdoor-air or lake-water)
  -h, --help              Show this help message

Examples:
  retry-missed-days.ts
  retry-missed-days.ts --sensor lake-water --save-responses
  retry-missed-days.ts --remove-failed-retries
`);
        process.exit(0);
    }

    return {
        saveResponses: !!options.saveResponses,
        removeFailedRetries: !!options.removeFailedRetries,
        sensors: resolveSensorConfigs(options.sensor),
    };
}

main();
