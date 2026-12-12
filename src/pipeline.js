/**
 * Bounded-concurrency dispatcher with Pay-per-Event billing and restart-safe progress.
 *
 * Invariants:
 *  - only `status: "ok"` records are charged, once per USDOT per run;
 *  - a record is written first and charged second, so nobody pays for data they did not receive;
 *  - commits are serialized, so concurrent workers cannot both spend the last budget unit;
 *  - progress can be rebuilt from the dataset, so a stale RUN_STATE cannot cause a duplicate;
 *  - crash safety (T-036): every billable record is announced in RUN_STATE (`pending`) and persisted BEFORE it
 *    is written, and RUN_STATE is persisted again right after its charge. Commits are serialized, so after a
 *    kill at most one record is unconfirmed; the next run segment settles it against the dataset and the
 *    platform's charged count (settlePendingCarrier), so a resurrect never charges or writes a carrier twice
 *    and never leaves a delivered carrier unbilled.
 *  - delta mode (T-048): an unchanged carrier is neither written nor charged. A changed one is written, then its new
 *    state is saved, then it is charged. The state travels in `pending`, so the next segment can finish that step.
 */
import { inputKey } from './input.js';
import { baseRecord } from './enrich.js';
import { settlePendingCommit } from './run_state.js';
import { changeColumns, hasUnavailableChecks } from './delta.js';

export const CHARGE_EVENT_NAME = 'carrier-enriched';
/** Unchanged carriers only move RUN_STATE forward; a lost one is simply checked again, free of charge. */
const UNCHANGED_PER_PERSIST = 25;

export function initState(state) {
    const target = state && typeof state === 'object' ? state : {};
    target.processedKeys ??= {};
    target.counters ??= {};
    for (const name of ['pushed', 'ok', 'notFound', 'errors', 'upstreamErrors', 'charged', 'duplicatesSkipped',
        'deltaNew', 'deltaUpdated', 'deltaSkippedUnchanged', 'deltaIncompleteChecks']) {
        target.counters[name] ??= 0;
    }
    target.pending ??= null;
    return target;
}

/** Keys of billed carriers present in the dataset (what a pending commit is checked against). */
export function deliveredCarrierKeys(datasetItems) {
    return new Set(datasetItems.filter((r) => r.status === 'ok' && r.dotNumber).map((r) => `carrier:${r.dotNumber}`));
}

/**
 * Settle the carrier that was between "announced" and "charge confirmed" when the previous run segment died.
 * reconcileState() has already marked it processed if its row reached the dataset; here it is billed exactly
 * once (see settlePendingCommit). In delta mode its state is saved first, exactly as in a live commit.
 */
export async function settlePendingCarrier({
    state, deliveredKeys, isPpe, charge, platformChargedCount, persist, logger, delta = null,
}) {
    initState(state);
    const { pending } = state;
    if (!pending) return { outcome: 'none', chargedCount: 0, eventChargeLimitReached: false };
    const landed = pending.keys.filter((key) => deliveredKeys.has(key));
    if (delta && landed.length && pending.deltaEntry) await delta.saveRecovered(pending.deltaEntry);
    const result = await settlePendingCommit({
        pending,
        landedCount: landed.length,
        unconfirmedCharges: Number.isFinite(platformChargedCount) ? platformChargedCount - state.counters.charged : 0,
        isPpe,
        charge: ({ count, idempotencyKey }) => charge({
            eventName: CHARGE_EVENT_NAME, count, dotNumber: pending.dotNumber, idempotencyKey,
        }),
    });
    state.counters.charged += result.chargedCount;
    state.pending = null;
    await persist();
    logger?.info(`Resumed USDOT ${pending.dotNumber} from the previous run segment: `
        + `${landed.length ? 'delivered' : 'not delivered'} (${result.outcome.replace('_', ' ')}).`);
    return result;
}

/** Keys that a written record marks as processed. Shared by live commits and restart recovery. */
export function recordKeys(record, key) {
    const keys = [];
    if (record.dotNumber) {
        if (record.status === 'ok') keys.push(`carrier:${record.dotNumber}`);
        else keys.push(`failed:${key}:${record.dotNumber}`);
    }
    // A search yields several carriers, so one carrier row does not complete the query.
    if (record.inputType !== 'search' || !record.dotNumber) keys.push(key);
    return keys;
}

/** Re-apply rows already in the dataset (written after the last RUN_STATE save). */
export function reconcileState(state, datasetItems, stateFilter) {
    initState(state);
    const counts = { ok: 0, notFound: 0, errors: 0, deltaNew: 0, deltaUpdated: 0 };
    for (const record of datasetItems) {
        const key = inputKey(record.inputType, record.inputValue, stateFilter);
        for (const processed of recordKeys(record, key)) state.processedKeys[processed] = record.status;
        if (record.status === 'ok') counts.ok += 1;
        else if (record.status === 'not_found') counts.notFound += 1;
        else counts.errors += 1;
        if (record.changeType === 'new') counts.deltaNew += 1;
        else if (record.changeType === 'updated') counts.deltaUpdated += 1;
    }
    const { counters } = state;
    counters.pushed = Math.max(counters.pushed, datasetItems.length);
    for (const name of Object.keys(counts)) counters[name] = Math.max(counters[name], counts[name]);
    return state;
}

function createMutex() {
    let tail = Promise.resolve();
    return (task) => {
        const run = tail.then(task);
        tail = run.catch(() => {});
        return run;
    };
}

export async function runPipeline({
    items,
    options,
    state,
    isPpe,
    getRemainingBudget,
    resolve,
    enrich,
    charge,
    pushData,
    persist = async () => {},
    control = null,
    track = (promise) => promise,
    idempotencyKeyFor = null,
    delta = null,
    logger = { info: () => {}, warning: () => {} },
}) {
    initState(state);
    const { counters, processedKeys } = state;
    // RUN_STATE must be durable after every charge; a failed write is retried by the next one.
    const persistSafe = () => Promise.resolve(persist(state)).catch((err) => {
        logger.warning(`Could not save RUN_STATE: ${err?.message ?? err}`);
    });
    const commitLock = createMutex();
    let chargeLimitReached = false;
    let itemLimitReached = false;
    let fatalError = null;

    const budgetExhausted = () => isPpe && getRemainingBudget() <= 0;
    const stopped = () => chargeLimitReached || itemLimitReached || fatalError !== null || Boolean(control?.stopped);
    const done = (key) => Object.hasOwn(processedKeys, key);

    /** "No change" must not read as "all checks passed" when a source was down, so these carriers are counted. */
    const noteIncompleteChecks = (record) => {
        if (!hasUnavailableChecks(record)) return;
        counters.deltaIncompleteChecks += 1;
        logger.warning(`USDOT ${record.dotNumber}: some FMCSA checks did not answer; their saved values are kept for the next run.`);
    };

    const commit = (record, key, { upstream = false, verdict = null } = {}) => commitLock(() => track((async () => {
        if (fatalError) return;
        const keys = recordKeys(record, key);
        if (record.status === 'ok' && done(`carrier:${record.dotNumber}`)) {
            counters.duplicatesSkipped += 1;
            return;
        }
        if (counters.pushed >= options.maxItems) {
            itemLimitReached = true;
            return;
        }
        const billable = record.status === 'ok';
        if (billable && (chargeLimitReached || budgetExhausted())) {
            // Not marked as processed: resurrecting with a higher budget picks it up.
            chargeLimitReached = true;
            return;
        }
        if (control?.hardStopped) {
            // Shutdown in progress: not written, not billed, not marked processed; a resume handles it once.
            return;
        }

        const idempotencyKey = idempotencyKeyFor ? idempotencyKeyFor(record.dotNumber) : undefined;
        if (billable && (isPpe || delta)) {
            // Write-ahead: announce the carrier durably before writing it. A failure here is fatal with nothing
            // written or charged.
            state.pending = {
                keys: [`carrier:${record.dotNumber}`],
                idempotencyKey,
                dotNumber: record.dotNumber,
                ...(delta ? { deltaEntry: verdict.entry } : {}),
            };
            await persist(state);
        }
        try {
            await pushData(delta ? { ...changeColumns(verdict ?? {}), ...record } : record);
        } catch (err) {
            // Set synchronously, so a commit already queued behind this one cannot run.
            fatalError ??= err;
            throw err;
        }
        for (const processed of keys) processedKeys[processed] = record.status;
        counters.pushed += 1;

        if (record.status === 'not_found') counters.notFound += 1;
        else if (record.status === 'error') {
            counters.errors += 1;
            if (upstream) counters.upstreamErrors += 1;
        } else {
            counters.ok += 1;
            if (delta) {
                counters[verdict.changeType === 'new' ? 'deltaNew' : 'deltaUpdated'] += 1;
                noteIncompleteChecks(record);
                try {
                    // Before the charge: a carrier is never billed while a later run could still see it as changed.
                    await delta.save(verdict.entry);
                } catch (err) {
                    // Delivered but neither saved nor charged. It stays pending, so a resurrect does both.
                    fatalError ??= err;
                    await persistSafe();
                    throw err;
                }
                if (!isPpe) state.pending = null;
            }
            if (isPpe) {
                let result;
                try {
                    result = await charge({
                        eventName: CHARGE_EVENT_NAME, count: 1, dotNumber: record.dotNumber, idempotencyKey,
                    });
                } catch (err) {
                    // The row is delivered; the charge may or may not have reached the platform. The carrier stays
                    // pending, so a resurrect settles it with the same idempotency key. Set synchronously, so a
                    // commit already queued behind this one cannot run and replace the pending marker.
                    fatalError ??= err;
                    await persistSafe();
                    throw err;
                }
                counters.charged += result?.chargedCount ?? 0;
                state.pending = null;
                if (result?.eventChargeLimitReached) chargeLimitReached = true;
            }
        }
        if (counters.pushed >= options.maxItems) itemLimitReached = true;
        // Immediately after every charge, never only on the periodic persistState event.
        await persistSafe();
    })()));

    /** Delta mode: nothing tracked changed, so the carrier is neither written nor charged. */
    async function skipUnchanged(record, key, verdict) {
        if (done(`carrier:${record.dotNumber}`)) {
            counters.duplicatesSkipped += 1;
            return;
        }
        for (const processed of recordKeys(record, key)) processedKeys[processed] = 'unchanged';
        counters.deltaSkippedUnchanged += 1;
        noteIncompleteChecks(record);
        if (verdict.entryChanged) {
            // Only the baseline moved (for example, old crashes left the window). Losing this save is harmless.
            await delta.save(verdict.entry).catch((err) => {
                logger.warning(`Could not update the saved state of USDOT ${record.dotNumber}: ${err?.message ?? err}`);
            });
        }
        if (counters.deltaSkippedUnchanged % UNCHANGED_PER_PERSIST === 0) await persistSafe();
    }

    async function processItem(item) {
        if (item.error) {
            await commit(baseRecord(item, { status: 'error', warnings: [item.error] }), item.key);
            return;
        }

        let matches;
        try {
            matches = await resolve(item);
        } catch (err) {
            const reason = err?.name === 'UpstreamError' ? err.message : 'Unexpected error while resolving this input.';
            logger.warning(`Lookup failed for ${item.type} "${item.inputValue}": ${reason}`);
            await commit(baseRecord(item, { status: 'error', warnings: [reason] }), item.key, { upstream: true });
            return;
        }

        if (matches.length === 0) {
            await commit(baseRecord(item, { status: 'not_found' }), item.key);
            return;
        }

        for (const match of matches) {
            if (stopped()) return;
            const dot = String(match.row.dot_number).replace(/^0+/, '');
            if (done(`carrier:${dot}`)) {
                counters.duplicatesSkipped += 1;
                logger.info(`USDOT ${dot} (${item.type} "${item.inputValue}") ${processedKeys[`carrier:${dot}`] === 'unchanged' ? 'was already checked and is unchanged' : 'is already in the results'}; not repeated or billed.`);
                continue;
            }
            if (done(`failed:${item.key}:${dot}`)) continue;
            if (budgetExhausted()) {
                chargeLimitReached = true;
                return;
            }

            let record;
            try {
                record = await enrich(item, match);
            } catch (err) {
                logger.warning(`Enrichment failed for USDOT ${dot}: ${err?.name ?? 'Error'}`);
                record = {
                    ...baseRecord(item, { status: 'error', warnings: ['Unexpected error while enriching this carrier.'] }),
                    dotNumber: dot,
                };
            }
            let verdict = null;
            if (delta && record.status === 'ok') {
                verdict = await delta.classify(record);
                if (verdict.changeType === 'unchanged') {
                    await skipUnchanged(record, item.key, verdict);
                    continue;
                }
            }
            await commit(record, item.key, { upstream: record.status === 'error', verdict });
        }
        // Only a fully walked search is complete; DOT and MC keys are set by their record.
        if (!stopped()) processedKeys[item.key] ??= 'done';
    }

    const pending = items.filter((item) => !done(item.key));
    if (counters.pushed >= options.maxItems) itemLimitReached = true;
    if (pending.length && budgetExhausted()) {
        chargeLimitReached = true;
        logger.warning('The run\'s maximum total charge cannot cover a single carrier. Nothing was processed.');
    }

    // Phased by type, so an explicit USDOT or docket lookup always owns its carrier's row rather
    // than losing it to a name search that happened to finish first.
    for (const type of ['dot', 'mc', 'search']) {
        const queue = pending.filter((item) => item.type === type);
        let nextIndex = 0;
        const worker = async () => {
            while (!stopped() && nextIndex < queue.length) {
                const item = queue[nextIndex];
                nextIndex += 1;
                try {
                    await processItem(item);
                } catch (err) {
                    // Storage or charging failures are fatal; let other workers finish their commit.
                    fatalError ??= err;
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(options.maxConcurrency, queue.length) }, worker));
    }
    await persistSafe();
    if (fatalError) throw fatalError;

    if (chargeLimitReached) logger.info('Maximum total charge reached; stopped without processing further carriers.');
    if (itemLimitReached) logger.info(`Reached maxItems=${options.maxItems}; stopped.`);

    return { ...counters, chargeLimitReached, itemLimitReached };
}
