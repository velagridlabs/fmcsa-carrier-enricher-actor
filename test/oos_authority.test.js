/**
 * T-033 regressions: federal out-of-service orders (p2mt-9ige) and operating authority (inys-ebih).
 *
 * Field benchmark 2026-12-09: 10 of 11 carriers under a live federal OOS order were rated LOW or MODERATE and
 * labelled "Active". Rows mirror the live shapes verified on 2026-12-10: ISO dates, unpadded text USDOTs,
 * `status` = the USDOT number's status, `rescind_date` absent while the order is in effect.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    AUTHORITY_INACTIVE_STATUS_LABEL, AUTHORITY_PENDING_STATUS_LABEL, enrichCarrier, headlineStatusLabel, OOS_STATUS_LABEL,
} from '../src/enrich.js';
import { parseInput } from '../src/input.js';
import {
    deriveOperatingStatus,
    normalizeAuthority,
    normalizeCarrier,
    normalizeInsurance,
    normalizeOutOfService,
} from '../src/normalize.js';
import { CHARGE_EVENT_NAME, runPipeline } from '../src/pipeline.js';
import { authorityByDot, outOfServiceByDot } from '../src/queries.js';
import { evaluateRisk, OOS_MIN_SCORE } from '../src/risk.js';
import { buildUrl, UpstreamError } from '../src/socrata.js';
import { DELTA_COLUMNS, ASOF, censusRow, fakeClient, insuranceRow } from './helpers.js';

const schema = JSON.parse(fs.readFileSync(new URL('../.actor/dataset_schema.json', import.meta.url)));

const oosRow = (overrides = {}) => Object.fromEntries(Object.entries({
    dot_number: '3919006',
    legal_name: 'G XPRESS INC',
    oos_date: '2026-07-05',
    oos_reason: 'New Entrant Revoked - Refusal of Audit/No Contact',
    status: 'ACTIVE',
    ...overrides,
}).filter(([, v]) => v !== undefined));

const rescindedRow = (overrides = {}) => oosRow({
    oos_date: '2023-05-20', rescind_date: '2023-08-01', oos_reason: '90 day failure to pay fine', ...overrides,
});

const authRow = (status = 'Active', overrides = {}) => ({
    docket_number: 'MC1242646',
    usdot_number: '3919006',
    op_auth_type: 'Motor Carrier of Property (Except Household Goods)',
    op_auth_status: status,
    min_cov_amount: '750000.000000000000000000',
    bipd_file: '750000.000000000000000000',
    ...overrides,
});

/** Established (1985), 50-unit, for-hire fleet: earns both stability credits, scores 0 LOW on census alone. */
const fleet = (overrides = {}) => censusRow({ dot_number: '3919006', classdef: 'AUTHORIZED FOR HIRE', ...overrides });

const risk = (record, extra = {}) => evaluateRisk({ record, ...extra }, { asOf: ASOF });
const codes = (result) => result.riskFlags.map((f) => f.code);

// --- p2mt-9ige parsing ---------------------------------------------------------------------------------------

test('an order without a rescind date is in effect', () => {
    const s = normalizeOutOfService([oosRow()]);
    assert.equal(s.status, 'ok');
    assert.equal(s.inEffect, true);
    assert.equal(s.activeOrderCount, 1);
    assert.equal(s.latestOrderDate, '2026-07-05');
    assert.match(s.latestOrderReason, /Refusal of Audit/);
});

test('a rescinded order is history only', () => {
    const s = normalizeOutOfService([rescindedRow()]);
    assert.equal(s.inEffect, false);
    assert.equal(s.rescindedOrderCount, 1);
    assert.equal(s.latestRescindDate, '2023-08-01');
});

test('the dataset status column (USDOT status) never decides whether an order is active', () => {
    assert.equal(normalizeOutOfService([oosRow({ status: 'INACTIVE' })]).inEffect, true);
    assert.equal(normalizeOutOfService([rescindedRow({ status: 'ACTIVE' })]).inEffect, false);
});

test('a new order after a rescinded one is in effect and listed first; duplicates collapse', () => {
    const s = normalizeOutOfService([rescindedRow(), oosRow({ oos_date: '2026-11-30', oos_reason: 'Imminent Hazard' }),
        oosRow({ oos_date: '2026-11-30', oos_reason: 'Imminent Hazard' })]);
    assert.deepEqual([s.activeOrderCount, s.rescindedOrderCount], [1, 1]);
    assert.equal(s.orders[0].inEffect, true);
    assert.equal(s.latestOrderReason, 'Imminent Hazard');
});

test('an unparseable rescind value still counts as rescinded', () => {
    const s = normalizeOutOfService([oosRow({ rescind_date: 'N/A' })]);
    assert.equal(s.inEffect, false);
    assert.equal(s.orders[0].rescindDate, null);
});

// --- inys-ebih parsing ---------------------------------------------------------------------------------------

test('authority rollup: active > pending > inactive/withdrawn; no rows is NONE_ON_FILE', () => {
    const roll = (...statuses) => normalizeAuthority(statuses.map((s, i) => authRow(s, { docket_number: `MC${i}` }))).overall;
    assert.equal(roll('Inactive', 'Active'), 'ACTIVE');
    assert.equal(roll('Inactive', 'Pending'), 'PENDING');
    assert.equal(roll('Inactive', 'Withdrawn'), 'INACTIVE');
    assert.equal(roll(), 'NONE_ON_FILE');
});

test('authority categories, whole-dollar amounts and case-insensitive dedupe', () => {
    const s = normalizeAuthority([
        authRow('INACTIVE'), authRow('inactive'),
        authRow('Active', { docket_number: 'MC260810', op_auth_type: 'Broker of Property (Except Household Goods)' }),
    ]);
    assert.equal(s.authorities.length, 2);
    assert.deepEqual([s.overall, s.carrierAuthority, s.brokerAuthority], ['ACTIVE', 'INACTIVE', 'ACTIVE']);
    const carrier = s.authorities.find((a) => a.category === 'carrier');
    assert.deepEqual([carrier.bipdRequiredUsd, carrier.bipdOnFileUsd], [750000, 750000]);
});

// --- Queries ---------------------------------------------------------------------------------------------------

test('queries are locked to the two new datasets with digits-only, bounded filters', () => {
    const oos = buildUrl('outOfService', outOfServiceByDot('3919006'));
    const auth = buildUrl('authority', authorityByDot('3919006'));
    assert.equal(oos.pathname, '/resource/p2mt-9ige.json');
    assert.equal(auth.pathname, '/resource/inys-ebih.json');
    assert.equal(oos.searchParams.get('$where'), "dot_number in ('3919006','03919006')");
    assert.equal(auth.searchParams.get('$where'), "usdot_number in ('3919006','03919006')");
    assert.ok(Number(oos.searchParams.get('$limit')) <= 500);
    assert.throws(() => outOfServiceByDot("1' OR '1'='1"));
    assert.throws(() => authorityByDot('12a'));
});

// --- Risk --------------------------------------------------------------------------------------------------------

test('benchmark case: established fleet under a live order is CRITICAL, never LOW', () => {
    assert.equal(risk(fleet()).riskLevel, 'LOW');
    const r = risk(fleet(), { outOfService: normalizeOutOfService([oosRow()]) });
    assert.equal(r.riskLevel, 'CRITICAL');
    assert.ok(r.riskScore >= OOS_MIN_SCORE && OOS_MIN_SCORE === 85);
    const flag = r.riskFlags.find((f) => f.code === 'FMCSA_OUT_OF_SERVICE_ORDER');
    assert.equal(flag.severity, 'critical');
    assert.match(flag.detail, /2026-07-05/);
    assert.match(flag.detail, /Refusal of Audit/);
    // Stability credits never offset an out-of-service order.
    assert.ok(!codes(r).includes('ESTABLISHED_AUTHORITY') && !codes(r).includes('LARGE_STABLE_FLEET'));
});

test('multiple active orders are counted; score clamps at 100', () => {
    const r = risk(fleet({ status_code: 'I', mcs150_date: undefined }), {
        outOfService: normalizeOutOfService([oosRow(), oosRow({ oos_date: '2026-08-01', oos_reason: 'Denial of Access' })]),
    });
    assert.equal(r.riskScore, 100);
    assert.match(r.riskFlags.find((f) => f.code === 'FMCSA_OUT_OF_SERVICE_ORDER').detail, /2 unrescinded orders/);
});

test('rescinded orders are reported transparently and never force CRITICAL', () => {
    const r = risk(fleet(), { outOfService: normalizeOutOfService([rescindedRow()]) });
    const flag = r.riskFlags.find((f) => f.code === 'OOS_ORDER_RESCINDED');
    assert.equal(flag.points, 0);
    assert.match(flag.detail, /2023-05-20.*2023-08-01/);
    assert.ok(!codes(r).includes('FMCSA_OUT_OF_SERVICE_ORDER'));
    assert.equal(r.riskLevel, 'LOW');
});

test('an unavailable or skipped OOS check adds no points', () => {
    for (const status of ['unavailable', 'skipped']) {
        const r = risk(fleet(), { outOfService: { status, inEffect: true, orders: [] } });
        assert.ok(!codes(r).includes('FMCSA_OUT_OF_SERVICE_ORDER'));
    }
});

test('OOS order on top of a BMC-35 cancellation (T-032) stays CRITICAL and keeps both flags', () => {
    const insurance = normalizeInsurance([
        insuranceRow({ ins_form_code: 'BMC-35', effective_date: '20260602', trans_date: '20260503', usdot_number: '3919006' }),
    ], { asOf: ASOF });
    assert.equal(insurance.bipdStatus, 'cancelled');
    const r = risk(fleet(), { insurance, outOfService: normalizeOutOfService([oosRow()]) });
    assert.ok(codes(r).includes('BIPD_INSURANCE_CANCELLED') && codes(r).includes('FMCSA_OUT_OF_SERVICE_ORDER'));
    assert.equal(r.riskLevel, 'CRITICAL');
});

test('inactive or pending authority is scored for for-hire carriers and voids credits', () => {
    const inactive = risk(fleet(), { authority: normalizeAuthority([authRow('Inactive')]) });
    assert.equal(inactive.riskFlags.find((f) => f.code === 'OPERATING_AUTHORITY_INACTIVE').points, 45);
    assert.ok(!codes(inactive).includes('ESTABLISHED_AUTHORITY'));
    assert.ok(['HIGH', 'CRITICAL'].includes(inactive.riskLevel));
    const pending = risk(fleet(), { authority: normalizeAuthority([authRow('Pending')]) });
    assert.equal(pending.riskFlags.find((f) => f.code === 'OPERATING_AUTHORITY_PENDING').points, 45);
    assert.equal(pending.riskLevel, 'HIGH');
});

test('active authority, no authority row, or a private carrier are not scored', () => {
    const none = (r) => !codes(r).some((c) => c.startsWith('OPERATING_AUTHORITY'));
    assert.ok(none(risk(fleet(), { authority: normalizeAuthority([authRow('Active')]) })));
    assert.ok(none(risk(fleet(), { authority: normalizeAuthority([]) })));
    assert.ok(none(risk(fleet({ classdef: 'PRIVATE PROPERTY' }), { authority: normalizeAuthority([authRow('Inactive')]) })));
});

// --- Operating status --------------------------------------------------------------------------------------------

test('operating status never reads Active over an OOS order or inactive authority', () => {
    const carrier = normalizeCarrier(fleet(), { asOf: ASOF });
    const ok = normalizeOutOfService([]);
    const status = (oos, auth) => deriveOperatingStatus(carrier, oos, auth).operatingStatus;
    assert.equal(status(normalizeOutOfService([oosRow()]), normalizeAuthority([authRow()])), 'OUT_OF_SERVICE');
    assert.equal(status(ok, normalizeAuthority([authRow('Inactive')])), 'AUTHORITY_INACTIVE');
    assert.equal(status(ok, normalizeAuthority([authRow('Pending')])), 'AUTHORITY_PENDING');
    assert.equal(status({ status: 'unavailable' }, normalizeAuthority([authRow()])), 'ACTIVE_UNVERIFIED');
    assert.equal(status(ok, normalizeAuthority([authRow()])), 'ACTIVE');
    assert.equal(deriveOperatingStatus(normalizeCarrier(fleet({ status_code: 'I' })), ok, ok).operatingStatus, 'USDOT_INACTIVE');
});

// --- Enrichment end to end ----------------------------------------------------------------------------------------

const options = parseInput({ dotNumbers: ['1'] }).options;
const item = parseInput({ dotNumbers: ['3919006'] }).items[0];
const match = { row: fleet(), docketNumber: null, warnings: [] };
const handlers = {
    insurance: [],
    revocations: [],
    crashes: (params) => (params.$select.includes('count(*)') ? [{ crash_count: '0' }] : []),
    outOfService: [oosRow()],
    authority: [],
};

function assertMatchesSchema(record) {
    const properties = Object.fromEntries(Object.entries(schema.fields.properties).filter(([name]) => !DELTA_COLUMNS.includes(name)));
    assert.deepEqual(Object.keys(record).sort(), Object.keys(properties).sort());
    for (const [name, rule] of Object.entries(properties)) {
        const value = record[name];
        let actual = typeof value;
        if (value === null) actual = 'null';
        else if (Array.isArray(value)) actual = 'array';
        else if (Number.isInteger(value)) actual = 'integer';
        assert.ok([rule.type].flat().includes(actual), `${name}: ${actual}`);
        if (rule.enum) assert.ok(rule.enum.includes(value), name);
    }
}

test('enriched OOS record: CRITICAL, out-of-service label, explicit OOS fields, schema-conforming', async () => {
    const record = await enrichCarrier(item, match, { client: fakeClient(handlers), options, asOf: ASOF });
    assert.equal(record.status, 'ok');
    assert.equal(record.riskLevel, 'CRITICAL');
    assert.ok(record.riskScore >= 85);
    assert.equal(record.statusCode, 'A');
    assert.equal(record.usdotStatusLabel, 'Active');
    assert.equal(record.statusLabel, OOS_STATUS_LABEL);
    assert.notEqual(record.statusLabel, 'Active');
    assert.equal(record.operatingStatus, 'OUT_OF_SERVICE');
    assert.equal(record.outOfService.inEffect, true);
    assert.equal(record.outOfService.latestOrderDate, '2026-07-05');
    assert.equal(record.operatingAuthority.overall, 'NONE_ON_FILE');
    assertMatchesSchema(record);
});

test('an OOS dataset failure is reported, warned about and never treated as clear', async () => {
    const record = await enrichCarrier(item, match, {
        client: fakeClient({ ...handlers, outOfService: new UpstreamError('FMCSA data service returned HTTP 503.') }),
        options,
        asOf: ASOF,
    });
    assert.equal(record.status, 'ok');
    assert.equal(record.outOfService.status, 'unavailable');
    assert.equal(record.outOfService.inEffect, null);
    assert.equal(record.operatingStatus, 'ACTIVE_UNVERIFIED');
    assert.notEqual(record.operatingStatusLabel, 'Active');
    assert.ok(record.enrichmentWarnings.some((w) => /out-of-service orders could not be checked/.test(w)));
    assertMatchesSchema(record);
});

test('a clean carrier stays Active and LOW', async () => {
    const record = await enrichCarrier(item, match, {
        client: fakeClient({ ...handlers, outOfService: [], authority: [authRow('Active')] }), options, asOf: ASOF,
    });
    assert.deepEqual([record.operatingStatus, record.statusLabel, record.riskLevel], ['ACTIVE', 'Active', 'LOW']);
});

test('authority-inactive carrier: statusLabel reads "Authority Inactive" (as CarrierShield), never "Active"', async () => {
    const record = await enrichCarrier(item, match, {
        client: fakeClient({ ...handlers, outOfService: [], authority: [authRow('Inactive'), authRow('Inactive', { docket_number: 'MC2' })] }),
        options,
        asOf: ASOF,
    });
    assert.equal(record.status, 'ok');
    assert.equal(record.operatingStatus, 'AUTHORITY_INACTIVE');
    assert.equal(record.operatingStatusLabel, 'Authority Inactive');
    assert.equal(record.statusLabel, 'Authority Inactive');
    assert.equal(record.statusLabel, AUTHORITY_INACTIVE_STATUS_LABEL);
    assert.notEqual(record.statusLabel, 'Active');
    assert.ok(['HIGH', 'CRITICAL'].includes(record.riskLevel), record.riskLevel);
    // The census USDOT status is kept separately.
    assert.equal(record.statusCode, 'A');
    assert.equal(record.usdotStatusLabel, 'Active');
    assertMatchesSchema(record);
});

test('authority-pending carrier: statusLabel reads "Authority Pending", never "Active" (T-041)', async () => {
    const record = await enrichCarrier(item, match, {
        client: fakeClient({ ...handlers, outOfService: [], authority: [authRow('Pending'), authRow('Inactive', { docket_number: 'MC2' })] }),
        options,
        asOf: ASOF,
    });
    assert.equal(record.status, 'ok');
    assert.equal(record.operatingStatus, 'AUTHORITY_PENDING');
    assert.equal(record.operatingStatusLabel, 'Authority Pending');
    assert.equal(record.statusLabel, AUTHORITY_PENDING_STATUS_LABEL);
    assert.equal(record.statusLabel, 'Authority Pending');
    assert.notEqual(record.statusLabel, 'Active');
    assert.equal(record.usdotStatusLabel, 'Active');
    assertMatchesSchema(record);
});

test('statusLabel priority: OOS > Authority Inactive > Authority Pending > Active', async () => {
    const run = async (oos, authority) => (await enrichCarrier(item, match, {
        client: fakeClient({ ...handlers, outOfService: oos, authority }), options, asOf: ASOF,
    })).statusLabel;
    assert.equal(await run(handlers.outOfService, [authRow('Pending')]), OOS_STATUS_LABEL);
    assert.equal(await run(handlers.outOfService, [authRow('Inactive')]), OOS_STATUS_LABEL);
    assert.equal(await run([], [authRow('Inactive')]), AUTHORITY_INACTIVE_STATUS_LABEL);
    assert.equal(await run([], [authRow('Pending')]), AUTHORITY_PENDING_STATUS_LABEL);
    assert.equal(await run([], [authRow('Pending'), authRow('Active', { docket_number: 'MC3' })]), 'Active');
    assert.equal(await run([], [authRow('Active')]), 'Active');
});

test('an out-of-service order outranks inactive authority in statusLabel', async () => {
    const record = await enrichCarrier(item, match, {
        client: fakeClient({ ...handlers, authority: [authRow('Inactive')] }), options, asOf: ASOF,
    });
    assert.equal(record.operatingStatus, 'OUT_OF_SERVICE');
    assert.equal(record.statusLabel, OOS_STATUS_LABEL);
    assert.equal(record.usdotStatusLabel, 'Active');
});

test('headlineStatusLabel maps every operating status', () => {
    assert.equal(headlineStatusLabel('OUT_OF_SERVICE', 'Active'), 'Out of Service (federal order)');
    assert.equal(headlineStatusLabel('AUTHORITY_INACTIVE', 'Active'), 'Authority Inactive');
    assert.equal(headlineStatusLabel('AUTHORITY_PENDING', 'Active'), 'Authority Pending');
    for (const status of ['ACTIVE', 'ACTIVE_UNVERIFIED']) assert.equal(headlineStatusLabel(status, 'Active'), 'Active');
    assert.equal(headlineStatusLabel('USDOT_INACTIVE', 'Inactive'), 'Inactive');
});

test('billing is unchanged: one carrier-enriched event per ok OOS record, nothing for errors', async () => {
    const charges = [];
    const dataset = [];
    const { items, options: runOptions } = parseInput({ dotNumbers: ['3919006', '3919006', '4398351'] });
    const totals = await runPipeline({
        items,
        options: runOptions,
        state: {},
        isPpe: true,
        getRemainingBudget: () => Infinity,
        resolve: async (it) => [{ row: fleet({ dot_number: it.value }), docketNumber: null, warnings: [] }],
        enrich: (it, m) => enrichCarrier(it, m, {
            client: fakeClient(m.row.dot_number === '4398351'
                ? { insurance: new UpstreamError('x'), revocations: new UpstreamError('x'), crashes: new UpstreamError('x'),
                    outOfService: new UpstreamError('x'), authority: new UpstreamError('x') }
                : handlers),
            options: runOptions,
            asOf: ASOF,
        }),
        charge: async (event) => { charges.push(event); return { chargedCount: 1 }; },
        pushData: async (record) => { dataset.push(record); },
    });
    assert.deepEqual(charges.map((c) => [c.eventName, c.dotNumber]), [[CHARGE_EVENT_NAME, '3919006']]);
    assert.equal(totals.charged, 1);
    assert.equal(dataset.find((r) => r.dotNumber === '3919006').riskLevel, 'CRITICAL');
    assert.equal(dataset.find((r) => r.dotNumber === '4398351').status, 'error');
});
