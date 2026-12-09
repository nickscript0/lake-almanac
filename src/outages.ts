/**
 * Tells a real sensor outage apart from a day we failed to archive, using ThingSpeak entry_ids.
 *
 * entry_ids are consecutive per channel. For a missed day, take the last entry_id archived before
 * it and the first one archived after it, plus any entries archived in between (a day can have
 * entries whose fields are all blank). If every id in that span is accounted for, the channel
 * recorded nothing we lack: an outage. If ids are missing, we lost data: an archive gap.
 *
 * Works only from the local response archive, so it needs no network.
 */
import { addDays, DEFAULT_CATCH_UP_DAYS, defaultArchiveRange } from './days';
import { readArchivedResponse } from './archive-storage';
import { getMissedDaysForSensor, markSensorOutageDays } from './almanac';
import { SensorConfig } from './sensor-config';

/** How far to look on each side of a missed day for archived entries. */
export const DEFAULT_SEARCH_DAYS = 60;

/** entry_ids archived for a day: undefined when there is no zip, [] when the archived feed is empty. */
export type EntryIdLoader = (day: string) => Promise<number[] | undefined>;

export interface EntryIdAnchor {
    day: string;
    entryId: number;
}

export type MissedDayClassification =
    | { day: string; kind: 'outage'; before: EntryIdAnchor; after: EntryIdAnchor }
    | {
          day: string;
          kind: 'archive-gap';
          before: EntryIdAnchor;
          after: EntryIdAnchor;
          /** entry_ids between `before` and `after` that are not in the archive. */
          missingEntries: number;
      }
    | { day: string; kind: 'unknown'; reason: string };

export interface ClassifyOptions {
    /** First day the channel can have data (the sensor's earliestRecord). */
    firstDay: string;
    /** Exclusive upper bound for the forward search, normally today's Vancouver date. */
    endDay: string;
    searchDays?: number;
}

/** Wraps a loader so each day's zip is read once. */
export function cachedLoader(load: EntryIdLoader): EntryIdLoader {
    const cache = new Map<string, Promise<number[] | undefined>>();
    return (day) => {
        let result = cache.get(day);
        if (!result) {
            result = load(day);
            cache.set(day, result);
        }
        return result;
    };
}

export function archiveEntryIdLoader(sensor: SensorConfig): EntryIdLoader {
    return cachedLoader(async (day) => {
        const json = await readArchivedResponse(sensor, day);
        return json ? (json.feeds ?? []).map((feed) => feed.entry_id) : undefined;
    });
}

async function findAnchor(
    day: string,
    step: 1 | -1,
    load: EntryIdLoader,
    options: ClassifyOptions
): Promise<EntryIdAnchor | undefined> {
    const searchDays = options.searchDays ?? DEFAULT_SEARCH_DAYS;
    for (let i = 1; i <= searchDays; i++) {
        const candidate = addDays(day, step * i);
        if (candidate < options.firstDay || candidate >= options.endDay) return undefined;
        const ids = await load(candidate);
        if (ids && ids.length > 0) {
            return { day: candidate, entryId: step === -1 ? Math.max(...ids) : Math.min(...ids) };
        }
    }
    return undefined;
}

export async function classifyMissedDay(
    day: string,
    load: EntryIdLoader,
    options: ClassifyOptions
): Promise<MissedDayClassification> {
    const before = await findAnchor(day, -1, load, options);
    if (!before) {
        return { day, kind: 'unknown', reason: 'no archived entries before it' };
    }
    const after = await findAnchor(day, 1, load, options);
    if (!after) {
        return { day, kind: 'unknown', reason: 'no archived entries after it' };
    }
    if (after.entryId <= before.entryId) {
        return {
            day,
            kind: 'unknown',
            reason: `entry_id went backwards (${before.entryId} on ${before.day}, ${after.entryId} on ${after.day})`,
        };
    }

    // Entries archived strictly between the anchors, including the missed day's own (blank) ones.
    const ids = new Set<number>([before.entryId, after.entryId]);
    for (let d = addDays(before.day, 1); d < after.day; d = addDays(d, 1)) {
        (await load(d))?.forEach((id) => {
            if (id > before.entryId && id < after.entryId) ids.add(id);
        });
    }

    const missingEntries = after.entryId - before.entryId + 1 - ids.size;
    return missingEntries === 0
        ? { day, kind: 'outage', before, after }
        : { day, kind: 'archive-gap', before, after, missingEntries };
}

export async function classifyMissedDays(
    days: string[],
    load: EntryIdLoader,
    options: ClassifyOptions
): Promise<MissedDayClassification[]> {
    const cached = cachedLoader(load);
    const results: MissedDayClassification[] = [];
    for (const day of days) {
        results.push(await classifyMissedDay(day, cached, options));
    }
    return results;
}

export function describeClassification(result: MissedDayClassification): string {
    switch (result.kind) {
        case 'outage':
            return (
                `outage (entry_id ${result.before.entryId} on ${result.before.day} -> ` +
                `${result.after.entryId} on ${result.after.day}, none missing)`
            );
        case 'archive-gap':
            return (
                `ARCHIVE GAP: ${result.missingEntries} entr${result.missingEntries === 1 ? 'y' : 'ies'} missing ` +
                `between entry_id ${result.before.entryId} (${result.before.day}) and ` +
                `${result.after.entryId} (${result.after.day})`
            );
        case 'unknown':
            return `undetermined: ${result.reason}`;
    }
}

export interface SettleDeps {
    getMissedDays: (sensor: SensorConfig) => Promise<string[]>;
    markOutageDays: (sensor: SensorConfig, days: string[]) => Promise<string[]>;
    loader: (sensor: SensorConfig) => EntryIdLoader;
}

export const defaultSettleDeps: SettleDeps = {
    getMissedDays: getMissedDaysForSensor,
    markOutageDays: markSensorOutageDays,
    loader: archiveEntryIdLoader,
};

export interface SettleResult {
    /** Aged-out days moved to outageDays. */
    outages: string[];
    /** Aged-out days that stay missed: archive gaps or undetermined. */
    stillMissed: MissedDayClassification[];
}

/**
 * Classifies the sensor's missed days that are older than the catch-up window (so the daily run
 * no longer retries them), moves confirmed outages to outageDays and returns the rest.
 */
export async function settleAgedMissedDays(
    sensor: SensorConfig,
    now: Date | Temporal.Instant,
    catchUpDays: number = DEFAULT_CATCH_UP_DAYS,
    deps: SettleDeps = defaultSettleDeps
): Promise<SettleResult> {
    const window = defaultArchiveRange(now, catchUpDays);
    const aged = (await deps.getMissedDays(sensor)).filter((day) => day < window.start);
    if (aged.length === 0) {
        return { outages: [], stillMissed: [] };
    }

    const results = await classifyMissedDays(aged, deps.loader(sensor), {
        firstDay: sensor.earliestRecord,
        endDay: window.end,
    });
    const outageDays = results.filter((result) => result.kind === 'outage').map((result) => result.day);
    const outages = outageDays.length > 0 ? await deps.markOutageDays(sensor, outageDays) : [];
    return { outages, stillMissed: results.filter((result) => result.kind !== 'outage') };
}

/** Logs a settle result; aged-out days that are still missed get a warning. */
export function logSettleResult(sensor: SensorConfig, result: SettleResult): void {
    if (result.outages.length > 0) {
        console.log(
            `${sensor.key}: recorded ${result.outages.length} outage day(s) (consecutive entry_ids): ` +
                result.outages.join(', ')
        );
    }
    for (const missed of result.stillMissed) {
        console.warn(
            `Warning: ${sensor.key} ${missed.day} is past the catch-up window and still missed, ` +
                `${describeClassification(missed)}. ` +
                `Retry it with: npm run archiver -- --save-responses --sensor ${sensor.key} ` +
                `${missed.day} ${addDays(missed.day, 1)}`
        );
    }
}
