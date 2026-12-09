/**
 * Script to check for gaps in the database temperature readings and identify missing dates for backfill.
 */
import { loadEnvFiles } from '../src/env';
import { Command } from 'commander';

// Load environment variables from .env.local (and .env as fallback)
loadEnvFiles();
import { Pool } from 'pg';
import { getMissedDaysForSensor, getOutageDaysForSensor } from '../src/almanac';
import {
    addDays,
    dayOfInstant,
    daysFromEpochHours,
    isValidDayString,
    listDays,
    startOfDayInstant,
    todayInVancouver,
} from '../src/days';
import { SensorGapResult, formatGapReport, isFailure } from '../src/db-gap-report';
import { SensorConfig, resolveSensorConfigs } from '../src/sensor-config';

let pool: Pool | null = null;

function getPool(): Pool {
    if (!pool) {
        const connectionString = process.env.DATABASE_URL;
        if (!connectionString) {
            throw new Error('DATABASE_URL environment variable is required');
        }
        pool = new Pool({
            connectionString,
            max: 10,
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 2000,
        });
    }
    return pool;
}

async function getLatestDatabaseDate(sensor: SensorConfig): Promise<string | null> {
    const pool = getPool();
    const client = await pool.connect();

    try {
        const result = await client.query(
            `
            SELECT MAX(date_recorded) AS latest
            FROM lake_temperature_readings
            WHERE channel_id = $1
        `,
            [Number(sensor.channelId)]
        );

        const latest: Date | null = result.rows[0]?.latest ?? null;
        return latest ? dayOfInstant(Temporal.Instant.fromEpochMilliseconds(latest.getTime())) : null;
    } finally {
        client.release();
    }
}

/**
 * America/Vancouver days in [startDate, endDate] that have at least one reading. Days are worked
 * out here rather than with DATE(date_recorded), which uses the session time zone (UTC), where the
 * previous Vancouver evening's readings make a day look present.
 */
async function getExistingDates(sensor: SensorConfig, startDate: string, endDate: string): Promise<Set<string>> {
    const pool = getPool();
    const client = await pool.connect();

    try {
        // One row per UTC hour with data keeps the result small (about 24 rows per day).
        const result = await client.query(
            `
            SELECT DISTINCT FLOOR(EXTRACT(EPOCH FROM date_recorded) / 3600)::bigint AS epoch_hour
            FROM lake_temperature_readings
            WHERE channel_id = $1
            AND date_recorded >= $2::timestamptz
            AND date_recorded < $3::timestamptz
        `,
            [
                Number(sensor.channelId),
                startOfDayInstant(startDate).toString(),
                startOfDayInstant(addDays(endDate, 1)).toString(),
            ]
        );

        return daysFromEpochHours(result.rows.map((row) => Number(row.epoch_hour)));
    } finally {
        client.release();
    }
}

/** Days from startDate to endDate, both inclusive. */
function generateDateRange(startDate: string, endDate: string): string[] {
    for (const date of [startDate, endDate]) {
        if (!isValidDayString(date)) {
            throw new Error(`Invalid date format: ${date}. Use YYYY-MM-DD format.`);
        }
    }
    return listDays(startDate, addDays(endDate, 1));
}

/** `n` days before today's Vancouver date. */
function vancouverDaysAgo(n: number): string {
    return addDays(todayInVancouver(), -n);
}

async function findDatabaseGaps(sensor: SensorConfig, startDate?: string, endDate?: string): Promise<SensorGapResult> {
    // Default range: from the sensor's first record to yesterday.
    const start = startDate || sensor.earliestRecord;
    const end = endDate || vancouverDaysAgo(1);

    const latestDate = await getLatestDatabaseDate(sensor);
    if (!latestDate) {
        return {
            sensor: sensor.key,
            start,
            end,
            latestDate,
            databaseOnly: [],
            alsoMissedInAlmanac: [],
            outageDates: [],
        };
    }

    const existingDates = await getExistingDates(sensor, start, end);
    const absentDates = generateDateRange(start, end).filter((date) => !existingDates.has(date));

    const outages = new Set(await getOutageDaysForSensor(sensor));
    const almanacMissed = new Set(await getMissedDaysForSensor(sensor));
    const gaps = absentDates.filter((date) => !outages.has(date));

    return {
        sensor: sensor.key,
        start,
        end,
        latestDate,
        databaseOnly: gaps.filter((date) => !almanacMissed.has(date)),
        alsoMissedInAlmanac: gaps.filter((date) => almanacMissed.has(date)),
        outageDates: absentDates.filter((date) => outages.has(date)),
    };
}

async function closeDatabase(): Promise<void> {
    if (pool) {
        await pool.end();
        pool = null;
    }
}

async function main() {
    const program = new Command();
    program
        .option('-s, --start-date <date>', 'Start date for gap checking (YYYY-MM-DD)')
        .option('-e, --end-date <date>', 'End date for gap checking (YYYY-MM-DD)')
        .option('--sensor <sensor>', 'Check gaps for only one sensor (outdoor-air or lake-water)')
        .option('--recent <days>', 'Check only the last N days', parseInt)
        .option('--list-missing', 'List every missing day (default: the first 10 runs per sensor)')
        .option('--fail-on-gaps', 'Exit with code 1 if a day the almanac has is missing from the database (for CI)')
        .option('-h, --help', 'Show help')
        .parse();

    const options = program.opts();

    if (options.help) {
        console.log(`
Usage: check-database-gaps.ts [options]

Checks for gaps in the database temperature readings and identifies missing dates.
Days are America/Vancouver days. Days in the almanac's outageDays are not counted as gaps.

Options:
  -s, --start-date <date>  Start date for gap checking (YYYY-MM-DD)
  -e, --end-date <date>    End date for gap checking (YYYY-MM-DD)
  --sensor <sensor>        Check only one sensor (outdoor-air or lake-water)
  --recent <days>          Check only the last N days
  --list-missing           List every missing day (default: the first 10 runs per sensor)
  --fail-on-gaps           Exit 1 if a day the almanac has is missing from the database
                           (days still in the almanac's missedDays don't count)
  -h, --help              Show this help message

Examples:
  check-database-gaps.ts                           # Check all gaps from project start
  check-database-gaps.ts --sensor lake-water       # Check only lake-water gaps
  check-database-gaps.ts --recent 30               # Check last 30 days
  check-database-gaps.ts -s 2024-01-01 -e 2024-12-31  # Check specific date range
  check-database-gaps.ts --list-missing             # Show all missing dates
`);
        process.exit(0);
    }

    try {
        let startDate = options.startDate;
        let endDate = options.endDate;

        if (options.recent) {
            endDate = vancouverDaysAgo(1);
            startDate = vancouverDaysAgo(options.recent);
        }

        const results: SensorGapResult[] = [];
        for (const sensor of resolveSensorConfigs(options.sensor)) {
            results.push(await findDatabaseGaps(sensor, startDate, endDate));
        }

        formatGapReport(results, { listAll: !!options.listMissing }).forEach((line) => console.log(line));

        // Days the almanac has but the database lacks mean a database write failed. Days the
        // almanac is missing too are the archiver's to retry, so they don't fail CI.
        const failed = results.filter(isFailure);
        if (options.failOnGaps && failed.length > 0) {
            console.error(
                `\n✗ Database gap check failed for ${failed.map((result) => result.sensor).join(', ')} (see above).`
            );
            process.exitCode = 1;
        }
    } catch (error) {
        console.error('Error checking database gaps:', error);
        process.exit(1);
    } finally {
        await closeDatabase();
    }
}

main();
