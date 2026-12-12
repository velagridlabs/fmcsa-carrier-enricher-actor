/**
 * T-048 delta mode across runs, through executeRun and the real resolve/enrich code; only the platform and FMCSA
 * are fakes. The named state stores survive every run, the dataset / RUN_STATE / billing ledger belong to one run
 * (a resurrect keeps the run, a scheduled run gets a new one). See resurrect.test.js for the platform model.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CHARGE_EVENT_NAME } from '../src/pipeline.js';
import { STATE_KEY, SUMMARY_KEY, executeRun } from '../src/main.js';
import { enrichCarrier, resolveInput } from '../src/enrich.js';
import { DeltaStateError, entryKey } from '../src/delta.js';
import { parseInput } from '../src/input.js';
import { UpstreamError } from '../src/socrata.js';
import { censusRow, fakeClient, insuranceRow } from './helpers.js';

const quiet = { info() {}, warning() {}, error() {}, debug() {} };
const clone = (v) => (v === undefined || v === null ? null : JSON.parse(JSON.stringify(v)));
const hang = () => new Promise(() => {});
const down = new UpstreamError('FMCSA data service returned HTTP 503.');
const STORE = 'weekly-carriers';

/** The user's account: named stores plus a run counter. */
const createAccount = () => ({ stores: new Map(), runs: 0 });
const createRun = (account) => {
    account.runs += 1;
    return { id: `run${account.runs}`, kv: new Map(), dataset: [], ledger: new Map(), get billed() { return this.ledger.size; } };
};

/** FMCSA as it answers today: `facts[dot]` overrides single datasets; USDOT numbers starting with 9 do not exist. */
function fmcsa(facts = {}, outage = {}) {
    const dotOf = (params) => /\d{4,}/.exec(params.dot_number ?? params.$where)[0].replace(/^0+/, '');
    const dataset = (name, fallback) => (params) => {
        if (outage[name]) throw outage[name];
        return facts[dotOf(params)]?.[name] ?? fallback;
    };
    return fakeClient({
        census: (params) => {
            if (params.dot_number) return params.dot_number.startsWith('9') ? [] : [censusRow({ dot_number: params.dot_number })];
            return (facts.search ?? []).map((dot) => censusRow({ dot_number: dot }));
        },
        insurance: dataset('insurance', [insuranceRow()]),
        outOfService: dataset('outOfService', []),
        crashes: (params) => {
            if (outage.crashes) throw outage.crashes;
            return params.$select.startsWith('count(') ? [{ crash_count: facts[dotOf(params)]?.crashes ?? '0' }] : [];
        },
        authority: dataset('authority', []),
        authorityHistory: dataset('authorityHistory', []),
        revocations: dataset('revocations', []),
    });
}
const OOS = { outOfService: [{ oos_date: '20261201', oos_reason: 'UNSAT/UNFIT' }] };
const CANCELLED = { insurance: [insuranceRow(), insuranceRow({ ins_form_code: 'BMC-35', effective_date: '20261201' })] };

function startSegment(account, run, {
    input, client = fmcsa(), killAt = Infinity, hooks = {}, budget = Infinity, isPpe = true, failSave = null,
}) {
    let steps = 0;
    let killResolve;
    const proc = {
        dead: false,
        steps: () => steps,
        killed: new Promise((r) => { killResolve = r; }),
        kill() { proc.dead = true; killResolve(); },
    };
    const step = async () => {
        if (proc.dead) return hang();
        steps += 1;
        if (steps === killAt) proc.kill();
        return proc.dead ? hang() : undefined;
    };
    let localCharged = run.billed;
    const { items, options, duplicates } = parseInput(input);
    const done = executeRun({
        items,
        options,
        duplicates,
        isPpe,
        resolve: async (item) => { await step(); return resolveInput(item, { client, options }); },
        enrich: async (item, match) => { await step(); return enrichCarrier(item, match, { client, options }); },
        getValue: async (key) => { await step(); return clone(run.kv.get(key)); },
        setValue: async (key, value) => { await step(); run.kv.set(key, clone(value)); await step(); },
        openStateStore: async (name) => {
            await step();
            if (!account.stores.has(name)) account.stores.set(name, new Map());
            const kv = account.stores.get(name);
            return {
                getValue: async (key) => { await step(); return clone(kv.get(key)); },
                setValue: async (key, value) => {
                    await step();
                    if (failSave?.(key)) throw new Error('storage unavailable');
                    kv.set(key, clone(value));
                    hooks.afterSave?.(key, proc);
                    await step();
                },
            };
        },
        loadDeliveredItems: async () => { await step(); return clone(run.dataset); },
        pushData: async (record) => { await step(); run.dataset.push(clone(record)); hooks.afterPush?.(record, proc); await step(); },
        charge: async ({ idempotencyKey }) => {
            await step();
            localCharged += 1;
            run.ledger.set(idempotencyKey, 1);
            hooks.afterCharge?.(idempotencyKey, proc);
            await step();
            return { chargedCount: 1, eventChargeLimitReached: budget - localCharged <= 0 };
        },
        getRemainingBudget: () => budget - localCharged,
        chargingManager: { getChargedEventCount: (name) => (name === CHARGE_EVENT_NAME ? localCharged : 0) },
        runId: run.id,
        logger: quiet,
    });
    return { proc, done };
}

async function segment(account, run, options) {
    const { proc, done } = startSegment(account, run, options);
    const outcome = await Promise.race([
        done.then((result) => ({ finished: true, result }), (error) => ({ finished: true, error })),
        proc.killed.then(() => ({ finished: false })),
    ]);
    return { proc, ...outcome, output: run.kv.get(SUMMARY_KEY) };
}

/** One complete scheduled run. */
async function scheduledRun(account, options) {
    const run = createRun(account);
    const { error, output } = await segment(account, run, options);
    if (error) throw error;
    return { run, output, rows: run.dataset, billed: run.billed, dots: run.dataset.filter((r) => r.status === 'ok').map((r) => r.dotNumber).sort() };
}

const DOTS = Array.from({ length: 8 }, (_, i) => String(1000 + i));
const input = (extra = {}) => ({ dotNumbers: [...DOTS, '900001'], deltaMode: true, stateStoreName: STORE, maxConcurrency: 3, ...extra });
const savedValues = (account, name = STORE) => Object.fromEntries([...account.stores.get(name)]
    .filter(([key]) => key !== 'MANIFEST').map(([key, entry]) => [key, entry.values]));

test('first run delivers everything, an identical run delivers no carrier and bills $0', async () => {
    const account = createAccount();
    const first = await scheduledRun(account, { input: input() });
    assert.deepEqual(first.dots, DOTS);
    assert.equal(first.billed, DOTS.length);
    assert.ok(first.rows.filter((r) => r.status === 'ok').every((r) => r.changeType === 'new' && r.changes.length === 0));
    assert.deepEqual(first.output.delta, {
        enabled: true, stateStoreName: STORE, firstRun: true, newCount: 8, updatedCount: 0, skippedUnchangedCount: 0, incompleteCheckCount: 0,
    });

    const second = await scheduledRun(account, { input: input() });
    assert.deepEqual(second.dots, []);
    assert.equal(second.billed, 0);
    assert.equal(second.output.charged, 0);
    assert.equal(second.output.deltaSkippedUnchanged, 8);
    assert.equal(second.output.delta.firstRun, false);
    // A number that matches nothing is still reported, free, in both runs.
    for (const { rows } of [first, second]) {
        const missing = rows.filter((r) => r.status === 'not_found');
        assert.equal(missing.length, 1);
        assert.deepEqual([missing[0].changeType, missing[0].changes, missing[0].changeSummary], [null, [], null]);
    }
    assert.equal(account.stores.get(STORE).has(entryKey('900001')), false);
});

test('a later run delivers and bills only the new and the changed carriers, and says what changed', async () => {
    const account = createAccount();
    await scheduledRun(account, { input: input() });
    const client = fmcsa({ 1001: OOS, 1004: CANCELLED, 1006: { crashes: '3' } });
    const second = await scheduledRun(account, { input: input({ dotNumbers: [...DOTS, '2000'] }), client });
    assert.deepEqual(second.dots, ['1001', '1004', '1006', '2000']);
    assert.equal(second.billed, 4);
    const byDot = Object.fromEntries(second.rows.map((r) => [r.dotNumber, r]));
    assert.equal(byDot[2000].changeType, 'new');
    assert.deepEqual(byDot[1004].changes.find((c) => c.field === 'insurance.bipdStatus'), {
        field: 'insurance.bipdStatus', label: 'BIPD insurance', previousValue: 'active', currentValue: 'cancelled',
    });
    assert.deepEqual(byDot[1006].changedFields, ['crashes.count']);
    assert.match(byDot[1001].changeSummary, /^Operating status: ACTIVE -> OUT_OF_SERVICE; /);
    assert.deepEqual([second.output.delta.newCount, second.output.delta.updatedCount, second.output.deltaSkippedUnchanged], [1, 3, 5]);
    // Delivered once, not on every run while it lasts; the way back is a change again.
    assert.equal((await scheduledRun(account, { input: input(), client })).billed, 0);
    assert.deepEqual((await scheduledRun(account, { input: input(), client: fmcsa({ 1004: CANCELLED, 1006: { crashes: '3' } }) })).dots, ['1001']);
});

test('a source outage delivers nothing, bills nothing, keeps the saved state and is counted', async () => {
    for (const source of ['outOfService', 'insurance', 'crashes']) {
        const account = createAccount();
        const facts = { 1001: OOS, 1002: CANCELLED, 1003: { crashes: '4' } };
        await scheduledRun(account, { input: input(), client: fmcsa(facts) });
        const before = savedValues(account);
        const during = await scheduledRun(account, { input: input(), client: fmcsa(facts, { [source]: down }) });
        assert.deepEqual([during.dots, during.billed], [[], 0], source);
        assert.equal(during.output.delta.incompleteCheckCount, 8);
        assert.deepEqual(savedValues(account), before, source);
        const after = await scheduledRun(account, { input: input(), client: fmcsa(facts) });
        assert.deepEqual([after.dots, after.billed], [[], 0], `${source} back`);
    }
});

test('a carrier whose lookup failed completely is a free error row and keeps its saved state', async () => {
    const account = createAccount();
    await scheduledRun(account, { input: input() });
    const before = savedValues(account);
    const outage = Object.fromEntries(['insurance', 'outOfService', 'crashes', 'authority', 'authorityHistory', 'revocations'].map((k) => [k, down]));
    const run = await scheduledRun(account, { input: input(), client: fmcsa({}, outage) });
    assert.equal(run.billed, 0);
    assert.ok(run.rows.filter((r) => r.dotNumber).every((r) => r.status === 'error' && r.changeType === null));
    assert.deepEqual(savedValues(account), before);
    assert.equal((await scheduledRun(account, { input: input() })).billed, 0);
});

test('two state stores do not mix', async () => {
    const account = createAccount();
    await scheduledRun(account, { input: input({ stateStoreName: 'list-a' }) });
    const b = await scheduledRun(account, { input: input({ stateStoreName: 'list-b' }) });
    assert.deepEqual([b.dots, b.output.delta.firstRun], [DOTS, true]);
    const client = fmcsa({ 1001: OOS });
    assert.deepEqual((await scheduledRun(account, { input: input({ stateStoreName: 'list-a' }), client })).dots, ['1001']);
    assert.equal(savedValues(account, 'list-b')['USDOT-1001'].operatingStatus, 'ACTIVE');
    assert.deepEqual((await scheduledRun(account, { input: input({ stateStoreName: 'list-b' }), client })).dots, ['1001']);
});

test('deltaMode off: no state store is opened, and rows and OUTPUT have no delta fields', async () => {
    const account = createAccount();
    for (let i = 0; i < 2; i += 1) {
        const run = await scheduledRun(account, { input: { dotNumbers: [...DOTS, '900001'] } });
        assert.deepEqual([run.dots, run.billed], [DOTS, DOTS.length], 'every run delivers and bills every carrier');
        assert.ok(run.rows.every((r) => !Object.keys(r).some((key) => /^change/.test(key))));
        assert.ok(!Object.keys(run.output).some((key) => /delta/i.test(key)));
    }
    assert.equal(account.stores.size, 0);
});

test('one carrier reached by several inputs is checked, delivered and billed once', async () => {
    const account = createAccount();
    const both = { dotNumbers: ['1000'], searchQueries: ['Example Carriers'], deltaMode: true, stateStoreName: STORE };
    const first = await scheduledRun(account, { input: both, client: fmcsa({ search: ['1000', '1001'] }) });
    assert.deepEqual([first.dots, first.billed], [['1000', '1001'], 2]);
    const second = await scheduledRun(account, { input: both, client: fmcsa({ search: ['1000', '1001', '1002'] }) });
    assert.deepEqual([second.dots, second.billed, second.output.deltaSkippedUnchanged], [['1002'], 1, 2]);
});

test('a change not delivered because of the budget or maxItems is delivered by the next run', async () => {
    const changedFacts = fmcsa({ 1001: OOS, 1003: OOS, 1005: OOS });
    for (const limit of [{ budget: 1 }, { input: input({ dotNumbers: DOTS, maxItems: 1 }) }]) {
        const account = createAccount();
        await scheduledRun(account, { input: input() });
        const limited = await scheduledRun(account, { input: input(), client: changedFacts, ...limit });
        assert.deepEqual([limited.dots.length, limited.billed], [1, 1]);
        const rest = await scheduledRun(account, { input: input(), client: changedFacts });
        assert.deepEqual([...limited.dots, ...rest.dots].sort(), ['1001', '1003', '1005']);
        assert.equal(rest.billed, 2);
    }
});

test('a damaged saved record stops the run instead of billing the carrier again as new', async () => {
    const account = createAccount();
    await scheduledRun(account, { input: input() });
    account.stores.get(STORE).set(entryKey('1003'), { hello: 1 });
    const run = createRun(account);
    const { error } = await segment(account, run, { input: input() });
    assert.ok(error instanceof DeltaStateError);
    assert.equal(run.billed, 0);
});

test('a state store that cannot be written stops before the charge; the resurrect saves and bills once', async () => {
    const account = createAccount();
    await scheduledRun(account, { input: input() });
    const client = fmcsa({ 1002: OOS });
    const run = createRun(account);
    const { error } = await segment(account, run, { input: input(), client, failSave: (key) => key === entryKey('1002') });
    assert.match(error.message, /storage unavailable/);
    assert.equal(run.billed, 0);
    await segment(account, run, { input: input(), client });
    assert.equal(run.billed, 1);
    assert.equal(run.dataset.filter((r) => r.dotNumber === '1002').length, 1);
    assert.equal((await scheduledRun(account, { input: input(), client })).billed, 0);
});

// ---------- Kills

const CHANGED = ['1001', '1004', '2000'];
const KILL_INPUT = input({ dotNumbers: ['1000', '1001', '1004', '2000', '900001'] });
const killClient = () => fmcsa({ 1001: OOS, 1004: CANCELLED });

async function accountBeforeChange() {
    const account = createAccount();
    await scheduledRun(account, { input: input() });
    return account;
}
const countOf = (runs, dot) => ({
    rows: runs.flatMap((r) => r.dataset).filter((r) => r.status === 'ok' && r.dotNumber === dot).length,
    charges: runs.flatMap((r) => [...r.ledger.keys()]).filter((key) => key.endsWith(`-${dot}`)).length,
});

test('kill at every I/O step, then resurrect: each change is delivered once and billed once', async () => {
    for (const isPpe of [true, false]) {
        const reference = await accountBeforeChange();
        const clean = await segment(reference, createRun(reference), { input: KILL_INPUT, client: killClient(), isPpe });
        assert.ok(clean.proc.steps() > 40, String(clean.proc.steps()));
        for (let killAt = 1; killAt <= clean.proc.steps(); killAt += 1) {
            const account = await accountBeforeChange();
            const run = createRun(account);
            assert.equal((await segment(account, run, { input: KILL_INPUT, client: killClient(), killAt, isPpe })).finished, false);
            const resumed = await segment(account, run, { input: KILL_INPUT, client: killClient(), isPpe });
            assert.equal(resumed.error, undefined, `step ${killAt}`);
            for (const dot of CHANGED) assert.deepEqual(countOf([run], dot), { rows: 1, charges: isPpe ? 1 : 0 }, `step ${killAt}, ${dot}`);
            assert.deepEqual(countOf([run], '1000'), { rows: 0, charges: 0 });
            assert.equal(run.dataset.length, 4);
            assert.equal(run.kv.get(STATE_KEY).pending, null);
            assert.equal(resumed.output.charged, run.billed);
            assert.deepEqual([resumed.output.delta.newCount, resumed.output.delta.updatedCount, resumed.output.deltaSkippedUnchanged], [1, 2, 1]);
            assert.deepEqual(savedValues(account), savedValues(reference), `saved state after step ${killAt}`);
            const next = await scheduledRun(account, { input: KILL_INPUT, client: killClient(), isPpe });
            assert.deepEqual([next.dots, next.billed], [[], 0], `next run after step ${killAt}`);
        }
    }
});

test('kill at every I/O step without a resurrect: the next scheduled run loses no change and never bills one twice', async () => {
    const reference = await accountBeforeChange();
    const total = (await segment(reference, createRun(reference), { input: KILL_INPUT, client: killClient() })).proc.steps();
    for (let killAt = 1; killAt <= total; killAt += 1) {
        const account = await accountBeforeChange();
        const killed = createRun(account);
        await segment(account, killed, { input: KILL_INPUT, client: killClient(), killAt });
        const next = await scheduledRun(account, { input: KILL_INPUT, client: killClient() });
        for (const dot of CHANGED) {
            const { rows, charges } = countOf([killed, next.run], dot);
            assert.ok(rows >= 1, `step ${killAt}: the change of ${dot} was delivered`);
            assert.ok(charges <= 1, `step ${killAt}: ${dot} billed ${charges} times`);
        }
        assert.deepEqual(savedValues(account), savedValues(reference), `saved state after step ${killAt}`);
    }
});

test('a killed run resurrected after a newer run has saved newer state does not turn it back', async () => {
    const account = await accountBeforeChange();
    const killed = createRun(account);
    // Dies with the out-of-service row in its dataset, before its state was saved.
    await segment(account, killed, {
        input: input({ dotNumbers: ['1001'] }),
        client: fmcsa({ 1001: OOS }),
        hooks: { afterPush: (_r, proc) => proc.kill() },
    });
    await new Promise((r) => { setTimeout(r, 5); });
    const rescinded = fmcsa({ 1001: { outOfService: [{ oos_date: '20261201', rescind_date: '20261205', oos_reason: 'UNSAT/UNFIT' }] } });
    const newer = await scheduledRun(account, { input: input({ dotNumbers: ['1001'] }), client: rescinded });
    assert.deepEqual(newer.dots, ['1001']);
    await segment(account, killed, { input: input({ dotNumbers: ['1001'] }), client: rescinded });
    assert.equal(savedValues(account)['USDOT-1001'].operatingStatus, 'ACTIVE');
    assert.equal((await scheduledRun(account, { input: input({ dotNumbers: ['1001'] }), client: rescinded })).billed, 0);
});
