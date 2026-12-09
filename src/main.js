import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Actor, log } from 'apify';
import { parseInput } from './input.js';
import { createSocrataClient } from './socrata.js';
import { enrichCarrier, resolveInput } from './enrich.js';
import { CHARGE_EVENT_NAME, initState, reconcileState, runPipeline } from './pipeline.js';

export const STATE_KEY = 'RUN_STATE';
const PERSIST_INTERVAL_MS = 2000;

/** Throttled RUN_STATE writer. Writes never overlap, so an older snapshot cannot land last. */
export function createStatePersister(state, setValue, { intervalMs = PERSIST_INTERVAL_MS, now = Date.now } = {}) {
    let lastSaved = 0;
    let chain = Promise.resolve();
    const save = ({ force = false } = {}) => {
        if (!force && now() - lastSaved < intervalMs) return chain;
        lastSaved = now();
        chain = chain.catch(() => {}).then(() => setValue(STATE_KEY, structuredClone(state)));
        return chain;
    };
    return save;
}

async function loadAllDatasetItems() {
    const dataset = await Actor.openDataset();
    const items = [];
    for (;;) {
        const page = await dataset.getData({
            offset: items.length,
            limit: 1000,
            fields: ['inputType', 'inputValue', 'status', 'dotNumber'],
        });
        items.push(...page.items);
        if (page.items.length < 1000) return items;
    }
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

    const state = initState((await Actor.getValue(STATE_KEY)) ?? {});
    // After a migration or resurrection the dataset can be ahead of the last saved state.
    reconcileState(state, await loadAllDatasetItems(), options.stateFilter);
    const persist = createStatePersister(state, (key, value) => Actor.setValue(key, value));
    const persistNow = () => persist({ force: true }).catch((err) => log.warning(`Could not save state: ${err.message}`));
    Actor.on('persistState', persistNow);
    Actor.on('migrating', persistNow);
    Actor.on('aborting', persistNow);

    const chargingManager = Actor.getChargingManager();
    const isPpe = Boolean(chargingManager.getPricingInfo()?.isPayPerEvent);
    const { actorRunId } = Actor.getEnv();

    log.info('Starting FMCSA Carrier, Insurance & Risk Bulk Enricher (VelaGrid Labs)', {
        inputs: items.length,
        duplicateInputs: duplicates,
        ...options,
        authenticated: Boolean(appToken),
        payPerEvent: isPpe,
        resumedRecords: state.counters.pushed,
    });

    const startedAt = Date.now();
    const totals = await runPipeline({
        items,
        options,
        state,
        isPpe,
        getRemainingBudget: () => chargingManager.calculateMaxEventChargeCountWithinLimit(CHARGE_EVENT_NAME),
        resolve: (item) => resolveInput(item, { client, options }),
        enrich: (item, match) => enrichCarrier(item, match, { client, options }),
        charge: ({ eventName, count, dotNumber }) => Actor.charge({
            eventName,
            count,
            // Platform-side guard against billing the same carrier twice in one run.
            ...(actorRunId ? { idempotencyKey: `${actorRunId}-${eventName}-${dotNumber}` } : {}),
        }),
        pushData: (record) => Actor.pushData(record),
        persist: (_state, opts) => persist(opts),
        logger: log,
    });

    const summary = {
        actor: 'fmcsa-carrier-enricher',
        vendor: 'VelaGrid Labs',
        chargeEvent: CHARGE_EVENT_NAME,
        inputs: items.length,
        duplicateInputs: duplicates,
        ...totals,
        elapsedMs: Date.now() - startedAt,
        finishedAt: new Date().toISOString(),
    };
    await Actor.setValue('OUTPUT', summary);
    log.info('Run finished', summary);

    if (totals.ok === 0 && totals.notFound === 0 && totals.upstreamErrors > 0) {
        await Actor.fail('FMCSA data service was unavailable for every lookup. Nothing was charged.');
        return;
    }

    const message = `${totals.ok} carriers enriched, ${totals.notFound} not found, ${totals.errors} errors`
        + `${totals.chargeLimitReached ? ' (stopped at your maximum total charge)' : ''}`
        + `${totals.itemLimitReached ? ' (stopped at maxItems)' : ''}.`;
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
