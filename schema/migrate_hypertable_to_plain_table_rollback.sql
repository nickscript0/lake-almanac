-- =====================================================================
-- Undo migrate_hypertable_to_plain_table.sql: make the kept hypertable
-- (lake_temperature_readings_hypertable_old) live again.
--
-- Rows written to the plain table since the migration are copied into
-- the hypertable first (new rows inserted, changed rows updated), so no
-- readings are lost. The plain table is kept as
-- lake_temperature_readings_plain_old; drop it once you are done.
--
-- Only works before drop_timescaledb.sql has been run. One statement,
-- all-or-nothing, like the migration.
-- =====================================================================
DO $rollback$
DECLARE
    carried_rows bigint;
BEGIN
    IF to_regclass('public.lake_temperature_readings_hypertable_old') IS NULL THEN
        RAISE EXCEPTION 'lake_temperature_readings_hypertable_old does not exist: nothing to roll back to';
    END IF;

    IF to_regclass('public.lake_temperature_readings_plain_old') IS NOT NULL THEN
        RAISE EXCEPTION 'lake_temperature_readings_plain_old already exists: drop or rename it first';
    END IF;

    SET LOCAL lock_timeout = '15s';

    LOCK TABLE lake_temperature_readings IN EXCLUSIVE MODE;

    INSERT INTO lake_temperature_readings_hypertable_old (
        date_recorded, entry_id, indoor_temp, outdoor_temp,
        deep_water_temp, lake_air_temp, surface_water_temp, channel_id
    )
    SELECT date_recorded, entry_id, indoor_temp, outdoor_temp,
           deep_water_temp, lake_air_temp, surface_water_temp, channel_id
    FROM lake_temperature_readings
    ON CONFLICT (channel_id, entry_id, date_recorded) DO UPDATE SET
        indoor_temp        = EXCLUDED.indoor_temp,
        outdoor_temp       = EXCLUDED.outdoor_temp,
        deep_water_temp    = EXCLUDED.deep_water_temp,
        lake_air_temp      = EXCLUDED.lake_air_temp,
        surface_water_temp = EXCLUDED.surface_water_temp
    WHERE (lake_temperature_readings_hypertable_old.indoor_temp,
           lake_temperature_readings_hypertable_old.outdoor_temp,
           lake_temperature_readings_hypertable_old.deep_water_temp,
           lake_temperature_readings_hypertable_old.lake_air_temp,
           lake_temperature_readings_hypertable_old.surface_water_temp)
          IS DISTINCT FROM
          (EXCLUDED.indoor_temp, EXCLUDED.outdoor_temp,
           EXCLUDED.deep_water_temp, EXCLUDED.lake_air_temp,
           EXCLUDED.surface_water_temp);

    GET DIAGNOSTICS carried_rows = ROW_COUNT;

    ALTER TABLE lake_temperature_readings
        RENAME TO lake_temperature_readings_plain_old;
    ALTER INDEX lake_temperature_readings_pkey
        RENAME TO lake_temperature_readings_plain_old_pkey;
    ALTER INDEX lake_temperature_readings_channel_date_idx
        RENAME TO lake_temperature_readings_plain_old_channel_date_idx;

    ALTER TABLE lake_temperature_readings_hypertable_old
        RENAME TO lake_temperature_readings;
    ALTER INDEX lake_temperature_readings_hypertable_old_pkey
        RENAME TO lake_temperature_readings_pkey;
    ALTER INDEX lake_temperature_readings_hypertable_old_channel_date_idx
        RENAME TO lake_temperature_readings_channel_date_idx;

    RAISE NOTICE 'Hypertable restored as lake_temperature_readings; % new or changed rows carried over. The plain table is kept as lake_temperature_readings_plain_old.',
        carried_rows;
END
$rollback$;
