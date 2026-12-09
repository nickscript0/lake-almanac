-- Temperature readings table schema for Lake Almanac data
-- Compatible with CSV export from scripts/csv-exporter.ts
--
-- A plain Postgres table. It was a TimescaleDB hypertable until December
-- 2026; lake-almanac's schema/migrate_hypertable_to_plain_table.sql converts an
-- existing hypertable (see its header for the rollback and cleanup scripts).
-- Why: lake-almanac's docs/decisions/0001-plain-postgres-instead-of-timescaledb.md

CREATE TABLE lake_temperature_readings (
    date_recorded TIMESTAMP WITH TIME ZONE NOT NULL,
    entry_id      INTEGER      NOT NULL,
    indoor_temp   NUMERIC(6,3),
    outdoor_temp  NUMERIC(6,3),
    deep_water_temp NUMERIC(6,3),
    lake_air_temp NUMERIC(6,3),
    surface_water_temp NUMERIC(6,3),
    channel_id    INTEGER      NOT NULL,
    PRIMARY KEY   (channel_id, entry_id, date_recorded)
);

-- Serves the sensor-scoped time-range reads: charts, almanac day lookups,
-- gap checks and recent-history lookups.
CREATE INDEX lake_temperature_readings_channel_date_idx
          ON lake_temperature_readings (channel_id, date_recorded DESC);
