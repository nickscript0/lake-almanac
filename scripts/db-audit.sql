-- =====================================================================
-- Neon database audit for lake_temperature_readings
--
-- READ-ONLY: a single SELECT statement. It writes nothing, changes no
-- settings and returns no passwords. Run it now and then (once a year,
-- or after adding a sensor) to check growth and storage; the daily
-- `check-db-gaps` step already checks that no days are missing.
--
-- Output: one row, one column ("audit") holding a JSON document.
--
-- How to run:
--   Neon console -> SQL Editor -> select the production branch ->
--   paste this file -> Run
--   or from your machine:
--     psql "$DATABASE_URL" -At -f scripts/db-audit.sql > audit.json
--
-- It does run full scans of lake_temperature_readings (row counts per
-- channel and year); at today's size that takes about a second.
--
-- What to look for:
--   database.size / readings_table.total_size  compared with Neon's
--       storage limit for your plan (the console's figure also counts
--       point-in-time history, so it reads higher)
--   readings_by_channel_year  ~54k rows a year for a sensor reporting
--       every 10 minutes; a new sensor should show up here
--   index_usage  an index with 0 scans over months may not be needed
--   table_health.dead_rows  should stay small; the daily upsert rarely
--       changes existing rows
--   other_tables  anything besides lake_temperature_readings (and
--       Neon's own neon_auth tables) is unexpected
-- =====================================================================
WITH readings AS (
    SELECT channel_id,
           extract(year FROM date_recorded)::int AS yr,
           count(*) AS n_rows,
           count(DISTINCT date_recorded::date) AS n_days,
           min(date_recorded) AS first_reading,
           max(date_recorded) AS last_reading,
           count(*) FILTER (WHERE indoor_temp IS NULL AND outdoor_temp IS NULL
                              AND deep_water_temp IS NULL AND lake_air_temp IS NULL
                              AND surface_water_temp IS NULL) AS rows_all_values_null
    FROM lake_temperature_readings
    GROUP BY 1, 2
)
SELECT jsonb_pretty(jsonb_build_object(
    'generated_at', now(),

    -- 1. Server and storage -------------------------------------------------
    'server', jsonb_build_object(
        'version', current_setting('server_version'),
        'database', current_database(),
        'user', current_user
    ),
    'database', jsonb_build_object(
        'size', pg_size_pretty(pg_database_size(current_database())),
        'bytes', pg_database_size(current_database())
    ),
    'extensions', (
        SELECT jsonb_object_agg(extname, extversion) FROM pg_extension
    ),
    'readings_table', jsonb_build_object(
        'table_size', pg_size_pretty(pg_relation_size('lake_temperature_readings')),
        'index_size', pg_size_pretty(pg_indexes_size('lake_temperature_readings')),
        'total_size', pg_size_pretty(pg_total_relation_size('lake_temperature_readings')),
        'total_bytes', pg_total_relation_size('lake_temperature_readings'),
        'bytes_per_row', round(pg_total_relation_size('lake_temperature_readings')::numeric
                               / nullif((SELECT sum(n_rows) FROM readings), 0))
    ),

    -- 2. The data -------------------------------------------------------------
    'readings_totals', (
        SELECT jsonb_build_object(
                   'rows', sum(n_rows),
                   'channels', count(DISTINCT channel_id),
                   'first_reading', min(first_reading),
                   'last_reading', max(last_reading),
                   'rows_all_values_null', sum(rows_all_values_null))
        FROM readings
    ),
    'readings_by_channel_year', (
        SELECT jsonb_agg(r ORDER BY r.channel_id, r.yr) FROM readings r
    ),
    'readings_future_dated', (
        SELECT count(*) FROM lake_temperature_readings
        WHERE date_recorded > now() + interval '1 day'
    ),

    -- 3. Indexes: definitions, size and use ------------------------------------
    'index_usage', (
        SELECT jsonb_agg(jsonb_build_object(
                   'index', s.indexrelname,
                   'def', pg_get_indexdef(s.indexrelid),
                   'size', pg_size_pretty(pg_relation_size(s.indexrelid)),
                   'scans', s.idx_scan,
                   'last_used', s.last_idx_scan)
               ORDER BY pg_relation_size(s.indexrelid) DESC)
        FROM pg_stat_user_indexes s
        WHERE s.relname = 'lake_temperature_readings'
    ),

    -- 4. Table health -----------------------------------------------------------
    'table_health', (
        SELECT jsonb_build_object(
                   'live_rows', n_live_tup,
                   'dead_rows', n_dead_tup,
                   'inserts', n_tup_ins,
                   'updates', n_tup_upd,
                   'deletes', n_tup_del,
                   'seq_scans', seq_scan,
                   'idx_scans', idx_scan,
                   'last_autovacuum', last_autovacuum,
                   'last_autoanalyze', last_autoanalyze,
                   'stats_reset', (SELECT stats_reset FROM pg_stat_database
                                   WHERE datname = current_database()))
        FROM pg_stat_user_tables
        WHERE relid = 'lake_temperature_readings'::regclass
    ),

    -- 5. Anything else in the database -------------------------------------------
    'other_tables', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
                   'table', schemaname || '.' || relname,
                   'est_rows', n_live_tup,
                   'size', pg_size_pretty(pg_total_relation_size(relid)))
               ORDER BY pg_total_relation_size(relid) DESC)
        FROM pg_stat_user_tables
        WHERE relid <> 'lake_temperature_readings'::regclass
    ), '[]'::jsonb),
    'other_views_and_functions', coalesce((
        SELECT jsonb_agg(n.nspname || '.' || c.relname || ' (view)')
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('v', 'm')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    ), '[]'::jsonb) || coalesce((
        SELECT jsonb_agg(n.nspname || '.' || p.proname || ' (function)')
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        LEFT JOIN pg_depend d ON d.objid = p.oid AND d.deptype = 'e'
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND d.objid IS NULL          -- skip functions owned by extensions
    ), '[]'::jsonb),

    -- 6. Access -----------------------------------------------------------------
    'login_roles', (
        SELECT jsonb_agg(jsonb_build_object(
                   'role', rolname, 'superuser', rolsuper,
                   'createrole', rolcreaterole, 'createdb', rolcreatedb,
                   'bypassrls', rolbypassrls)
               ORDER BY rolname)
        FROM pg_roles WHERE rolcanlogin
    ),
    'connections', (
        SELECT jsonb_agg(x)
        FROM (
            SELECT usename, application_name, state, count(*) AS n,
                   max(now() - state_change) AS longest_in_state
            FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()
            GROUP BY 1, 2, 3
        ) x
    )
)) AS audit;
