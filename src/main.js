import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Actor, log } from 'apify';
import { parseInput } from './input.js';
import { createSocrataClient } from './socrata.js';
import { enrichCarrier, resolveInput } from './enrich.js';
import { DeltaStateError, createDeltaTracker } from './delta.js';
import {
    CHARGE_EVENT_NAME, deliveredCarrierKeys, initState, reconcileState, runPipeline, settlePendingCarrier,
} from './pipeline.js';
import {
    createRunControl, createSerialPersister, registerShutdownHandlers, scheduleTimeoutGuard,
} from './run_state.js';

export const STATE_KEY = 'RUN_STATE';
export const SUMMARY_KEY = 'OUTPUT';
const MIGRATION_WAIT_MS = 120_000;

/** Platform-side guard against billing the same carrier twice in one run (a resurrect keeps the run ID). */
export const idempotencyKeyFactory = (runId) => (dotNumber) => `${runId}-${CHARGE_EVENT_NAME}-${dotNumber}`;

/**
 * The KV `OUTPUT` summary, cumulative across resurrected or migrated run segments (counters come from
 * RUN_STATE). `charged` is the exact count of the Actor's own event from the charging manager, loaded from
 * the platform at start, so it survives migrations and resurrects; synthetic `apify-*` events are excluded.
 */
export function buildSummary({
    state, inputs, duplicates, flags = {}, isPpe, chargingManager, startedAt, now = Date.now, status = 'succeeded',
    delta = null,
}) {
    const { counters } = state;
    return {
        actor: 'fmcsa-carrier-enricher',
        vendor: 'VelaGrid Labs',
        chargeEvent: CHARGE_EVENT_NAME,
        status,
        inputs,
        duplicateInputs: duplicates,
        pushed: counters.pushed,
        ok: counters.ok,
        notFound: counters.notFound,
        errors: counters.errors,
        upstreamErrors: counters.upstreamErrors,
        charged: isPpe ? chargingManager.getChargedEventCount(CHARGE_EVENT_NAME) : 0,
        duplicatesSkipped: counters.duplicatesSkipped,
        ...(delta ? {
            deltaSkippedUnchanged: counters.deltaSkippedUnchanged,
            delta: {
                enabled: true,
                stateStoreName: delta.stateStoreName,
                firstRun: delta.firstRun,
                newCount: counters.deltaNew,
                updatedCount: counters.deltaUpdated,
                skippedUnchangedCount: counters.deltaSkippedUnchanged,
                incompleteCheckCount: counters.deltaIncompleteChecks,
            },
        } : {}),
        chargeLimitReached: flags.chargeLimitReached ?? false,
        itemLimitReached: flags.itemLimitReached ?? false,
        awaitingChargeConfirmation: state.pending ? 1 : 0,
        runSegments: state.segments ?? 1,
        elapsedMs: now() - startedAt,
        updatedAt: new Date(now()).toISOString(),
        finishedAt: status === 'running' ? null : new Date(now()).toISOString(),
    };
}

async function loadAllDatasetItems() {
    const dataset = await Actor.openDataset();
    const items = [];
    for (;;) {
        const page = await dataset.getData({
            offset: items.length,
            limit: 1000,
            fields: ['inputType', 'inputValue', 'status', 'dotNumber', 'changeType'],
        });
        items.push(...page.items);
        if (page.items.length < 1000) return items;
    }
}

/**
 * One run segment (a fresh start, a resurrect or a post-migration restart) with every platform dependency
 * injected. Loads RUN_STATE, reconciles it with the dataset, settles a carrier left unconfirmed by a killed
 * segment, registers the aborting/migrating/persistState handlers and the timeout guard, runs the pipeline,
 * and always leaves a durable RUN_STATE and a cumulative OUTPUT.
 */
export async function executeRun({
    items,
    options,
    duplicates = 0,
    isPpe,
    resolve,
    enrich,
    getValue,
    setValue,
    openStateStore = null,
    loadDeliveredItems,
    pushData,
    charge,
    getRemainingBudget = () => Infinity,
    chargingManager,
    on = () => {},
    off = () => {},
    runId = 'local',
    timeoutAt = null,
    logger = log,
    now = Date.now,
    summaryIntervalMs = 5000,
}) {
    const startedAt = now();
    const state = initState((await getValue(STATE_KEY)) ?? {});
    state.segments = (Number.isFinite(state.segments) ? state.segments : 0) + 1;
    // After a migration or resurrection the dataset can be ahead of the last saved state.
    const deliveredItems = await loadDeliveredItems();
    reconcileState(state, deliveredItems, options.stateFilter);
    // The platform's count for this run, loaded by the SDK at start (before this segment charges).
    const platformChargedCount = isPpe ? chargingManager.getChargedEventCount(CHARGE_EVENT_NAME) : null;

    const control = createRunControl();
    let totals = null;
    let status = 'running';
    const deltaInfo = options.deltaMode ? { stateStoreName: options.stateStoreName, firstRun: state.deltaFirstRun ?? null } : null;
    const statePersister = createSerialPersister({
        write: (snapshot) => setValue(STATE_KEY, snapshot),
        snapshot: () => state,
        logger,
        label: STATE_KEY,
    });
    const currentSummary = () => buildSummary({
        state,
        inputs: items.length,
        duplicates,
        flags: totals ?? {},
        isPpe,
        chargingManager,
        startedAt,
        now,
        status: control.stopReason ?? status,
        delta: deltaInfo,
    });
    const summaryPersister = createSerialPersister({
        write: (snapshot) => setValue(SUMMARY_KEY, snapshot),
        snapshot: currentSummary,
        logger,
        label: SUMMARY_KEY,
    });
    const handlers = registerShutdownHandlers({
        on,
        control,
        flushState: statePersister.flush,
        flushSummary: summaryPersister.flush,
        logger,
    });
    const cancelTimeoutGuard = scheduleTimeoutGuard({
        timeoutAt,
        control,
        logger,
        now,
        onHardStop: async () => {
            await control.drain();
            await statePersister.flushSafe();
            await summaryPersister.flushSafe();
        },
    });

    // RUN_STATE on every call (write-ahead and after every charge); OUTPUT at most every few seconds, so even
    // a hard kill leaves a recent cumulative summary behind.
    let lastSummaryAt = now();
    const persist = async () => {
        await statePersister.flush();
        if (now() - lastSummaryAt >= summaryIntervalMs) {
            lastSummaryAt = now();
            summaryPersister.flushSafe();
        }
    };

    try {
        // Record this segment before anything else can happen in it.
        await statePersister.flush();
        let delta = null;
        if (options.deltaMode) {
            const storeName = options.stateStoreName;
            delta = await openStateStore(storeName).then(
                (store) => createDeltaTracker({ store, storeName, runId, now }),
                (err) => { throw new DeltaStateError(`State store "${storeName}" could not be opened (${err?.message ?? err}).`); },
            );
            const { firstRun } = await delta.open();
            // Kept in RUN_STATE: a resurrected first run is still the first run.
            state.deltaFirstRun ??= firstRun;
            deltaInfo.firstRun = state.deltaFirstRun;
        }
        await settlePendingCarrier({
            state,
            deliveredKeys: deliveredCarrierKeys(deliveredItems),
            isPpe,
            charge,
            platformChargedCount,
            persist: statePersister.flush,
            logger,
            delta,
        });
        await summaryPersister.flushSafe();
        logger.info('Starting FMCSA Carrier, Insurance & Risk Bulk Enricher (VelaGrid Labs)', {
            inputs: items.length,
            duplicateInputs: duplicates,
            ...options,
            payPerEvent: isPpe,
            runSegment: state.segments,
            resumedRecords: state.counters.pushed,
        });

        totals = await runPipeline({
            items,
            options,
            state,
            isPpe,
            getRemainingBudget,
            resolve,
            enrich,
            charge,
            pushData,
            persist,
            control,
            track: (promise) => control.track(promise),
            idempotencyKeyFor: idempotencyKeyFactory(runId),
            delta,
            logger,
        });
        status = 'succeeded';
    } catch (err) {
        status = 'failed';
        throw err;
    } finally {
        cancelTimeoutGuard();
        await statePersister.flushSafe();
        await summaryPersister.flushSafe();
        // A later segment in this process registers its own handlers; this one's state is final.
        for (const [event, handler] of Object.entries(handlers)) off(event, handler);
    }
    return { totals, summary: currentSummary(), stopReason: control.stopReason };
}

export async function main() {
    await Actor.init();

    const rawInput = (await Actor.getInput()) ?? {};
    let parsed;
    try {
        parsed = parseInput(rawInput);
    } catch (err) {
        if (err.name !== 'InputError') throw err;
        await Actor.fail(err.message);
        return;
    }
    const { items, options, duplicates } = parsed;

    // Never log the input object: it may hold the secret token.
    const appToken = rawInput.socrataAppToken || process.env.SOCRATA_APP_TOKEN;
    const client = createSocrataClient({ appToken, logger: log });
    if (appToken) log.info('Using a Socrata app token.');

    const chargingManager = Actor.getChargingManager();
    const isPpe = Boolean(chargingManager.getPricingInfo()?.isPayPerEvent);
    const env = Actor.getEnv();

    const runSegment = () => executeRun({
        items,
        options,
        duplicates,
        isPpe,
        resolve: (item) => resolveInput(item, { client, options }),
        enrich: (item, match) => enrichCarrier(item, match, { client, options }),
        getValue: (key) => Actor.getValue(key),
        setValue: (key, value) => Actor.setValue(key, value),
        openStateStore: (name) => Actor.openKeyValueStore(name),
        loadDeliveredItems: loadAllDatasetItems,
        pushData: (record) => Actor.pushData(record),
        charge: ({ eventName, count, idempotencyKey }) => Actor.charge({
            eventName,
            count,
            ...(env.actorRunId ? { idempotencyKey } : {}),
        }),
        getRemainingBudget: () => chargingManager.calculateMaxEventChargeCountWithinLimit(CHARGE_EVENT_NAME),
        chargingManager,
        // The SDK itself calls Actor.reboot() on migrating and Actor.exit() on aborting; these handlers stop new
        // work, let the commit in flight finish, and save RUN_STATE and OUTPUT first.
        on: (event, handler) => Actor.on(event, handler),
        off: (event, handler) => Actor.off(event, handler),
        runId: env.actorRunId ?? 'local',
        timeoutAt: env.timeoutAt ?? null,
        logger: log,
    });
    let summary;
    let stopReason;
    try {
        ({ summary, stopReason } = await runSegment());
        while (stopReason === 'migrating') {
            // Never report a migrated run as finished: on the platform the SDK's Actor.reboot() replaces this
            // container (RUN_STATE and OUTPUT are already saved). If it is still alive after the wait, or when
            // running locally, where reboot is a no-op, resume here as a new segment.
            if (Actor.isAtHome()) await new Promise((r) => { setTimeout(r, MIGRATION_WAIT_MS); });
            log.info('Resuming after the migration event.');
            ({ summary, stopReason } = await runSegment());
        }
    } catch (err) {
        if (!(err instanceof DeltaStateError)) throw err;
        await Actor.fail(`${err.message} Use another stateStoreName, or delete that record or store to start over. `
            + 'Carriers whose saved state could not be read were not delivered or charged.');
        return;
    }
    log.info('Run finished', summary);

    if (summary.ok === 0 && summary.notFound === 0 && summary.upstreamErrors > 0 && !summary.deltaSkippedUnchanged) {
        await Actor.fail('FMCSA data service was unavailable for every lookup. Nothing was charged. Any row filled in '
            + 'from FMCSA\'s backup census (kjg3-diqy) carries status "error" and a warning; re-run for the full records.');
        return;
    }

    const { delta } = summary;
    const delivered = delta
        ? `${delta.newCount} new and ${delta.updatedCount} changed carriers delivered, ${delta.skippedUnchangedCount} unchanged skipped at $0`
            + `${delta.incompleteCheckCount ? ` (${delta.incompleteCheckCount} carriers had checks that did not answer)` : ''}`
        : `${summary.ok} carriers enriched`;
    const message = `${delivered}, ${summary.notFound} not found, ${summary.errors} errors`
        + `${summary.chargeLimitReached ? ' (stopped at your maximum total charge)' : ''}`
        + `${summary.itemLimitReached ? ' (stopped at maxItems)' : ''}`
        + `${stopReason === 'timeout' ? ' (stopped before the run timeout; resurrect the run to continue)' : ''}.`;
    await Actor.exit(message);
}

const isEntryPoint = Boolean(process.argv[1])
    && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntryPoint) {
    main().catch(async (err) => {
        log.exception(err, 'Fatal Actor error');
        await Actor.fail('Fatal Actor error. See the log for details.');
    });
}
