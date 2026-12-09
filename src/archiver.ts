/**
 * Fetches daily ThingSpeak readings for a range of days and updates the almanacs.
 *
 * With no date arguments (the daily GitHub Action) it processes the last N complete
 * America/Vancouver days, skipping any the almanac already has. A run that GitHub drops or
 * delays is therefore picked up by the next one, as long as it lands within N days.
 */
import { Command } from 'commander';

import { archiveDays } from './archive-runner';
import { logSettleResult, settleAgedMissedDays } from './outages';
import { closeDatabase } from './database';
import { DEFAULT_CATCH_UP_DAYS, defaultArchiveRange, isValidDayString, listDays } from './days';
import { SensorConfig, resolveSensorConfigs } from './sensor-config';

async function main() {
    const args = parseArgs();
    const days = listDays(args.start, args.end);
    console.log(`Archiving ${days.length} day(s): ${args.start} to ${args.end} (end exclusive)`);

    try {
        const summary = await archiveDays(args.sensors, days, args);
        console.log(
            `Done: ${summary.attempted.length} processed, ${summary.skipped.length} already processed, ` +
                `${summary.failed.length} failed.`
        );
        summary.attempted.forEach((label) => console.log(`  processed ${label}`));
        summary.failed.forEach((label) => console.log(`  failed    ${label}`));

        // Missed days the catch-up window no longer retries: record confirmed outages, warn about the rest.
        for (const sensor of args.sensors) {
            try {
                logSettleResult(sensor, await settleAgedMissedDays(sensor, new Date(), args.catchUpDays));
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                console.warn(`Warning: could not classify missed days for ${sensor.key}: ${message}`);
            }
        }
    } finally {
        await closeDatabase();
    }
}

function parseArgs(): {
    start: string;
    end: string;
    saveResponses: boolean;
    useLocalArchive: boolean;
    force: boolean;
    skipOutageDays: boolean;
    catchUpDays: number;
    sensors: SensorConfig[];
} {
    const SAVE_RESPONSES_FLAG = 'save-responses';
    const USE_LOCAL_ARCHIVE_FLAG = 'use-local-archive';
    const FORCE_FLAG = 'force';
    const CATCH_UP_DAYS_FLAG = 'catch-up-days';

    function exitWithUsage(errMessage: string): never {
        console.log(
            `Error: ${errMessage}.
Usage:
 1. archiver.ts [--${SAVE_RESPONSES_FLAG}] [--sensor <sensor>] [--${FORCE_FLAG}] <start-date> <end-date>
 2. archiver.ts --${USE_LOCAL_ARCHIVE_FLAG} [--sensor <sensor>] [--${FORCE_FLAG}] <start-date> <end-date>
 3. archiver.ts [--sensor <sensor>] [--${FORCE_FLAG}] [--${CATCH_UP_DAYS_FLAG} <n>]
    (For github-actions: no date arguments, or 1 argument it will ignore. Processes the last
    <n> complete America/Vancouver days (default ${DEFAULT_CATCH_UP_DAYS}) that are not already processed,
    with --${SAVE_RESPONSES_FLAG} enabled.)
Dates are America/Vancouver days. <start-date> is inclusive and <end-date> is EXCLUSIVE.
Already-processed days are skipped before fetching unless --${FORCE_FLAG} is given. The no-argument run
also skips days recorded as outages; name a date explicitly to re-fetch one.
Missed days older than the catch-up window are checked against archived ThingSpeak entry_ids after
each run: consecutive ids move the day to outageDays, otherwise a warning is logged.
Examples:
 archiver.ts 2018-10-06 2020-09-01
 archiver.ts --sensor lake-water --${USE_LOCAL_ARCHIVE_FLAG} 2026-05-03 2026-05-09
 archiver.ts --${SAVE_RESPONSES_FLAG} --${FORCE_FLAG} 2026-11-30 2026-12-01   # just 2026-11-30
 archiver.ts --${CATCH_UP_DAYS_FLAG} 14
 archiver.ts
`
        );
        process.exit(1);
    }

    const program = new Command();
    program
        .argument('[start-date]', 'Start date (YYYY-MM-DD, inclusive)')
        .argument('[end-date]', 'End date (YYYY-MM-DD, exclusive)')
        .option(`--${SAVE_RESPONSES_FLAG}`, 'Save API responses to archive')
        .option(`--${USE_LOCAL_ARCHIVE_FLAG}`, 'Use local archive instead of fetching from API')
        .option(`--${FORCE_FLAG}`, 'Force reprocessing of already processed days')
        .option(
            `--${CATCH_UP_DAYS_FLAG} <n>`,
            `With no dates: how many complete days back to check (default ${DEFAULT_CATCH_UP_DAYS})`
        )
        .option('--sensor <sensor>', 'Process only one sensor (outdoor-air or lake-water)')
        .option('-h, --help', 'Show help')
        .parse();

    const args = program.args;
    const options = program.opts();

    if (options.help) exitWithUsage('Help');

    const common = {
        useLocalArchive: !!options.useLocalArchive,
        force: !!options.force,
        sensors: resolveSensorConfigs(options.sensor),
    };

    if (args.length === 0 || args.length === 1) {
        const catchUpDays = options.catchUpDays === undefined ? DEFAULT_CATCH_UP_DAYS : Number(options.catchUpDays);
        if (!Number.isInteger(catchUpDays) || catchUpDays < 1) {
            exitWithUsage(`Invalid --${CATCH_UP_DAYS_FLAG}: ${options.catchUpDays}`);
        }
        return {
            ...defaultArchiveRange(new Date(), catchUpDays),
            ...common,
            saveResponses: true,
            skipOutageDays: true,
            catchUpDays,
        };
    }
    if (args.length !== 2) {
        exitWithUsage(`Invalid number of args ${args.length}`);
    }
    if (options.catchUpDays !== undefined) {
        exitWithUsage(`--${CATCH_UP_DAYS_FLAG} cannot be combined with explicit dates`);
    }

    const [start, end] = args;
    if (!isValidDayString(start)) exitWithUsage(`Invalid start date: ${start}`);
    if (!isValidDayString(end)) exitWithUsage(`Invalid end date: ${end}`);
    if (end <= start) exitWithUsage(`End date ${end} must be after start date ${start} (end is exclusive)`);

    return {
        start,
        end,
        ...common,
        saveResponses: !!options.saveResponses,
        skipOutageDays: false,
        catchUpDays: DEFAULT_CATCH_UP_DAYS,
    };
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
