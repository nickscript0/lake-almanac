# AGENTS.md - Lake Almanac Project

## Build/Test Commands

- **Run all tests**: `npm test` (Node's built-in `node:test` runner via `tsx`; assertions use `node:assert/strict`)
- **Run single test**: `npm run test:single "test name"` (regex matched against test and describe names)
- **Coverage**: `npm run test:coverage`
- **Build**: `npm run build`
- **Type check (src + scripts)**: `npm run typecheck`
- **Development**: `npm run dev`
- **Daily archiver**: `npm run archiver` processes the last 7 complete America/Vancouver days (`--catch-up-days <n>`), skipping days already in `_metadata.processedRanges` before fetching. Explicit dates are `<start> <end>` with `end` exclusive; `--force` reprocesses (and double-counts averages for days already applied).

## Data Export Commands

- **CSV Export**: `npm run csv-export <start-date> <end-date> [output-file]`
    - Exports archived temperature data to CSV for PostgreSQL import
    - Example: `npm run csv-export 2020-01-01 2020-12-31 lake-data-2020.csv`
    - Generates PostgreSQL COPY command for easy database import

## Database Integration

- **PostgreSQL Database**: The archiver automatically saves temperature readings to PostgreSQL
    - Requires `DATABASE_URL` environment variable with connection string
    - Uses table schema defined in `schema/temperature_readings.sql`
    - Inserts data after successful almanac processing
    - Includes upsert logic to handle duplicate entries
    - Database failures are logged as warnings but don't stop archival process

- **Database Gap Checking**: `npm run check-db-gaps`
    - Identifies missing dates in the database by comparing expected date range with existing records
    - Supports date range filtering and recent day checking
    - Provides recommendations for backfilling missing data

- **Database Backfill from Archive**: `npm run backfill-database <options>`
    - Backfills database with temperature readings from existing archived JSON files
    - Database-only operation: does NOT update almanac metadata or store new files
    - Uses existing upsert logic to handle duplicate entries safely
    - Options:
        - `-s, --start-date <date>`: Start date for backfill (YYYY-MM-DD)
        - `-e, --end-date <date>`: End date for backfill (YYYY-MM-DD)
        - `-d, --dates <dates>`: Comma-separated list of specific dates
        - `--dry-run`: Preview what would be processed without making changes
    - Examples:
        - `npm run backfill-database -- -s 2024-01-01 -e 2024-01-31`
        - `npm run backfill-database -- -d 2024-01-15,2024-02-20`
        - `npm run backfill-database -- --dry-run -s 2024-01-01 -e 2024-01-07`

## Format Validation Commands

- **Compare Almanac Formats**: `npm run compare-formats`
    - Compares old almanac format (main branch) with new format (migrate-to-nodejs branch)
    - Validates data integrity during format migration
    - Reports format differences and new features
    - Fetches data directly from GitHub branches for comparison

## Code Style Guidelines

### Runtime & Imports

- Uses **Node.js** runtime with TypeScript
- Import from npm packages (fflate, commander, pg); prefer Node built-ins (`fetch`, `process.loadEnvFile`, `Temporal` for dates and times) over adding packages
- Dates are `Temporal` values: `Temporal.Instant` for readings, `ZonedDateTime` in `TIMEZONE` for wall-clock logic, `'YYYY-MM-DD'` strings or `PlainDate` for days. Compare instants with `Temporal.Instant.compare` (or `src/util.ts`), never `<`/`-`
- No `.ts` extensions in relative imports
- External imports at top, relative imports after

### TypeScript Configuration

- Target: ES2015, strict mode enabled
- Use explicit types for interfaces and function parameters
- Prefer `interface` over `type` for object shapes

### Naming Conventions

- **Constants**: UPPER_SNAKE_CASE (`TIMEZONE`, `SEQUENCE_SIZE`)
- **Functions**: camelCase (`updateAlmanac`, `getDailyMetrics`)
- **Types/Interfaces**: PascalCase (`AlmanacYear`, `TemperatureReading`)
- **Variables**: camelCase with descriptive names

### Code Organization

- Group related functionality in modules
- Use JSDoc comments for complex functions
- Prefer explicit return types for exported functions
- Use `const` for immutable values, avoid `var`
