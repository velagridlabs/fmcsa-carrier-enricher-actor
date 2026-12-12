// T-048 delta mode, field rules: what counts as a change, and what a source that did not answer may never do.
import test from 'node:test';
import assert from 'node:assert/strict';
import { enrichCarrier } from '../src/enrich.js';
import { DeltaStateError, TRACKED_FIELDS, changeColumns, classifyCarrier, createDeltaTracker, entryKey } from '../src/delta.js';
import { DEFAULT_STATE_STORE_NAME, STATE_STORE_NAME_PATTERN, parseInput } from '../src/input.js';
import { UpstreamError } from '../src/socrata.js';
import { ASOF, censusRow, fakeClient, insuranceRow } from './helpers.js';

const DOT = '264184';
const ITEM = { type: 'dot', inputValue: DOT, value: DOT, key: `dot:${DOT}` };
const ALL = { includeInsurance: true, includeRevocations: true, includeCrashes: true };
const down = new UpstreamError('FMCSA data service returned HTTP 503.');
const oos = (overrides = {}) => ({ dot_number: DOT, oos_date: '20261201', oos_reason: 'UNSAT/UNFIT', status: 'ACTIVE', ...overrides });
const bmc35 = (date) => insuranceRow({ ins_form_code: 'BMC-35', effective_date: date, trans_date: '20261101' });
const authority = (status) => [{ docket_number: 'MC133655', usdot_number: DOT, op_auth_type: 'Motor Carrier of Property', op_auth_status: status }];
const crashes = (count, latest) => (params) => (params.$select.startsWith('count(')
    ? [{ crash_count: String(count), fatalities: '0', injuries: '0', tow_aways: '0' }]
    : (count ? [{ crash_id: `${count}`, report_date: latest, report_state: 'WI' }] : []));

const record = (handlers = {}, { census = {}, options = {}, asOf = ASOF } = {}) => enrichCarrier(
    ITEM,
    { row: censusRow({ classdef: 'AUTHORIZED FOR HIRE', ...census }), docketNumber: null, warnings: [] },
    { client: fakeClient({ insurance: [insuranceRow()], ...handlers }), options: { ...ALL, ...options }, asOf },
);
const baseline = async (handlers, extra) => classifyCarrier(await record(handlers, extra), null).entry;
const changed = (verdict) => Object.fromEntries(verdict.changes.map((c) => [c.field, [c.previousValue, c.currentValue]]));

test('first delivery is "new" with every tracked value saved; the same carrier again is unchanged', async () => {
    const first = classifyCarrier(await record(), null);
    assert.equal(first.changeType, 'new');
    assert.deepEqual(first.changes, []);
    assert.deepEqual(Object.keys(first.entry.values).sort(), [...TRACKED_FIELDS].sort());
    const again = classifyCarrier(await record(), first.entry);
    assert.equal(again.changeType, 'unchanged');
    assert.equal(again.entryChanged, false);
});

test('out-of-service order added: reports status, risk level and order, with previous and current values', async () => {
    const verdict = classifyCarrier(await record({ outOfService: [oos()] }), await baseline());
    assert.equal(verdict.changeType, 'updated');
    assert.deepEqual(changed(verdict), {
        operatingStatus: ['ACTIVE', 'OUT_OF_SERVICE'],
        riskLevel: ['LOW', 'CRITICAL'],
        'outOfService.inEffect': [false, true],
        'outOfService.activeOrderCount': [0, 1],
    });
    assert.deepEqual(changeColumns(verdict), {
        changeType: 'updated',
        changedFields: ['operatingStatus', 'riskLevel', 'outOfService.inEffect', 'outOfService.activeOrderCount'],
        changes: verdict.changes,
        changeSummary: 'Operating status: ACTIVE -> OUT_OF_SERVICE; Risk level: LOW -> CRITICAL; '
            + 'Federal out-of-service order in effect: no -> yes; Out-of-service orders in effect: 0 -> 1',
    });
});

test('out-of-service order rescinded, and one replaced by another between two runs', async () => {
    const before = await baseline({ outOfService: [oos()] });
    const rescinded = classifyCarrier(await record({ outOfService: [oos({ rescind_date: '20261205' })] }), before);
    assert.deepEqual(changed(rescinded)['outOfService.inEffect'], [true, false]);
    assert.deepEqual(changed(rescinded).operatingStatus, ['OUT_OF_SERVICE', 'ACTIVE']);
    const replaced = classifyCarrier(await record({
        outOfService: [oos({ rescind_date: '20261205' }), oos({ oos_date: '20261206' })],
    }), before);
    assert.deepEqual(changed(replaced), { 'outOfService.rescindedOrderCount': [0, 1] });
});

test('BIPD transitions: active, cancellation pending, cancelled, unfiled and back', async () => {
    const states = {
        active: [insuranceRow()],
        cancellation_pending: [insuranceRow(), bmc35('20270115')],
        cancelled: [insuranceRow(), bmc35('20261201')],
        unfiled: [],
    };
    for (const [from, fromRows] of Object.entries(states)) {
        const saved = await baseline({ insurance: fromRows });
        for (const [to, toRows] of Object.entries(states)) {
            const verdict = classifyCarrier(await record({ insurance: toRows }), saved);
            if (from === to) assert.equal(verdict.changeType, 'unchanged');
            else assert.deepEqual(changed(verdict)['insurance.bipdStatus'], [from, to]);
        }
    }
});

test('operating status: USDOT deactivated, authority lost and restored', async () => {
    const saved = await baseline({ authority: authority('Active') });
    const lost = classifyCarrier(await record({ authority: authority('Inactive') }), saved);
    assert.deepEqual(changed(lost).operatingStatus, ['ACTIVE', 'AUTHORITY_INACTIVE']);
    const restored = classifyCarrier(await record({ authority: authority('Active') }), lost.entry);
    assert.deepEqual(changed(restored).operatingStatus, ['AUTHORITY_INACTIVE', 'ACTIVE']);
    const inactive = classifyCarrier(await record({ authority: authority('Active') }, { census: { status_code: 'I' } }), saved);
    assert.deepEqual(changed(inactive).operatingStatus, ['ACTIVE', 'USDOT_INACTIVE']);
});

test('crashes: more crashes or a newer one is a change; old crashes leaving the window only lower the baseline', async () => {
    const saved = await baseline({ crashes: crashes(5, '20261001') });
    const more = classifyCarrier(await record({ crashes: crashes(6, '20261120') }), saved);
    assert.deepEqual(changed(more), { 'crashes.count': [5, 6], 'crashes.recent.0.reportDate': ['2026-10-01', '2026-11-20'] });
    const swapped = classifyCarrier(await record({ crashes: crashes(5, '20261120') }), saved);
    assert.deepEqual(changed(swapped), { 'crashes.recent.0.reportDate': ['2026-10-01', '2026-11-20'] });

    const fewer = classifyCarrier(await record({ crashes: crashes(3, '20261001') }), saved);
    assert.equal(fewer.changeType, 'unchanged');
    assert.equal(fewer.entryChanged, true);
    assert.equal(fewer.entry.values['crashes.count'], 3);
    const next = classifyCarrier(await record({ crashes: crashes(4, '20261001') }), fewer.entry);
    assert.deepEqual(changed(next), { 'crashes.count': [3, 4] });
});

test('risk level shift alone is a change; a score move inside the same level is not', async () => {
    const saved = await baseline();
    const webmail = classifyCarrier(await record({}, { census: { email_address: 'x@gmail.com' } }), saved);
    assert.equal(webmail.changeType, 'unchanged');
    const riskier = classifyCarrier(await record({}, { census: { safety_rating: 'U' } }), saved);
    assert.deepEqual(changed(riskier), { riskLevel: ['LOW', 'HIGH'] });
});

test('a source that does not answer is never a change and never overwrites the saved state', async () => {
    // Worst case: everything that can look "better" when its source is missing.
    const handlers = {
        outOfService: [oos()],
        insurance: [insuranceRow(), bmc35('20261201')],
        crashes: crashes(60, '20261001'),
        authority: authority('Inactive'),
        revocations: [{ usdot_number: DOT, order1_serve_date: '20261101', order1_type_desc: 'INVOLUNTARY REVOCATION' }],
    };
    for (const setup of [handlers, { ...handlers, outOfService: [] }, {}]) {
        const saved = await baseline(setup);
        for (const source of ['outOfService', 'insurance', 'crashes', 'authority', 'revocations', 'authorityHistory']) {
            const verdict = classifyCarrier(await record({ ...setup, [source]: down }), saved);
            assert.equal(verdict.changeType, 'unchanged', source);
            assert.deepEqual(verdict.entry.values, saved.values, source);
            assert.equal(verdict.entryChanged, false, source);
            const back = classifyCarrier(await record(setup), verdict.entry);
            assert.equal(back.changeType, 'unchanged', `${source} back`);
        }
    }
});

test('a confirmed change is still reported while another source is down, and is not repeated when it is back', async () => {
    const saved = await baseline();
    const verdict = classifyCarrier(await record({ outOfService: [oos()], insurance: down }), saved);
    assert.deepEqual(changed(verdict).operatingStatus, ['ACTIVE', 'OUT_OF_SERVICE']);
    assert.deepEqual(changed(verdict).riskLevel, ['LOW', 'CRITICAL']);
    assert.equal(verdict.entry.values['insurance.bipdStatus'], 'active', 'good value kept');
    assert.equal(classifyCarrier(await record({ outOfService: [oos()] }), verdict.entry).changeType, 'unchanged');
});

test('delivered first with a check missing: a clean first answer is a free baseline, a problem is delivered', async () => {
    const saved = await baseline({ insurance: down, outOfService: down, crashes: down });
    assert.equal(saved.values.operatingStatus, 'ACTIVE_UNVERIFIED');
    assert.equal(Object.hasOwn(saved.values, 'insurance.bipdStatus'), false);
    const clean = classifyCarrier(await record({ crashes: crashes(2, '20261001') }), saved);
    assert.equal(clean.changeType, 'unchanged');
    assert.equal(clean.entryChanged, true);
    assert.deepEqual(Object.keys(clean.entry.values).sort(), [...TRACKED_FIELDS].sort());
    const problem = classifyCarrier(await record({ outOfService: [oos()], insurance: [insuranceRow(), bmc35('20261201')] }), saved);
    assert.deepEqual(changed(problem), {
        operatingStatus: ['ACTIVE_UNVERIFIED', 'OUT_OF_SERVICE'],
        riskLevel: ['LOW', 'CRITICAL'],
        'outOfService.inEffect': [null, true],
        'insurance.bipdStatus': [null, 'cancelled'],
    });
});

test('switching an optional check off is not a change; switching one on reports only what it makes worse', async () => {
    const cancelled = { insurance: [insuranceRow(), bmc35('20261201')] };
    const saved = await baseline(cancelled);
    assert.equal(saved.values.riskLevel, 'MODERATE');
    const off = classifyCarrier(await record(cancelled, { options: { includeInsurance: false } }), saved);
    assert.equal(off.changeType, 'unchanged');
    assert.equal(off.entry.values['insurance.bipdStatus'], 'cancelled');

    const without = await baseline(cancelled, { options: { includeInsurance: false } });
    const on = classifyCarrier(await record(cancelled), without);
    assert.deepEqual(changed(on), { riskLevel: ['LOW', 'MODERATE'], 'insurance.bipdStatus': [null, 'cancelled'] });
    assert.equal(classifyCarrier(await record(), without).changeType, 'unchanged', 'a clean first answer is free');
});

test('tracker: refuses a foreign store or a damaged record instead of billing the carrier as new', async () => {
    const kv = new Map();
    const store = { getValue: async (k) => kv.get(k) ?? null, setValue: async (k, v) => { kv.set(k, v); } };
    const tracker = createDeltaTracker({ store, storeName: 'watch' });
    assert.deepEqual(await tracker.open(), { firstRun: true });
    assert.deepEqual(await tracker.open(), { firstRun: false });
    for (const bad of ['text', [], { format: 1 }, { format: 1, dotNumber: '1', values: {} }, { format: 2, dotNumber: DOT, values: {} }]) {
        kv.set(entryKey(DOT), bad);
        await assert.rejects(tracker.classify(await record()), DeltaStateError);
    }
    kv.set('MANIFEST', { actor: 'openfda-510k-recall-actor', format: 1 });
    await assert.rejects(tracker.open(), DeltaStateError);
});

test('input: deltaMode is opt-in and strict, stateStoreName is validated even when delta mode is off', () => {
    const parse = (extra) => parseInput({ dotNumbers: [DOT], ...extra }).options;
    assert.equal(Object.hasOwn(parse({}), 'deltaMode'), false);
    assert.equal(Object.hasOwn(parse({ deltaMode: false, stateStoreName: 'abc' }), 'stateStoreName'), false);
    assert.equal(parse({ deltaMode: true }).stateStoreName, DEFAULT_STATE_STORE_NAME);
    assert.equal(parse({ deltaMode: true, stateStoreName: ' my-carriers ' }).stateStoreName, 'my-carriers');
    assert.match(DEFAULT_STATE_STORE_NAME, new RegExp(STATE_STORE_NAME_PATTERN));
    for (const bad of ['true', 1, {}]) assert.throws(() => parse({ deltaMode: bad }), { name: 'InputError' });
    for (const bad of ['ab', 'a'.repeat(64), '-abc', 'abc-', 'a b c', 'a/b/c', '../x', 'a_b', 'user~store', 'default', 'DEFAULT', 5, 'é-store']) {
        assert.throws(() => parse({ stateStoreName: bad }), { name: 'InputError' }, String(bad));
    }
});
