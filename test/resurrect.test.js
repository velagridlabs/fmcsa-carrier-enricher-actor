/**
 * T-036 kill + resurrect regression suite (field benchmark 2026-12-09, §2 #1 and §3 #4).
 *
 * Two other Actors double-billed after a timeout + resurrect because processed-item state was only
 * saved on the SDK's periodic `persistState` event. This suite proves, for every point at which a
 * run can die (with concurrent workers), that a resurrected run produces 0 duplicate PPE charges,
 * 0 duplicate dataset rows, no delivered-but-unbilled carrier, and an OUTPUT whose `charged`
 * equals the charging manager's count. `persistState` is NEVER fired here.
 *
 * The fake platform mirrors what matters on Apify:
 * - the key-value store and dataset survive a kill; a dead process writes nothing more;
 * - a charge is registered by the platform before the client sees the response, and the platform
 *   deduplicates charges by idempotency key within a run (a resurrect keeps the run ID);
 * - the SDK counts a charge locally before calling the platform, and a new segment's charging
 *   manager starts from the platform's count for the run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CHARGE_EVENT_NAME } from '../src/pipeline.js';
import { STATE_KEY, SUMMARY_KEY, executeRun } from '../src/main.js';
import { baseRecord } from '../src/enrich.js';
import { parseInput } from '../src/input.js';

const RUN_ID = 'Rz9TestRun0000001';
const quiet = { info() {}, warning() {}, error() {}, debug() {} };
const clone = (v) => (v === undefined || v === null ? null : JSON.parse(JSON.stringify(v)));
const hang = () => new Promise(() => {});
const OK_DOTS = Array.from({ length: 25 }, (_, i) => String(1000 + i));
const MISSING = ['900001', '900002', '900003']; // not_found: delivered free
const INPUT = { dotNumbers: [...OK_DOTS.slice(0, 10), ...MISSING, ...OK_DOTS.slice(10)], maxConcurrency: 3 };
const keyOf = (dot) => `${RUN_ID}-${CHARGE_EVENT_NAME}-${dot}`;

function createPlatform() {
    return {
        kv: new Map(),
        dataset: [],
        /** idempotencyKey -> count actually billed by the platform */
        ledger: new Map(),
        chargeRequests: [],
        get billed() { return [...this.ledger.values()].reduce((a, b) => a + b, 0); },
    };
}

/** Start one run segment (one container) against a shared platform. */
function startSegment(platform, {
    killAt = Infinity, hooks = {}, budget = Infinity, timeoutAt = null, ioMs = 0, input = INPUT, chargeThrows = null,
} = {}) {
    const handlers = new Map();
    let killResolve;
    let steps = 0;
    const proc = {
        dead: false,
        steps: () => steps,
        killed: new Promise((r) => { killResolve = r; }),
        kill() {
            if (!proc.dead) {
                proc.dead = true;
                killResolve();
            }
        },
        persistStateEvents: 0,
        async emit(event) {
            if (event === 'persistState') proc.persistStateEvents += 1;
            await Promise.all((handlers.get(event) ?? []).map((h) => h({})));
        },
    };
    // One I/O step (platform or FMCSA API): the process may die here; once dead, nothing lands.
    const step = async () => {
        if (proc.dead) return hang();
        steps += 1;
        if (steps === killAt) proc.kill();
        if (ioMs) await new Promise((r) => { setTimeout(r, ioMs); });
        if (proc.dead) return hang();
        return undefined;
    };
    let localCharged = platform.billed; // a new segment's charging manager starts from the platform
    const chargingManager = { getChargedEventCount: (name) => (name === CHARGE_EVENT_NAME ? localCharged : 0) };
    const { items, options, duplicates } = parseInput(input);

    const done = executeRun({
        items,
        options,
        duplicates,
        isPpe: true,
        resolve: async (item) => {
            await step();
            return item.value.startsWith('9') ? [] : [{ row: { dot_number: item.value }, docketNumber: null, warnings: [] }];
        },
        enrich: async (item, match) => {
            await step();
            return { ...baseRecord(item, { status: 'ok' }), dotNumber: match.row.dot_number, legalName: `CARRIER ${match.row.dot_number}` };
        },
        getValue: async (key) => { await step(); return clone(platform.kv.get(key)); },
        setValue: async (key, value) => {
            await step();
            platform.kv.set(key, clone(value));
            hooks.afterSetValue?.(key, value, proc);
            await step();
        },
        loadDeliveredItems: async () => { await step(); return clone(platform.dataset); },
        pushData: async (record) => {
            await step();
            platform.dataset.push(clone(record));
            hooks.afterPush?.(record, proc);
            await step();
        },
        charge: async ({ eventName, count, idempotencyKey }) => {
            assert.equal(eventName, CHARGE_EVENT_NAME);
            await step();
            localCharged += Math.min(count, budget - localCharged); // SDK: counted before the API call
            platform.chargeRequests.push(idempotencyKey);
            if (!platform.ledger.has(idempotencyKey)) platform.ledger.set(idempotencyKey, count);
            hooks.afterPlatformCharge?.(idempotencyKey, proc, count);
            await step(); // the response travelling back
            if (chargeThrows?.(idempotencyKey)) throw new Error('charge response lost');
            return { chargedCount: count, eventChargeLimitReached: budget - localCharged <= 0 };
        },
        getRemainingBudget: () => budget - localCharged,
        chargingManager,
        on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
        off: (event, handler) => handlers.set(event, (handlers.get(event) ?? []).filter((h) => h !== handler)),
        runId: RUN_ID,
        timeoutAt,
        logger: quiet,
    });
    return { proc, done };
}

async function runSegment(platform, options) {
    const segment = startSegment(platform, options);
    const outcome = await Promise.race([
        segment.done.then((r) => ({ finished: true, result: r }), (error) => ({ finished: true, error })),
        segment.proc.killed.then(() => ({ finished: false })),
    ]);
    return { ...segment, ...outcome };
}

function assertExactlyOnce(platform, { okDots = OK_DOTS, missing = MISSING } = {}) {
    const ok = platform.dataset.filter((r) => r.status === 'ok');
    const free = platform.dataset.filter((r) => r.status !== 'ok');
    assert.equal(new Set(ok.map((r) => r.dotNumber)).size, ok.length, '0 duplicate carrier rows');
    assert.equal(new Set(free.map((r) => r.inputValue)).size, free.length, '0 duplicate not_found rows');
    assert.deepEqual(ok.map((r) => r.dotNumber).sort(), [...okDots].sort(), 'every carrier delivered');
    assert.deepEqual(free.map((r) => r.inputValue).sort(), [...missing].sort(), 'every not_found delivered');
    assert.equal(platform.billed, ok.length, 'one billed event per delivered carrier');
    for (const dot of okDots) assert.equal(platform.ledger.get(keyOf(dot)), 1, `billed exactly once: ${dot}`);
    for (const dot of missing) assert.equal(platform.ledger.has(keyOf(dot)), false, `never billed: ${dot}`);
    assert.equal(platform.kv.get(STATE_KEY).pending, null, 'no unconfirmed carrier left');
    const output = platform.kv.get(SUMMARY_KEY);
    assert.equal(output.charged, platform.billed, 'OUTPUT.charged equals the platform-billed count');
    assert.equal(output.ok, ok.length);
    assert.equal(output.notFound, free.length);
}

async function killAndResurrect(options) {
    const platform = createPlatform();
    const first = await runSegment(platform, options);
    let segments = 1;
    let last = first;
    while (!last.finished || last.error || last.result?.stopReason) {
        segments += 1;
        assert.ok(segments < 6, 'run converges');
        last = await runSegment(platform, {});
        assert.equal(last.proc.persistStateEvents, 0);
    }
    return { platform, first, last, segments };
}

test('kill after the write-ahead announcement, before the row is written', async () => {
    let writes = 0;
    const { platform, first } = await killAndResurrect({
        hooks: { afterSetValue: (key, value, proc) => { if (key === STATE_KEY && value.pending && (writes += 1) === 6) proc.kill(); } },
    });
    assert.equal(first.finished, false);
    assertExactlyOnce(platform);
});

test('kill after the row landed, before the charge: billed once on resume, never written twice', async () => {
    let pushes = 0;
    const { platform } = await killAndResurrect({
        hooks: { afterPush: (record, proc) => { if (record.status === 'ok' && (pushes += 1) === 8) proc.kill(); } },
    });
    assertExactlyOnce(platform);
});

test('kill after the platform registered the charge, before the response: not charged again', async () => {
    let charges = 0;
    const { platform } = await killAndResurrect({
        hooks: { afterPlatformCharge: (_k, proc) => { if ((charges += 1) === 8) proc.kill(); } },
    });
    assertExactlyOnce(platform);
    assert.equal(new Set(platform.chargeRequests).size, platform.chargeRequests.length, 'no repeat charge request');
});

test('kill -9 at every single I/O step of a concurrent run, then resurrect: 0 duplicate charges, 0 duplicate rows', async () => {
    const reference = await runSegment(createPlatform(), {});
    const total = reference.proc.steps();
    assert.ok(total > 100, String(total));
    for (let killAt = 1; killAt <= total; killAt += 1) {
        const { platform, first } = await killAndResurrect({ killAt });
        assert.equal(first.finished, false, `killed at step ${killAt}`);
        assertExactlyOnce(platform);
    }
});

test('a double kill (during the resurrect itself) still converges exactly once', async () => {
    const platform = createPlatform();
    let pushes = 0;
    await runSegment(platform, { hooks: { afterPush: (r, proc) => { if (r.status === 'ok' && (pushes += 1) === 4) proc.kill(); } } });
    await runSegment(platform, { hooks: { afterPlatformCharge: (_k, proc) => proc.kill() } });
    const last = await runSegment(platform, {});
    assert.equal(last.finished, true);
    assertExactlyOnce(platform);
    assert.equal(platform.kv.get(SUMMARY_KEY).runSegments, 3);
});

test('aborting: workers stop, the commit in flight finishes, RUN_STATE and OUTPUT are written, resurrect completes once', async () => {
    const platform = createPlatform();
    let charges = 0;
    const first = await runSegment(platform, {
        hooks: { afterPlatformCharge: (_k, proc) => { if ((charges += 1) === 10) proc.emit('aborting'); } },
    });
    assert.equal(first.result.stopReason, 'aborted');
    const output = platform.kv.get(SUMMARY_KEY);
    assert.equal(output.status, 'aborted');
    const ok = platform.dataset.filter((r) => r.status === 'ok').length;
    assert.ok(ok >= 10 && ok < OK_DOTS.length, String(ok));
    assert.equal(output.charged, platform.billed);
    assert.equal(output.ok, ok);
    assert.equal(platform.kv.get(STATE_KEY).pending, null);

    await runSegment(platform, {});
    assertExactlyOnce(platform);
    assert.equal(platform.kv.get(SUMMARY_KEY).status, 'succeeded');
    assert.equal(platform.kv.get(SUMMARY_KEY).runSegments, 2);
});

test('migrating: state and OUTPUT are saved, the next segment continues without repeats', async () => {
    const platform = createPlatform();
    let pushes = 0;
    const first = await runSegment(platform, {
        hooks: { afterPush: (_r, proc) => { if ((pushes += 1) === 6) proc.emit('migrating'); } },
    });
    assert.equal(first.result.stopReason, 'migrating');
    assert.equal(platform.kv.get(SUMMARY_KEY).status, 'migrating');
    await runSegment(platform, {});
    assertExactlyOnce(platform);
});

test('timeout: the guard stops before the hard timeout and writes OUTPUT; resurrect completes once', async () => {
    const platform = createPlatform();
    const first = await runSegment(platform, { timeoutAt: Date.now() + 200, ioMs: 5 });
    assert.equal(first.result.stopReason, 'timeout');
    const output = platform.kv.get(SUMMARY_KEY);
    assert.equal(output.status, 'timeout');
    assert.ok(platform.dataset.length < OK_DOTS.length + MISSING.length, String(platform.dataset.length));
    assert.equal(output.charged, platform.billed);
    await runSegment(platform, {});
    assertExactlyOnce(platform);
});

test('a lost charge response fails the run; the resurrect settles it without a second charge', async () => {
    const platform = createPlatform();
    let charges = 0;
    const first = await runSegment(platform, { chargeThrows: () => (charges += 1) === 5 });
    assert.match(first.error?.message ?? '', /charge response lost/);
    assert.equal(platform.kv.get(STATE_KEY).pending.keys.length, 1);
    await runSegment(platform, {});
    assertExactlyOnce(platform);
    assert.equal(new Set(platform.chargeRequests).size, platform.chargeRequests.length, 'no repeat charge request');
});

test('budget limit across a resurrect: never billed beyond it, never billed twice', async () => {
    const platform = createPlatform();
    let pushes = 0;
    await runSegment(platform, { budget: 12, hooks: { afterPush: (r, proc) => { if (r.status === 'ok' && (pushes += 1) === 6) proc.kill(); } } });
    const second = await runSegment(platform, { budget: 12 });
    assert.equal(second.result.totals.chargeLimitReached, true);
    const ok = platform.dataset.filter((r) => r.status === 'ok');
    assert.equal(ok.length, 12);
    assert.equal(new Set(ok.map((r) => r.dotNumber)).size, 12);
    assert.equal(platform.billed, 12);
    assert.equal(platform.kv.get(SUMMARY_KEY).charged, 12);
});

test('RUN_STATE is persisted right after every charge, without any persistState event', async () => {
    const platform = createPlatform();
    const snapshots = [];
    let charges = 0;
    const segment = await runSegment(platform, {
        hooks: {
            afterPlatformCharge: () => { charges += 1; },
            afterSetValue: (key, value) => { if (key === STATE_KEY) snapshots.push({ charges, value: clone(value) }); },
        },
    });
    assert.equal(segment.proc.persistStateEvents, 0);
    assert.equal(charges, OK_DOTS.length);
    for (let n = 1; n <= charges; n += 1) {
        const after = snapshots.find((s) => s.charges === n);
        assert.ok(after, `state written after charge ${n}`);
        assert.equal(after.value.pending, null);
        assert.equal(after.value.counters.charged, n);
    }
});
