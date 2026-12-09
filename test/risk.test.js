import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRisk, isPoBox, scoreToLevel } from '../src/risk.js';
import {
    emptyCrashes, emptyInsurance, emptyRevocations, normalizeInsurance, normalizeRevocations,
} from '../src/normalize.js';
import { ASOF, censusRow, insuranceRow } from './helpers.js';

const score = (record, extra = {}) => evaluateRisk({ record, ...extra }, { asOf: ASOF });
const codes = (result) => result.riskFlags.map((f) => f.code);
const order = (serve, desc = 'Operating Authority Involuntary Suspension Notice') => (
    { order1_serve_date: serve, order1_type_desc: desc }
);

test('established active fleet scores 0 / LOW and is deterministic', () => {
    const first = score(censusRow());
    assert.equal(first.riskScore, 0);
    assert.equal(first.riskLevel, 'LOW');
    assert.deepEqual(codes(first), ['ESTABLISHED_AUTHORITY', 'LARGE_STABLE_FLEET']);
    assert.deepEqual(score(censusRow()), first);
    for (const flag of first.riskFlags) assert.deepEqual(Object.keys(flag), ['code', 'severity', 'points', 'label', 'detail']);
});

test('census rules add the CarrierShield points', () => {
    const result = score(censusRow({
        add_date: '20261101', power_units: '0', email_address: 'x@gmail.com', phy_street: 'P.O.  Box 12', mcs150_date: undefined,
    }));
    assert.deepEqual(Object.fromEntries(result.riskFlags.map((f) => [f.code, f.points])), {
        NEW_AUTHORITY_90D: 25, ZERO_POWER_UNITS: 25, MISSING_MCS150: 12, FREE_WEBMAIL_DOMAIN: 8, ADDRESS_OR_PHONE_GAP: 10,
    });
    assert.equal(result.riskScore, 80);
    assert.equal(result.riskLevel, 'CRITICAL');
});

test('inactive and unsatisfactory carriers get no stability credits; score caps at 100', () => {
    const result = score(censusRow({
        status_code: 'I', safety_rating: 'U', mcs150_date: '20200101', email_address: 'a@yahoo.com', undeliv_phy: 'U',
    }));
    assert.ok(!codes(result).includes('ESTABLISHED_AUTHORITY'));
    assert.ok(!codes(result).includes('LARGE_STABLE_FLEET'));
    assert.equal(result.riskScore, 100);
});

test('young authority, driver anomaly and level thresholds', () => {
    const result = score(censusRow({ add_date: '20260801', power_units: '2', total_drivers: '20' }));
    assert.deepEqual(codes(result), ['YOUNG_AUTHORITY_180D', 'DRIVER_UNIT_ANOMALY']);
    assert.equal(result.riskScore, 27);
    assert.deepEqual([0, 24, 25, 44, 45, 69, 70].map(scoreToLevel),
        ['LOW', 'LOW', 'MODERATE', 'MODERATE', 'HIGH', 'HIGH', 'CRITICAL']);
});

test('unavailable or skipped supplemental datasets never change the score', () => {
    const record = censusRow({ add_date: '20261101' });
    const baseline = score(record);
    for (const status of ['unavailable', 'skipped']) {
        assert.deepEqual(score(record, {
            insurance: emptyInsurance(status), revocations: emptyRevocations(status), crashes: emptyCrashes(status),
        }), baseline);
    }
});

test('a missing BIPD filing is informational only, because the public file is incomplete', () => {
    const result = score(censusRow(), { insurance: normalizeInsurance([], { asOf: ASOF }) });
    const flag = result.riskFlags.find((f) => f.code === 'NO_BIPD_FILING_IN_PUBLIC_DATA');
    assert.equal(flag.points, 0);
    assert.equal(result.riskScore, score(censusRow()).riskScore);
    const noDocket = score(censusRow({ docket1_status_code: undefined }), { insurance: normalizeInsurance([], { asOf: ASOF }) });
    assert.ok(!codes(noDocket).includes('NO_BIPD_FILING_IN_PUBLIC_DATA'));
});

test('BIPD below $300k is flagged; the legal $300k tier is not', () => {
    const low = normalizeInsurance([insuranceRow({ max_cov_amount: '100000.00' })], { asOf: ASOF });
    assert.ok(codes(score(censusRow(), { insurance: low })).includes('BIPD_BELOW_FEDERAL_MINIMUM'));
    const ok = normalizeInsurance([insuranceRow({ max_cov_amount: '300000.00' })], { asOf: ASOF });
    assert.ok(!codes(score(censusRow(), { insurance: ok })).includes('BIPD_BELOW_FEDERAL_MINIMUM'));
});

test('suspension notices: involuntary, repeated, voluntary and expired', () => {
    const run = (rows) => score(censusRow(), { revocations: normalizeRevocations(rows) });
    const one = run([order('20261001')]);
    assert.ok(codes(one).includes('INVOLUNTARY_SUSPENSION_RECENT'));
    assert.ok(!codes(one).includes('VOLUNTARY_SUSPENSION_RECENT'));
    assert.equal(one.riskScore, 6);

    assert.ok(codes(run([order('20261001'), order('20260901'), order('20260801')])).includes('REPEATED_SUSPENSION_NOTICES'));

    const voluntary = run([order('20261001', 'Notice Of Operating Authority Voluntary Suspension')]);
    assert.ok(codes(voluntary).includes('VOLUNTARY_SUSPENSION_RECENT'));
    assert.ok(!codes(voluntary).includes('INVOLUNTARY_SUSPENSION_RECENT'));

    assert.ok(!codes(run([order('20240101')])).includes('INVOLUNTARY_SUSPENSION_RECENT'));
});

test('crashes: rate is relative to fleet size; fatalities only score for small fleets', () => {
    const crashes = { ...emptyCrashes('ok'), count: 4, fatalities: 1 };
    const small = score(censusRow({ power_units: '4', total_drivers: '4' }), { crashes });
    assert.equal(small.riskFlags.find((f) => f.code === 'HIGH_CRASH_RATE').points, 10);
    assert.equal(small.riskFlags.find((f) => f.code === 'FATAL_CRASH_24M').points, 5);
    const large = score(censusRow({ power_units: '5000' }), { crashes });
    assert.ok(!codes(large).includes('HIGH_CRASH_RATE'));
    assert.equal(large.riskFlags.find((f) => f.code === 'FATAL_CRASH_24M').points, 0);
});

test('PO box detection', () => {
    for (const yes of ['PO BOX 5', 'P.O. Box 5', 'P O BOX 5', 'Post Office Box 9', '12 Main St PMB 4']) {
        assert.ok(isPoBox(yes), yes);
    }
    for (const no of ['100 POBLANO DR', '5 Boxwood Lane', 'BOXER AVE']) assert.ok(!isPoBox(no), no);
});
