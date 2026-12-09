/**
 * Script to check for gaps in the database temperature readings and identify missing dates for backfill.
 */
import { loadEnvFiles } from '../src/env';
import { Command } from 'commander';

// Load environment variables from .env.local (and .env as fallback)
loadEnvFiles();
import { Pool } from 'pg';
import { getOutageDaysForSensor } from '../src/almanac';
import {
    addDays,
    dayOfInstant,
    daysFromEpochHours,
    isValidDayString,
    listDays,
    startOfDayInstant,
    todayInVancouver,
} from '../src/days';
import { SensorConfig, resolveSensorConfigs } from '../src/sensor-config';

interface DatabaseGapResult {
    sensor: string;
    latestDate: string | null;
    missingDates: string[];
    totalGaps: number;
    /** Days with no rows that the almanac records as sensor outages, so not counted as gaps. */
    outageDates: string[];
}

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

async function findDatabaseGaps(
    sensor: SensorConfig,
    startDate?: string,
    endDate?: string
): Promise<DatabaseGapResult> {
    const latestDate = await getLatestDatabaseDate(sensor);

    if (!latestDate) {
        return {
            sensor: sensor.key,
            latestDate: null,
            missingDates: [],
            totalGaps: 0,
            outageDates: [],
        };
    }

    // Default range: from project start (2018-10-06) to yesterday
    const defaultStartDate = sensor.earliestRecord;
    const defaultEndDate = vancouverDaysAgo(1);

    const rangeStart = startDate || defaultStartDate;
    const rangeEnd = endDate || defaultEndDate;

    console.log(`Checking database gaps for ${sensor.key} from ${rangeStart} to ${rangeEnd}`);
    console.log(`Latest date in database for ${sensor.key}: ${latestDate}`);

    const expectedDates = generateDateRange(rangeStart, rangeEnd);
    const existingDates = await getExistingDates(sensor, rangeStart, rangeEnd);

    const outages = new Set(await getOutageDaysForSensor(sensor));
    const absentDates = expectedDates.filter((date) => !existingDates.has(date));
    const missingDates = absentDates.filter((date) => !outages.has(date));

    return {
        sensor: sensor.key,
        latestDate,
        missingDates,
        totalGaps: missingDates.length,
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
        .option('--list-missing', 'List all missing dates')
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
  --list-missing           List all missing dates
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

        for (const sensor of resolveSensorConfigs(options.sensor)) {
            const result = await findDatabaseGaps(sensor, startDate, endDate);

            if (!result.latestDate) {
                console.log(`❌ No data found in database for ${result.sensor}`);
                continue;
            }

            console.log(`\n📊 Database Gap Analysis (${result.sensor}):`);
            console.log(`Latest date in database: ${result.latestDate}`);
            console.log(`Total missing dates: ${result.totalGaps}`);
            if (result.outageDates.length > 0) {
                console.log(`Sensor outage days with no rows (not counted): ${result.outageDates.length}`);
            }

            if (result.totalGaps === 0) {
                console.log('✅ No gaps found - database is complete for the specified range');
                continue;
            }

            console.log(`⚠️  Found ${result.totalGaps} missing dates`);

            if (options.listMissing && result.missingDates.length > 0) {
                console.log('\nMissing dates:');
                result.missingDates.forEach((date) => console.log(`  ${date}`));
            } else if (result.missingDates.length > 0) {
                console.log(`\nFirst few missing dates:`);
                result.missingDates.slice(0, 10).forEach((date) => console.log(`  ${date}`));
                if (result.missingDates.length > 10) {
                    console.log(`  ... and ${result.missingDates.length - 10} more`);
                    console.log('\nUse --list-missing to see all missing dates');
                }
            }

            console.log(`\n💡 To backfill missing data, you have two options:`);
            console.log(`   1. From existing archives: npm run backfill-database -- --sensor ${result.sensor}`);
            console.log(`      (Recommended: Uses archived data, database-only update)`);
            console.log(`   2. Fetch new data: npm run retry-missed-days -- --sensor ${result.sensor}`);
            console.log(`      (Requires dates to be in almanac metadata, fetches from API)`);
        }
    } catch (error) {
        console.error('Error checking database gaps:', error);
        process.exit(1);
    } finally {
        await closeDatabase();
    }
}

main();
