/**
 * Stateful change tracking ("delta mode"): only carriers that are new, or whose key compliance state changed
 * since it was last delivered, are written and billed.
 *
 * State lives in a user-named key-value store: a MANIFEST record plus one small record per carrier
 * (`USDOT-<number>`) holding the tracked VALUES, not hashes, because a monitoring user acts on "what was it,
 * what is it now". One record per carrier also means a save never rewrites other carriers.
 *
 * What counts as a change is decided field by field, because the sources fail independently:
 *  - a field whose source did not answer is never compared and never overwrites the saved value;
 *  - `operatingStatus` and `riskLevel` combine several sources. A missing source can only hide a problem, never
 *    invent one (evaluateRisk adds no points for it), so a WORSE value is a confirmed change even then, while a
 *    better one counts only when every source behind it answered;
 *  - crash counts cover a rolling 24-month window. A falling count is old crashes leaving the window, so it only
 *    lowers the saved baseline; a higher count or a newer latest crash is a change.
 *
 * Crash safety: the pipeline calls save() after the carrier's row is in the dataset and BEFORE it is charged. So
 * whatever the moment of a kill, an undelivered change is never marked as seen, and a charged change is always
 * marked as seen, even for a later scheduled run that cannot see the killed run's own RUN_STATE.
 */
export const DELTA_FORMAT = 1;
export const MANIFEST_KEY = 'MANIFEST';
const ACTOR_NAME = 'velagrid/fmcsa-carrier-enricher';

export const entryKey = (dotNumber) => `USDOT-${dotNumber}`;

export class DeltaStateError extends Error {
    constructor(message) {
        super(message);
        this.name = 'DeltaStateError';
    }
}

/** From best to worst. ACTIVE_UNVERIFIED is ACTIVE with the out-of-service check missing, so it ranks the same. */
const OPERATING_STATUS_RANK = {
    ACTIVE: 0, ACTIVE_UNVERIFIED: 0, AUTHORITY_PENDING: 1, AUTHORITY_INACTIVE: 2, USDOT_INACTIVE: 3, OUT_OF_SERVICE: 4,
};
const RISK_LEVEL_RANK = { LOW: 0, MODERATE: 1, HIGH: 2, CRITICAL: 3 };
const BIPD_PROBLEMS = new Set(['cancelled', 'cancellation_pending', 'not_yet_effective']);

const answered = (section) => section?.status === 'ok';
const differs = (before, now) => before !== now;
const grew = (before, now) => now !== null && (before === null || now > before);

/** Optional checks the user switched on: a risk level is only comparable with one built from the same checks. */
const requestedChecks = (record) => ['insurance', 'revocations', 'crashes']
    .filter((name) => record[name]?.status !== 'skipped').join(',');

/** Did any requested source fail to answer for this record? */
export const hasUnavailableChecks = (record) => record.authorityHistoryStatus === 'unavailable'
    || ['insurance', 'revocations', 'crashes', 'outOfService', 'operatingAuthority'].some((name) => record[name]?.status === 'unavailable');

/** Is operatingStatus final, or could a source that did not answer still make it worse? */
function operatingStatusIsFinal(record) {
    if (!answered(record.outOfService)) return false;
    return record.outOfService.inEffect || record.statusCode !== 'A' || answered(record.operatingAuthority);
}

/**
 * Plain fields: `known` (its source answered), `changed(before, now)`, and `problem(now)`, which decides whether
 * the first answer after an outage is worth delivering (the carrier was delivered earlier without this check).
 */
const PLAIN_FIELDS = [
    {
        field: 'outOfService.inEffect',
        label: 'Federal out-of-service order in effect',
        known: (r) => answered(r.outOfService),
        value: (r) => r.outOfService.inEffect,
        changed: differs,
        problem: (now) => now === true,
    },
    {
        field: 'outOfService.activeOrderCount',
        label: 'Out-of-service orders in effect',
        known: (r) => answered(r.outOfService),
        value: (r) => r.outOfService.activeOrderCount,
        changed: differs,
    },
    {
        // Catches an order issued and rescinded between two runs, and a rescinded order replaced by a new one.
        field: 'outOfService.rescindedOrderCount',
        label: 'Rescinded out-of-service orders',
        known: (r) => answered(r.outOfService),
        value: (r) => r.outOfService.rescindedOrderCount,
        changed: grew,
    },
    {
        field: 'insurance.bipdStatus',
        label: 'BIPD insurance',
        known: (r) => answered(r.insurance),
        value: (r) => r.insurance.bipdStatus,
        changed: differs,
        problem: (now) => BIPD_PROBLEMS.has(now),
    },
    {
        field: 'crashes.count',
        label: 'Crashes (24 months)',
        known: (r) => answered(r.crashes),
        value: (r) => r.crashes.count,
        changed: grew,
    },
    {
        // A new crash on the day an old one leaves the window keeps the count equal.
        field: 'crashes.recent.0.reportDate',
        label: 'Latest crash date',
        known: (r) => answered(r.crashes),
        value: (r) => r.crashes.recent[0]?.reportDate ?? null,
        changed: grew,
    },
];

const RANKED_FIELDS = [
    { field: 'operatingStatus', label: 'Operating status', rank: OPERATING_STATUS_RANK, comparable: operatingStatusIsFinal },
    {
        field: 'riskLevel',
        label: 'Risk level',
        rank: RISK_LEVEL_RANK,
        comparable: (record) => !hasUnavailableChecks(record),
    },
];

/** Dotted paths into the record, in the order changes are reported. */
export const TRACKED_FIELDS = Object.freeze(['operatingStatus', 'riskLevel', ...PLAIN_FIELDS.map((f) => f.field)]);

const show = (value) => {
    if (value === null || value === undefined) return 'none on file';
    if (typeof value === 'boolean') return value ? 'yes' : 'no';
    return String(value);
};

/**
 * Compare an `ok` record with the carrier's saved state.
 *
 * @param {object} record enriched record with status "ok"
 * @param {object | null} saved the carrier's stored entry, or null if it was never delivered through the store
 * @returns {{ changeType: 'new' | 'updated' | 'unchanged', changes: object[], entry: object, entryChanged: boolean }}
 *          `entry` is the state to save once the row is delivered (or, for "unchanged", to save when
 *          `entryChanged`: only the baseline moved)
 */
export function classifyCarrier(record, saved) {
    const checks = requestedChecks(record);
    const before = saved?.values ?? {};
    const values = {};
    const changes = [];
    const report = ({ field, label }, previousValue, currentValue) => {
        changes.push({ field, label, previousValue: previousValue ?? null, currentValue });
    };

    for (const tracked of RANKED_FIELDS) {
        const { field, rank, comparable } = tracked;
        const now = record[field];
        const previous = before[field];
        if (previous === undefined) {
            // Saved as delivered. If a source was missing, the real value can only be worse, which is reported later.
            values[field] = now;
            continue;
        }
        const step = (rank[now] ?? 0) - (rank[previous] ?? 0);
        // Switching a check off can lower the risk level without anything changing at the carrier.
        const sameBasis = field !== 'riskLevel' || saved.checks === checks;
        if (step > 0 || (step < 0 && comparable(record) && sameBasis)) report(tracked, previous, now);
        values[field] = step > 0 || comparable(record) ? now : previous;
    }

    for (const tracked of PLAIN_FIELDS) {
        const { field, known, value, changed, problem } = tracked;
        const hasSaved = Object.hasOwn(before, field);
        if (!known(record)) {
            if (hasSaved) values[field] = before[field];
            continue;
        }
        const now = value(record);
        values[field] = now;
        if (!saved) continue;
        // First answer for a carrier delivered earlier without this check: a clean one is only a baseline.
        if (hasSaved ? changed(before[field], now) : problem?.(now)) report(tracked, before[field], now);
    }

    const entry = {
        format: DELTA_FORMAT,
        dotNumber: record.dotNumber,
        savedAt: record.fetchedAt,
        // The checks behind the saved risk level, so they move only together with it.
        checks: saved && hasUnavailableChecks(record) && !changes.some((c) => c.field === 'riskLevel') ? saved.checks : checks,
        values,
    };
    let changeType = 'new';
    if (saved) changeType = changes.length ? 'updated' : 'unchanged';
    const entryChanged = !saved || saved.checks !== entry.checks
        || TRACKED_FIELDS.some((field) => before[field] !== values[field]);
    return { changeType, changes, entry, entryChanged };
}

/** The change columns of one output row. Rows that are not a delivered carrier carry empty ones. */
export function changeColumns({ changeType = null, changes = [] } = {}) {
    let changeSummary = null;
    if (changeType === 'new') changeSummary = 'First delivery through this state store';
    else if (changes.length) {
        changeSummary = changes.map((c) => `${c.label}: ${show(c.previousValue)} -> ${show(c.currentValue)}`).join('; ');
    }
    return { changeType, changedFields: changes.map((c) => c.field), changes, changeSummary };
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * @param {{
 *   store: { getValue: (key: string) => Promise<any>, setValue: (key: string, value: any) => Promise<unknown> },
 *   storeName: string,
 *   runId?: string,
 *   now?: () => number,
 * }} options
 */
export function createDeltaTracker({ store, storeName, runId = 'local', now = Date.now }) {
    const readEntry = async (dotNumber) => {
        const key = entryKey(dotNumber);
        const saved = (await store.getValue(key)) ?? null;
        if (saved === null) return null;
        if (!isObject(saved) || !isObject(saved.values) || saved.dotNumber !== dotNumber || saved.format !== DELTA_FORMAT) {
            // Never read as "new": that would bill the carrier again.
            throw new DeltaStateError(`Record "${key}" in state store "${storeName}" is damaged or was not written by this Actor version.`);
        }
        return saved;
    };

    return {
        /** Check that the store belongs to this Actor. @returns {Promise<{ firstRun: boolean }>} */
        async open() {
            const manifest = (await store.getValue(MANIFEST_KEY)) ?? null;
            if (manifest !== null && (!isObject(manifest) || manifest.actor !== ACTOR_NAME)) {
                throw new DeltaStateError(`State store "${storeName}" is already used by something else.`);
            }
            if (manifest !== null && manifest.format !== DELTA_FORMAT) {
                throw new DeltaStateError(`State store "${storeName}" was written by another version of this Actor.`);
            }
            const at = new Date(now()).toISOString();
            await store.setValue(MANIFEST_KEY, {
                actor: ACTOR_NAME,
                format: DELTA_FORMAT,
                trackedFields: TRACKED_FIELDS,
                createdAt: manifest?.createdAt ?? at,
                lastRunAt: at,
                lastRunId: runId,
            });
            return { firstRun: manifest === null };
        },

        classify: async (record) => classifyCarrier(record, await readEntry(record.dotNumber)),

        /** Call only once the carrier's row is in the dataset (or when only the baseline moved). */
        save: (entry) => store.setValue(entryKey(entry.dotNumber), entry),

        /** Save the entry of a killed segment's last row, unless a later run has saved a newer one since. */
        async saveRecovered(entry) {
            const current = await readEntry(entry.dotNumber);
            if (current && current.savedAt > entry.savedAt) return;
            await store.setValue(entryKey(entry.dotNumber), entry);
        },
    };
}
