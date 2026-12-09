-- =====================================================================
-- Final cleanup after migrate_hypertable_to_plain_table.sql, once the
-- plain table has been live for a while and everything works.
--
-- Drops the kept hypertable (and its ~430 chunk tables) and the
-- TimescaleDB extension. After this the migration cannot be rolled back
-- (Neon's point-in-time restore still can, within your history window).
--
-- Stops without changing anything if lake_temperature_readings is still
-- a hypertable, or if the old hypertable holds rows the plain table
-- does not.
-- =====================================================================
DO $cleanup$
DECLARE
    missing_rows bigint;
BEGIN
    -- Nested checks: the hypertables view only exists with the extension.
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') THEN
        IF EXISTS (
            SELECT 1
            FROM timescaledb_information.hypertables
            WHERE hypertable_schema = 'public'
              AND hypertable_name = 'lake_temperature_readings'
        ) THEN
            RAISE EXCEPTION 'lake_temperature_readings is still a hypertable: run migrate_hypertable_to_plain_table.sql first';
        END IF;
    END IF;

    IF to_regclass('public.lake_temperature_readings_hypertable_old') IS NOT NULL THEN
        SELECT count(*) INTO missing_rows
        FROM (
            SELECT channel_id, entry_id, date_recorded
            FROM lake_temperature_readings_hypertable_old
            EXCEPT
            SELECT channel_id, entry_id, date_recorded
            FROM lake_temperature_readings
        ) missing;

        IF missing_rows <> 0 THEN
            RAISE EXCEPTION '% rows in lake_temperature_readings_hypertable_old are missing from lake_temperature_readings; nothing was dropped',
                missing_rows;
        END IF;

        DROP TABLE lake_temperature_readings_hypertable_old;
    END IF;

    DROP EXTENSION IF EXISTS timescaledb;

    RAISE NOTICE 'Dropped the old hypertable and the timescaledb extension.';
END
$cleanup$;
