import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baseRecord } from '../src/enrich.js';
import { parseInput } from '../src/input.js';
import { createSerialPersister } from '../src/run_state.js';
import { CHARGE_EVENT_NAME, reconcileState, runPipeline } from '../src/pipeline.js';
import { UpstreamError } from '../src/socrata.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** In-memory platform: dataset, charges and a budget measured in events. */
function platform({ budget = Infinity, resolveMap = {}, enrichStatus = {} } = {}) {
    const dataset = [];
    const charges = [];
    return {
        dataset,
        charges,
        run(input, { state = {}, isPpe = true, ...overrides } = {}) {
            const { items, options } = parseInput(input);
            return runPipeline({
                items,
                options,
                state,
                isPpe,
                getRemainingBudget: () => budget - charges.length,
                resolve: async (item) => {
                    await tick();
                    const spec = resolveMap[item.inputValue] ?? [item.inputValue];
                    if (spec instanceof Error) throw spec;
                    return spec.map((dot) => ({ row: { dot_number: dot }, warnings: [] }));
                },
                enrich: async (item, match) => {
                    await tick();
                    const status = enrichStatus[match.row.dot_number] ?? 'ok';
                    return { ...baseRecord(item, { status }), dotNumber: match.row.dot_number };
                },
                charge: async (event) => {
                    charges.push(event);
                    return { chargedCount: 1, eventChargeLimitReached: charges.length >= budget };
                },
                pushData: async (record) => { await tick(); dataset.push(record); },
                ...overrides,
            });
        },
    };
}

const dots = (n) => Array.from({ length: n }, (_, i) => String(i + 1));

test('only ok records are charged: not_found, invalid and upstream failures are free', async () => {
    const p = platform({
        resolveMap: { 2: [], 3: new UpstreamError('FMCSA data service returned HTTP 503.') },
        enrichStatus: { 4: 'error' },
    });
    const totals = await p.run({ dotNumbers: ['1', '2', '3', '4', 'abc'] });
    assert.equal(p.dataset.length, 5);
    assert.deepEqual(p.charges.map((c) => [c.eventName, c.dotNumber]), [[CHARGE_EVENT_NAME, '1']]);
    assert.deepEqual([totals.ok, totals.notFound, totals.errors, totals.charged], [1, 1, 3, 1]);
    assert.equal(totals.upstreamErrors, 2);
});

test('one carrier reached through several inputs is written and charged once', async () => {
    const p = platform({ resolveMap: { 'MC-9': ['7'], acme: ['7', '8'] } });
    const totals = await p.run({ dotNumbers: ['7'], mcNumbers: ['MC-9'], searchQueries: ['acme'], maxConcurrency: 3 });
    assert.deepEqual(p.dataset.map((r) => r.dotNumber).sort(), ['7', '8']);
    assert.equal(p.charges.length, 2);
    assert.equal(totals.duplicatesSkipped, 2);
});

test('explicit lookups keep their row even when a name search could finish first', async () => {
    const p = platform({ resolveMap: { 'MC-9': ['8'], acme: ['7', '8', '9'] } });
    await p.run({ dotNumbers: ['7'], mcNumbers: ['MC-9'], searchQueries: ['acme'], maxConcurrency: 10 }, {
        resolve: async (item) => {
            if (item.type !== 'search') await new Promise((resolve) => setTimeout(resolve, 15));
            const found = { dot: ['7'], mc: ['8'], search: ['7', '8', '9'] }[item.type];
            return found.map((dot) => ({ row: { dot_number: dot }, warnings: [] }));
        },
    });
    assert.deepEqual(p.dataset.map((r) => [r.inputType, r.dotNumber]), [['dot', '7'], ['mc', '8'], ['search', '9']]);
});

test('stops cleanly at the charge limit without delivering unpaid records', async () => {
    const p = platform({ budget: 3 });
    const state = {};
    const totals = await p.run({ dotNumbers: dots(20), maxConcurrency: 8 }, { state });
    assert.equal(p.charges.length, 3);
    assert.equal(p.dataset.filter((r) => r.status === 'ok').length, 3);
    assert.equal(totals.chargeLimitReached, true);
    assert.equal(Object.keys(state.processedKeys).filter((k) => k.startsWith('carrier:')).length, 3);
});

test('an already exhausted budget processes nothing', async () => {
    const p = platform({ budget: 0 });
    const totals = await p.run({ dotNumbers: dots(3) });
    assert.equal(p.dataset.length, 0);
    assert.equal(totals.chargeLimitReached, true);
});

test('eventChargeLimitReached from charge() stops the run', async () => {
    const p = platform();
    const totals = await p.run({ dotNumbers: dots(10), maxConcurrency: 4 }, {
        charge: async (event) => { p.charges.push(event); return { chargedCount: 1, eventChargeLimitReached: true }; },
    });
    assert.equal(p.charges.length, 1);
    assert.equal(p.dataset.length, 1);
    assert.equal(totals.chargeLimitReached, true);
});

test('without pay-per-event nothing is charged and everything is delivered', async () => {
    const p = platform({ budget: 0 });
    const totals = await p.run({ dotNumbers: dots(5) }, { isPpe: false });
    assert.equal(p.dataset.length, 5);
    assert.equal(p.charges.length, 0);
    assert.equal(totals.charged, 0);
});

test('maxItems caps the number of records', async () => {
    const p = platform();
    const totals = await p.run({ dotNumbers: dots(10), maxItems: 4, maxConcurrency: 5 });
    assert.equal(p.dataset.length, 4);
    assert.equal(p.charges.length, 4);
    assert.equal(totals.itemLimitReached, true);
});

test('resuming with saved RUN_STATE never repeats records or charges', async () => {
    const input = { dotNumbers: dots(6), searchQueries: ['acme'], maxConcurrency: 2 };
    const p = platform({ resolveMap: { acme: ['100', '101', '102'] }, budget: 4 });
    const state = {};
    await p.run(input, { state });
    assert.equal(p.dataset.length, 4);

    const resumed = platform({ resolveMap: { acme: ['100', '101', '102'] } });
    const restored = JSON.parse(JSON.stringify(state));
    const totals = await resumed.run(input, { state: restored });
    const all = [...p.dataset, ...resumed.dataset].map((r) => r.dotNumber);
    assert.equal(all.length, 9);
    assert.equal(new Set(all).size, 9);
    assert.equal(p.charges.length + resumed.charges.length, 9);
    assert.equal(totals.ok, 9);

    const third = platform();
    await third.run(input, { state: restored });
    assert.equal(third.dataset.length, 0);
});

test('a lost RUN_STATE is rebuilt from the dataset, including searches cut off midway', async () => {
    const input = {
        dotNumbers: ['1', '2', 'abc'], mcNumbers: ['MC-5'], searchQueries: ['acme'], stateFilter: 'TX', maxConcurrency: 1,
    };
    const resolveMap = { 2: [], 'MC-5': ['50'], acme: ['100', '101', '102'] };
    const complete = platform({ resolveMap, enrichStatus: { 100: 'error' } });
    await complete.run(input);
    assert.equal(complete.dataset.length, 7);

    // Pretend the process died after six rows, with nothing saved.
    const survived = complete.dataset.slice(0, 6);
    const state = reconcileState({}, survived, 'TX');
    const resumed = platform({ resolveMap, enrichStatus: { 100: 'error' } });
    await resumed.run(input, { state });
    assert.deepEqual(resumed.dataset.map((r) => r.dotNumber), ['102']);
    assert.equal(resumed.charges.length, 1);
    assert.equal(state.counters.pushed, 7);
});

test('a failed dataset write is not charged and is retried on resume', async () => {
    const p = platform();
    const state = {};
    await assert.rejects(p.run({ dotNumbers: ['1'] }, {
        state,
        pushData: async () => { throw new Error('storage down'); },
    }), /storage down/);
    assert.equal(p.charges.length, 0);
    await p.run({ dotNumbers: ['1'] }, { state });
    assert.equal(p.charges.length, 1);
});

test('a failed charge call never leads to a second delivery', async () => {
    const p = platform();
    const state = {};
    await assert.rejects(p.run({ dotNumbers: ['1'] }, {
        state,
        charge: async () => { throw new Error('charge api down'); },
    }), /charge api down/);
    await p.run({ dotNumbers: ['1'] }, { state });
    assert.equal(p.dataset.length, 1);
});

test('serial persister: writes never overlap, queued writes coalesce and carry the latest state', async () => {
    const writes = [];
    const state = { n: 1 };
    let release;
    const gate = new Promise((r) => { release = r; });
    const persister = createSerialPersister({ write: async (v) => { await gate; writes.push(v.n); }, snapshot: () => state });
    const first = persister.flush();
    await new Promise((r) => { setImmediate(r); });
    state.n = 2;
    const second = persister.flush();
    state.n = 3;
    const third = persister.flush();
    release();
    await Promise.all([first, second, third]);
    assert.deepEqual(writes, [1, 3]);
    assert.equal(second, third);
});
