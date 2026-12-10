# 1. Store sensor readings in a plain Postgres table, not a TimescaleDB hypertable

- **Status:** Accepted and completed on December 10, 2026 (production migrated
  December 9; TimescaleDB dropped December 10). See [Outcome](#outcome).
- **Applies to:** `lake_temperature_readings` in the Neon database shared by
  lake-almanac (writes) and weather-list-nextjs (reads)
- **Migration:** [`schema/migrate_hypertable_to_plain_table.sql`](../../schema/migrate_hypertable_to_plain_table.sql),
  with a rollback script and a final cleanup script
  ([`schema/drop_timescaledb.sql`](../../schema/drop_timescaledb.sql)) beside it

## Context

The table was created as a TimescaleDB hypertable with the default 7-day
chunk interval. A database audit in December 2026 found:

|             |                                                                                 |
| ----------- | ------------------------------------------------------------------------------- |
| Rows        | 452k (Oct 2018 to Dec 2026), 2 sensor channels                                  |
| Growth      | ~80k rows (~15 MB) a year with both channels                                    |
| Chunks      | 426 chunk tables with 852 chunk indexes, ~1,000 rows (~200 kB) each, +52 a year |
| Size        | 86 MB, 53% of it indexes                                                        |
| TimescaleDB | 2.17.1, **Apache-licensed edition** (`timescaledb.license = apache`)            |

Two facts decided it:

1. **Nothing used TimescaleDB.** Neither repository calls a TimescaleDB
   function (`time_bucket`, SQL `first`/`last`, `drop_chunks` and so on);
   all queries are plain SQL.
2. **The TimescaleDB features that help at scale are not available on Neon.**
   Neon ships the Apache edition, which has no compression, continuous
   aggregates, retention policies or gap filling. All that was left was
   chunking, which costs more than it saves at this size.

The cost of the chunks was in query **planning**: any query not narrowed to
a few chunks makes Postgres plan across all of them. The almanac's "this day
in past years" queries also filtered with `EXTRACT(MONTH/DAY ...)`, which
cannot skip chunks, so they read all ~430 (fixed separately in
weather-list-nextjs: they now filter on explicit date ranges).

## Measurements

### Local benchmark (before deciding)

Production-sized copy (~460k rows, 427 weekly chunks) in a local container,
the same data as a hypertable and as a plain table with identical indexes.
Times are planning plus execution, median of 5 runs. "Cold" is the first
query on a new connection, which on Neon's free plan includes the first
visit after the compute has suspended.

| Query                          | Hypertable, cold | Plain, cold | Hypertable, warm | Plain, warm |
| ------------------------------ | ---------------- | ----------- | ---------------- | ----------- |
| Almanac same-day lookup        | 115 ms           | 4.5 ms      | 44 ms            | 1.4 ms      |
| Whole-history monthly averages | 300 ms           | 173 ms      | 210 ms           | 164 ms      |
| One year of daily min/max      | 30 ms            | 21 ms       | 17 ms            | 16 ms       |
| Last 7 days for a chart        | 3.1 ms           | 2.6 ms      | 0.4 ms           | 0.3 ms      |
| Latest reading                 | 3.5 ms           | 2.2 ms      | 0.4 ms           | 0.1 ms      |
| Daily upsert, 144 rows         | ~5 ms            | ~6 ms       |                  |             |

The same data took 105 MB as a hypertable and 76 MB as a plain table built
by appending in time order; the migration, which builds indexes after
copying, went from 92 MB to 53 MB on its test copy. The gain is per-chunk
overhead (half-empty last pages and bookkeeping files for each of ~430 tables).

These numbers come from a local container, not Neon. Neon's smallest
compute is slower and reads cold data over the network, so absolute times
there are higher for both; the planning gap should be at least as large.
The Neon measurements below confirmed this.

### On Neon (during the migration)

The same query run on Neon, against the hypertable in a branch snapshotted
just before the migration and against the plain table on production
afterwards. The query uses the rewritten date-range filter (two years of
one calendar day, as in `almanac-today.ts`), so TimescaleDB had already
excluded all but 2 of the 426 chunks; the cost left is planning across
them.

| Same-day almanac query on Neon                           | Planning | Execution |
| -------------------------------------------------------- | -------- | --------- |
| Hypertable, cold (first query on a fresh branch compute) | 1,289 ms | 11.2 ms   |
| Hypertable, warm                                         | 10.9 ms  | 0.35 ms   |
| Plain table, warm (production)                           | 0.24 ms  | 0.27 ms   |

On the plain table the planner uses one bitmap index scan on
`(channel_id, date_recorded)` per year and reads 4 heap pages. Not measured
on Neon: the plain table cold, and the original `EXTRACT(MONTH/DAY ...)`
filter on the hypertable (the backup branch was deleted first).

## Decision

Convert `lake_temperature_readings` to a plain Postgres table with the same
columns, primary key `(channel_id, entry_id, date_recorded)` and index
`(channel_id, date_recorded DESC)`, then drop the TimescaleDB extension.

## Outcome

- **December 9, 2026:** rehearsed on a Neon branch, then migrated production
  with `migrate_hypertable_to_plain_table.sql`. All 452,003 rows were copied
  and verified row for row; the readings table went from 86 MB to 53 MB.
  The almanac, month view, season stats and lake averages APIs were checked
  with fresh (uncached) reads.
- **December 10, 2026:** the first daily ingest on the plain table (a late
  scheduled run at 20:50 UTC) wrote December 9 for both sensors (150 and
  72 readings) and its database gap check passed. `drop_timescaledb.sql`
  then dropped the old hypertable and the extension; the database went from
  105 MB before the migration to 70 MB.

## Alternatives considered

- **Keep the hypertable and raise the chunk interval to a year**
  (`set_chunk_time_interval`). One statement and no migration, but it only
  stops the chunk count growing; the existing ~430 chunks stay unless the
  table is rebuilt anyway, and TimescaleDB would still add nothing we use.
- **Keep everything as is.** Planning cost and per-chunk overhead grow by
  52 chunks a year for no benefit.

## Projection: will we need TimescaleDB later?

Not on any foreseeable path. With four sensors at the busiest current rate
(~54k readings a year each, ~190 bytes per row including indexes):

| Scenario         | Rows per year | Storage per year | 10 years from now    |
| ---------------- | ------------- | ---------------- | -------------------- |
| Today, 2 sensors | ~80k          | ~15 MB           | ~1.25M rows, ~250 MB |
| 4 sensors        | ~215k         | ~40 MB           | ~2.6M rows, ~500 MB  |

A few million rows with indexes is light work for plain Postgres. The likely
pressures, and the plain-Postgres answer to each:

| Possible need                                                     | TimescaleDB feature     | On Neon? | Plain-Postgres answer                                                                                         |
| ----------------------------------------------------------------- | ----------------------- | -------- | ------------------------------------------------------------------------------------------------------------- |
| Storage nearing the free-plan cap (~10 years with 4 busy sensors) | Compression             | No       | Daily summary table and thinning old raw readings, or smaller column types (`real` instead of `NUMERIC(6,3)`) |
| Fast whole-history almanac and season stats                       | Continuous aggregates   | No       | Daily summary table filled by the daily ingest                                                                |
| Grouping readings by interval for charts                          | `time_bucket()`         | Yes      | `date_bin()` (Postgres 14+) or `date_trunc()`                                                                 |
| Filling gaps while a sensor is down                               | `time_bucket_gapfill()` | No       | `generate_series()` joined to the readings                                                                    |
| Deleting old data                                                 | Retention policies      | No       | `DELETE`, or native partitioning if ever large                                                                |

Revisit this decision if:

- sampling becomes much faster (one reading a second is ~30M rows per sensor
  per year; even then, native partitioning would come first), or
- the database moves to a host with TimescaleDB's community license
  (Timescale Cloud or self-hosted) and compression or continuous aggregates
  become worth having.

Going back is cheap: `create_hypertable(..., migrate_data => true)` converts
an existing plain table in place.

## Consequences

- Planning cost no longer grows with history. Storage shrank by about a
  third (readings table 86 MB to 53 MB, database 105 MB to 70 MB).
- One fewer extension to keep current on Neon.
- Queries that read the whole history (season stats, first freeze, monthly
  averages) still read every row; the next step for those, if they become
  slow, is the daily summary table, not TimescaleDB.
- The original audit queries read `timescaledb_information` views and no
  longer work. [`scripts/db-audit.sql`](../../scripts/db-audit.sql) is the
  plain-Postgres replacement for occasional growth and storage checks.
