/**
 * Script to check for gaps in the database temperature readings and identify missing dates for backfill.
 */
import { loadEnvFiles } from '../src/env';
import { Command } from 'commander';

// Load environment variables from .env.local (and .env as fallback)
loadEnvFiles();
import { Pool } from 'pg';
import { addDays, isValidDayString, listDays } from '../src/days';
import { SensorConfig, resolveSensorConfigs } from '../src/sensor-config';

interface DatabaseGapResult {
    sensor: string;
    latestDate: string | null;
    missingDates: string[];
    totalGaps: number;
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
            SELECT MAX(DATE(date_recorded)) as latest_date 
            FROM lake_temperature_readings
            WHERE channel_id = $1
        `,
            [Number(sensor.channelId)]
        );

        return result.rows[0]?.latest_date || null;
    } finally {
        client.release();
    }
}

async function getExistingDates(sensor: SensorConfig, startDate: string, endDate: string): Promise<Set<string>> {
    const pool = getPool();
    const client = await pool.connect();

    try {
        const result = await client.query(
            `
            SELECT DISTINCT DATE(date_recorded) as date_recorded
            FROM lake_temperature_readings
            WHERE channel_id = $1
            AND DATE(date_recorded) BETWEEN $2 AND $3
            ORDER BY date_recorded
        `,
            [Number(sensor.channelId), startDate, endDate]
        );

        return new Set(result.rows.map((row) => localDay(row.date_recorded)));
    } finally {
        client.release();
    }
}

/** pg returns a DATE column as a Date at local midnight; read back that local calendar date. */
function localDay(date: Date): string {
    return Temporal.PlainDate.from({
        year: date.getFullYear(),
        month: date.getMonth() + 1,
        day: date.getDate(),
    }).toString();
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

/** `n` days before today's date on this machine. */
function localDaysAgo(n: number): string {
    return Temporal.Now.plainDateISO().subtract({ days: n }).toString();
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
        };
    }

    // Default range: from project start (2018-10-06) to yesterday
    const defaultStartDate = sensor.earliestRecord;
    const defaultEndDate = localDaysAgo(1);

    const rangeStart = startDate || defaultStartDate;
    const rangeEnd = endDate || defaultEndDate;

    console.log(`Checking database gaps for ${sensor.key} from ${rangeStart} to ${rangeEnd}`);
    console.log(`Latest date in database for ${sensor.key}: ${latestDate}`);

    const expectedDates = generateDateRange(rangeStart, rangeEnd);
    const existingDates = await getExistingDates(sensor, rangeStart, rangeEnd);

    const missingDates = expectedDates.filter((date) => !existingDates.has(date));

    return {
        sensor: sensor.key,
        latestDate,
        missingDates,
        totalGaps: missingDates.length,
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
            endDate = localDaysAgo(1);
            startDate = localDaysAgo(options.recent);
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
