import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    crashWindowStart, normalizeCarrier, normalizeCrashes, normalizeInsurance, normalizeRevocations, parseFmcsaDate,
} from '../src/normalize.js';
import { ASOF, censusRow, insuranceRow } from './helpers.js';

test('census row normalizes into the output shape', () => {
    const carrier = normalizeCarrier(censusRow({ dba_name: '  ', safety_rating: 'c' }), { asOf: ASOF });
    assert.equal(carrier.dotNumber, '264184');
    assert.equal(carrier.docketNumber, 'MC-133655');
    assert.equal(carrier.dbaName, null);
    assert.equal(carrier.statusLabel, 'Active');
    assert.equal(carrier.operationType, 'Interstate');
    assert.equal(carrier.phone, '(800) 555-0100');
    assert.equal(carrier.emailAddress, 'ops@example-carriers.com');
    assert.equal(carrier.powerUnits, 50);
    assert.equal(carrier.mcs150Date, '2026-01-30');
    assert.equal(carrier.addDate, '1985-08-30');
    assert.equal(carrier.authorityAgeDays, 15075);
    assert.equal(carrier.safetyRating, 'Conditional');
});

test('padded DOT and docket values are canonicalized', () => {
    const carrier = normalizeCarrier(censusRow({ dot_number: '00264184', docket1: '0133655' }), { asOf: ASOF });
    assert.equal(carrier.dotNumber, '264184');
    assert.equal(carrier.docketNumber, 'MC-133655');
});

test('sparse census row yields nulls, not invented values', () => {
    const carrier = normalizeCarrier({ dot_number: '5' }, { asOf: ASOF });
    assert.equal(carrier.legalName, null);
    assert.equal(carrier.powerUnits, null);
    assert.equal(carrier.docketNumber, null);
    assert.equal(carrier.authorityAgeDays, null);
    assert.equal(carrier.statusLabel, 'Unknown');
});

test('dates: valid forms parse, impossible ones do not', () => {
    assert.equal(parseFmcsaDate('20260229'), null);
    assert.equal(parseFmcsaDate('20261301'), null);
    assert.equal(parseFmcsaDate('0'), null);
    assert.equal(parseFmcsaDate('garbage'), null);
    assert.equal(parseFmcsaDate('19910920 0000').toISOString().slice(0, 10), '1991-09-20');
    assert.equal(parseFmcsaDate('2026-01-02').toISOString().slice(0, 10), '2026-01-02');
});

test('crash window is 24 months, clamping leap days', () => {
    assert.equal(crashWindowStart(ASOF), '20241208');
    assert.equal(crashWindowStart(new Date('2028-02-29T00:00:00Z')), '20260228');
});

test('insurance: duplicates removed, pending excluded from active coverage', () => {
    const result = normalizeInsurance([
        insuranceRow(),
        insuranceRow(),
        insuranceRow({ trans_date: '20250505' }),
        insuranceRow({ policy_no: 'P-2', max_cov_amount: '5000000.00', effective_date: '20270101' }),
        insuranceRow({ policy_no: 'P-3', ins_type_code: '2', ins_form_code: 'BMC-34', max_cov_amount: '5000.00' }),
    ], { asOf: ASOF });
    assert.equal(result.status, 'ok');
    assert.equal(result.policyCount, 3);
    assert.equal(result.activeBipd, true);
    assert.equal(result.bipdStatus, 'active');
    assert.equal(result.activeBipdPolicyCount, 1);
    assert.equal(result.maxCoverageUsd, 1_000_000);
    assert.deepEqual(result.insurers, ['Example Insurance Co']);
    assert.equal(result.filings.find((f) => f.policyNumber === 'P-2').state, 'pending');
    // Cargo limits are genuinely small and must not be rescaled
    assert.equal(result.filings.find((f) => f.type === 'CARGO').coverageUsd, 5000);
});

test('insurance: BIPD amounts reported in thousands are scaled; zero is unknown', () => {
    assert.equal(normalizeInsurance([insuranceRow({ max_cov_amount: '900.00' })], { asOf: ASOF }).maxCoverageUsd, 900_000);
    const zero = normalizeInsurance([insuranceRow({ max_cov_amount: '0.00' })], { asOf: ASOF });
    assert.equal(zero.activeBipd, true);
    assert.equal(zero.maxCoverageUsd, null);
});

test('insurance: empty result is unknown (null), not "no insurance", and carries the coverage caveat', () => {
    const result = normalizeInsurance([], { asOf: ASOF });
    assert.equal(result.activeBipd, null);
    assert.equal(result.bipdStatus, 'unfiled');
    assert.equal(result.bipdCancellationNoticeCount, 0);
    assert.equal(result.maxCoverageUsd, null);
    assert.match(result.note, /not proof/);
});

test('revocations: sorted newest first and deduplicated', () => {
    const row = {
        usdot_number: '1', docket_number: 'MC-424836', order1_serve_date: '20260521',
        order1_type_desc: 'Operating Authority Involuntary Suspension Notice', order1_effective_date: '20260620',
    };
    const result = normalizeRevocations([row, { ...row, order1_serve_date: '20260827' }, row]);
    assert.equal(result.count, 2);
    assert.equal(result.recentOrderDate, '2026-08-27');
    assert.equal(result.orders[1].effectiveDate, '2026-06-20');
});

test('crashes: aggregates and records; an empty window is all zeros', () => {
    const result = normalizeCrashes(
        [{ crash_count: '3', fatalities: '1', injuries: '4', tow_aways: '2' }],
        [{ crash_id: '9', report_date: '20261126', report_state: 'MO', city: 'KIRKWOOD', fatalities: '1', injuries: '0',
            tow_away: 'Y', federal_recordable: 'N' }],
    );
    assert.deepEqual([result.count, result.fatalities, result.injuries, result.towAways], [3, 1, 4, 2]);
    assert.equal(result.recent[0].reportDate, '2026-11-26');
    assert.equal(result.recent[0].towAway, true);
    assert.equal(result.recent[0].federalRecordable, false);
    // Socrata omits null sums
    const none = normalizeCrashes([{ crash_count: '0' }], []);
    assert.deepEqual([none.count, none.fatalities, none.injuries, none.towAways], [0, 0, 0, 0]);
});
