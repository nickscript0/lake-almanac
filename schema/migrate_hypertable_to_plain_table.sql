-- =====================================================================
-- Convert lake_temperature_readings from a TimescaleDB hypertable to a
-- plain Postgres table.
--
-- Why: the readings are small (~80k rows a year) and nothing uses a
-- TimescaleDB feature. Weekly chunks left ~430 chunk tables that every
-- non-time-bounded query has to plan across; a plain table with the same
-- two indexes plans in a few ms and takes ~28% less space.
--
-- What it does, as ONE statement (a DO block), so it is all-or-nothing
-- in psql and in the Neon SQL editor alike:
--   1. Stops if the table is not a hypertable (already migrated).
--   2. Blocks writes (reads keep working) and copies every row into a
--      new plain table with the same columns, primary key and index.
--   3. Checks the copy row for row; any difference aborts everything.
--   4. Renames the hypertable to lake_temperature_readings_hypertable_old
--      and gives the new table the original table and index names.
-- Reads are blocked only for the final renames, at the end.
--
-- The old hypertable is kept, so this can be undone with
-- migrate_hypertable_to_plain_table_rollback.sql. Once you are happy,
-- run drop_timescaledb.sql to drop it and the extension.
--
-- Run it outside the daily ingest (fetch-yesterday runs at 05:17 UTC).
-- Try it on a Neon branch first.
-- =====================================================================
DO $migration$
DECLARE
    old_rows bigint;
    new_rows bigint;
    differing_rows bigint;
BEGIN
    -- Nested checks: the hypertables view only exists with the extension.
    IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') THEN
        RAISE EXCEPTION 'TimescaleDB is not installed: nothing to migrate';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM timescaledb_information.hypertables
        WHERE hypertable_schema = 'public'
          AND hypertable_name = 'lake_temperature_readings'
    ) THEN
        RAISE EXCEPTION 'lake_temperature_readings is not a hypertable: nothing to migrate';
    END IF;

    IF to_regclass('public.lake_temperature_readings_hypertable_old') IS NOT NULL THEN
        RAISE EXCEPTION 'lake_temperature_readings_hypertable_old already exists: drop or rename it first';
    END IF;

    SET LOCAL lock_timeout = '15s';

    -- Block writes for the duration; reads continue until the renames.
    LOCK TABLE lake_temperature_readings IN EXCLUSIVE MODE;

    CREATE TABLE lake_temperature_readings_plain (
        date_recorded      TIMESTAMP WITH TIME ZONE NOT NULL,
        entry_id           INTEGER      NOT NULL,
        indoor_temp        NUMERIC(6,3),
        outdoor_temp       NUMERIC(6,3),
        deep_water_temp    NUMERIC(6,3),
        lake_air_temp      NUMERIC(6,3),
        surface_water_temp NUMERIC(6,3),
        channel_id         INTEGER      NOT NULL
    );

    -- Time order matches how the daily ingest appends rows.
    INSERT INTO lake_temperature_readings_plain (
        date_recorded, entry_id, indoor_temp, outdoor_temp,
        deep_water_temp, lake_air_temp, surface_water_temp, channel_id
    )
    SELECT date_recorded, entry_id, indoor_temp, outdoor_temp,
           deep_water_temp, lake_air_temp, surface_water_temp, channel_id
    FROM lake_temperature_readings
    ORDER BY date_recorded, channel_id;

    -- Indexes are built after the copy: faster, and packed tightly.
    ALTER TABLE lake_temperature_readings_plain
        ADD CONSTRAINT lake_temperature_readings_plain_pkey
        PRIMARY KEY (channel_id, entry_id, date_recorded);

    CREATE INDEX lake_temperature_readings_plain_channel_date_idx
        ON lake_temperature_readings_plain (channel_id, date_recorded DESC);

    -- Verify: same row count, and no row in one table missing from the other.
    SELECT count(*) INTO old_rows FROM lake_temperature_readings;
    SELECT count(*) INTO new_rows FROM lake_temperature_readings_plain;

    SELECT count(*) INTO differing_rows
    FROM (
        (SELECT date_recorded, entry_id, indoor_temp, outdoor_temp,
                deep_water_temp, lake_air_temp, surface_water_temp, channel_id
         FROM lake_temperature_readings
         EXCEPT ALL
         SELECT date_recorded, entry_id, indoor_temp, outdoor_temp,
                deep_water_temp, lake_air_temp, surface_water_temp, channel_id
         FROM lake_temperature_readings_plain)
        UNION ALL
        (SELECT date_recorded, entry_id, indoor_temp, outdoor_temp,
                deep_water_temp, lake_air_temp, surface_water_temp, channel_id
         FROM lake_temperature_readings_plain
         EXCEPT ALL
         SELECT date_recorded, entry_id, indoor_temp, outdoor_temp,
                deep_water_temp, lake_air_temp, surface_water_temp, channel_id
         FROM lake_temperature_readings)
    ) differences;

    IF old_rows <> new_rows OR differing_rows <> 0 THEN
        RAISE EXCEPTION 'Copy check failed: % rows in hypertable, % in copy, % differing rows; nothing was changed',
            old_rows, new_rows, differing_rows;
    END IF;

    -- Swap names. The original names move to the new table and indexes.
    ALTER TABLE lake_temperature_readings
        RENAME TO lake_temperature_readings_hypertable_old;
    ALTER INDEX lake_temperature_readings_pkey
        RENAME TO lake_temperature_readings_hypertable_old_pkey;
    ALTER INDEX lake_temperature_readings_channel_date_idx
        RENAME TO lake_temperature_readings_hypertable_old_channel_date_idx;

    ALTER TABLE lake_temperature_readings_plain
        RENAME TO lake_temperature_readings;
    ALTER INDEX lake_temperature_readings_plain_pkey
        RENAME TO lake_temperature_readings_pkey;
    ALTER INDEX lake_temperature_readings_plain_channel_date_idx
        RENAME TO lake_temperature_readings_channel_date_idx;

    ANALYZE lake_temperature_readings;

    RAISE NOTICE 'Migrated % rows to a plain lake_temperature_readings table. The hypertable is kept as lake_temperature_readings_hypertable_old.',
        new_rows;
END
$migration$;
