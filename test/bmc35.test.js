/**
 * BMC-35 (notice of cancellation) handling. Regression for the 2026-12-09 field benchmark, where every
 * cancellation notice was read as an active BIPD policy and 10 of 14 cancelled carriers were rated LOW.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeInsurance } from '../src/normalize.js';
import { evaluateRisk } from '../src/risk.js';
import { ASOF, censusRow, insuranceRow } from './helpers.js';

const { probes } = JSON.parse(readFileSync(new URL('./fixtures/bmc35_probes.json', import.meta.url), 'utf8'));

const insure = (rows, asOf = ASOF) => normalizeInsurance(rows, { asOf });
const assess = (census, rows, asOf = ASOF) => {
    const insurance = insure(rows, asOf);
    return { insurance, ...evaluateRisk({ record: censusRow(census), insurance }, { asOf }) };
};
const codes = (result) => result.riskFlags.map((f) => f.code);

// Scores the fixed Actor gives each probe (asOf 2026-12-08). Cancelled carriers lose their stability credits.
const EXPECTED = {
    4477401: [33, 'MODERATE'],
    3629122: [33, 'MODERATE'],
    1452143: [33, 'MODERATE'],
    4546770: [78, 'CRITICAL'],
    4353780: [25, 'MODERATE'],
    3121897: [33, 'MODERATE'],
    4395182: [33, 'MODERATE'],
    1106798: [25, 'MODERATE'],
    4544204: [70, 'CRITICAL'],
    2493078: [33, 'MODERATE'],
    2101839: [33, 'MODERATE'],
    3098318: [70, 'CRITICAL'],
    4442152: [33, 'MODERATE'],
    4459618: [33, 'MODERATE'],
    4569371: [18, 'LOW'],
};

test('fixture holds all 15 benchmark probes', () => {
    assert.equal(probes.length, 15);
    assert.deepEqual(new Set(probes.map((p) => p.dot)), new Set(Object.keys(EXPECTED)));
});

for (const probe of probes.filter((p) => p.dot !== '4569371')) {
    test(`probe USDOT ${probe.dot}: BMC-35 in effect is cancelled insurance, never active`, () => {
        const result = assess(probe.census, probe.insurance);
        const { insurance } = result;
        assert.equal(insurance.activeBipd, false);
        assert.equal(insurance.bipdStatus, 'cancelled');
        assert.equal(insurance.activeBipdPolicyCount, 0);
        assert.equal(insurance.maxCoverageUsd, null, 'cancelled coverage must not be reported as an amount');
        assert.deepEqual(insurance.insurers, []);
        assert.equal(insurance.bipdCancellationNoticeCount, 1);
        const notice = probe.insurance.find((r) => r.ins_form_code === 'BMC-35');
        assert.equal(insurance.bipdCancellationDate,
            `${notice.effective_date.slice(0, 4)}-${notice.effective_date.slice(4, 6)}-${notice.effective_date.slice(6)}`);
        const filing = insurance.filings.find((f) => f.formCode === 'BMC-35');
        assert.equal(filing.isCancellationNotice, true);
        assert.equal(filing.state, 'cancellation_effective');

        const flag = result.riskFlags.find((f) => f.code === 'BIPD_INSURANCE_CANCELLED');
        assert.equal(flag.points, 25);
        assert.equal(flag.severity, 'high');
        assert.ok(!result.riskFlags.some((f) => f.points < 0), 'stability credits are voided');
        assert.ok(!codes(result).includes('NO_BIPD_FILING_IN_PUBLIC_DATA'));
        assert.notEqual(result.riskLevel, 'LOW');
        assert.deepEqual([result.riskScore, result.riskLevel], EXPECTED[probe.dot]);
    });
}

test('probes 3629122, 1452143, 3098318 (named in the benchmark) match CarrierShield where it has the data', () => {
    const byDot = Object.fromEntries(probes.map((p) => [p.dot, p]));
    // CarrierShield scored 3629122 and 1452143 at 33 MODERATE with BIPD_INSURANCE_CANCELLED.
    for (const dot of ['3629122', '1452143']) {
        const result = assess(byDot[dot].census, byDot[dot].insurance);
        assert.deepEqual([result.riskScore, result.riskLevel], [33, 'MODERATE']);
        assert.ok(codes(result).includes('BIPD_INSURANCE_CANCELLED'));
    }
    // 3098318 also has a 2020 cargo (BMC-34) filing: it stays a cargo filing and does not rescue BIPD.
    const mixed = assess(byDot['3098318'].census, byDot['3098318'].insurance);
    assert.equal(mixed.insurance.activeBipd, false);
    assert.equal(mixed.insurance.filings.find((f) => f.formCode === 'BMC-34').state, 'active');
    assert.equal(mixed.insurance.policyCount, 2);
});

test('probe USDOT 4569371: future-dated BMC-35 on an in-force BMC-91X is a pending cancellation', () => {
    const probe = probes.find((p) => p.dot === '4569371');
    const result = assess(probe.census, probe.insurance);
    const { insurance } = result;
    // The policy is in force until 2027-05-01, so coverage is genuinely active today.
    assert.equal(insurance.activeBipd, true);
    assert.equal(insurance.bipdStatus, 'cancellation_pending');
    assert.equal(insurance.bipdCancellationDate, '2027-05-01');
    assert.equal(insurance.activeBipdPolicyCount, 1);
    assert.equal(insurance.maxCoverageUsd, 750_000);
    assert.equal(insurance.filings.find((f) => f.formCode === 'BMC-91X').cancellationDate, '2027-05-01');
    assert.equal(insurance.filings.find((f) => f.formCode === 'BMC-35').state, 'cancellation_scheduled');
    assert.equal(result.riskFlags.find((f) => f.code === 'BIPD_CANCELLATION_PENDING').points, 10);
    assert.ok(!codes(result).includes('BIPD_INSURANCE_CANCELLED'));
    assert.deepEqual([result.riskScore, result.riskLevel], EXPECTED[4569371]);

    // Once the cancellation date passes, the same rows mean cancelled insurance.
    const later = assess(probe.census, probe.insurance, new Date('2027-05-02T12:00:00Z'));
    assert.equal(later.insurance.activeBipd, false);
    assert.equal(later.insurance.bipdStatus, 'cancelled');
    assert.equal(later.insurance.maxCoverageUsd, null);
    assert.ok(codes(later).includes('BIPD_INSURANCE_CANCELLED'));
    assert.notEqual(later.riskLevel, 'LOW');
});

test('the cancellation takes effect on its effective date, not before', () => {
    const rows = [insuranceRow({ ins_form_code: 'BMC-35', effective_date: '20261208', trans_date: '20261001' })];
    assert.equal(insure(rows).bipdStatus, 'cancelled');
    const dayBefore = insure(rows, new Date('2026-12-07T23:00:00Z'));
    assert.equal(dayBefore.bipdStatus, 'cancellation_pending');
    assert.equal(dayBefore.activeBipd, true, 'a notice-only policy is in force until its cancellation date');
});

test('mixed: older BMC-35 on one policy and an active BMC-91X on another is active coverage', () => {
    const result = assess({}, [
        insuranceRow({ ins_form_code: 'BMC-35', policy_no: 'OLD-1', effective_date: '20260601', trans_date: '20260415',
            max_cov_amount: '750000.00' }),
        insuranceRow({ policy_no: 'NEW-2', effective_date: '20260601', trans_date: '20260530', max_cov_amount: '1000000.00',
            insurance_company_name: 'Replacement Mutual' }),
    ]);
    assert.equal(result.insurance.activeBipd, true);
    assert.equal(result.insurance.bipdStatus, 'active');
    assert.equal(result.insurance.activeBipdPolicyCount, 1);
    assert.equal(result.insurance.bipdCancellationNoticeCount, 1);
    assert.equal(result.insurance.bipdCancellationDate, null);
    assert.equal(result.insurance.maxCoverageUsd, 1_000_000);
    assert.deepEqual(result.insurance.insurers, ['Replacement Mutual']);
    assert.ok(!codes(result).some((c) => c.startsWith('BIPD_')));
    assert.deepEqual([result.riskScore, result.riskLevel], [0, 'LOW']);
});

test('mixed: BMC-35 cancels the same policy (hand-typed policy numbers still match)', () => {
    const result = assess({}, [
        insuranceRow({ policy_no: 'URG02339', effective_date: '20260106', trans_date: '20260106' }),
        insuranceRow({ ins_form_code: 'BMC-35', policy_no: 'URG-02339', effective_date: '20260624', trans_date: '20260508' }),
    ]);
    assert.equal(result.insurance.activeBipd, false);
    assert.equal(result.insurance.bipdStatus, 'cancelled');
    assert.equal(result.insurance.maxCoverageUsd, null);
    const cancelled = result.insurance.filings.find((f) => f.formCode === 'BMC-91X');
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.cancellationDate, '2026-06-24');
    assert.ok(codes(result).includes('BIPD_INSURANCE_CANCELLED'));
    assert.notEqual(result.riskLevel, 'LOW');
});

test('mixed: a reinstatement on the same policy number after the cancellation is active', () => {
    const result = assess({}, [
        insuranceRow({ policy_no: 'P-9', effective_date: '20250601', trans_date: '20250601' }),
        insuranceRow({ ins_form_code: 'BMC-35', policy_no: 'P-9', effective_date: '20260301', trans_date: '20260201' }),
        insuranceRow({ ins_form_code: 'BMC-91', policy_no: 'P-9', effective_date: '20260315', trans_date: '20260315' }),
    ]);
    assert.equal(result.insurance.activeBipd, true);
    assert.equal(result.insurance.bipdStatus, 'active');
    assert.equal(result.insurance.activeBipdPolicyCount, 1);
    assert.deepEqual(result.insurance.filings.map((f) => f.state), ['cancelled', 'cancellation_effective', 'active']);
    assert.ok(!codes(result).includes('BIPD_INSURANCE_CANCELLED'));
});

test('mixed: one policy pending cancellation and another without one is plain active coverage', () => {
    const result = assess({}, [
        insuranceRow({ policy_no: 'A-1' }),
        insuranceRow({ policy_no: 'B-2', ins_class_code: 'E', max_cov_amount: '2000000.00' }),
        insuranceRow({ ins_form_code: 'BMC-35', policy_no: 'A-1', effective_date: '20270201', trans_date: '20261201' }),
    ]);
    assert.equal(result.insurance.bipdStatus, 'active');
    assert.equal(result.insurance.activeBipdPolicyCount, 2);
    assert.equal(result.insurance.maxCoverageUsd, 2_000_000);
    assert.ok(!codes(result).includes('BIPD_CANCELLATION_PENDING'));
});

test('a BMC-35 without a policy number cancels coverage that started before it (CarrierShield timing rule)', () => {
    const cancelled = insure([
        insuranceRow({ policy_no: 'P-1', effective_date: '20250101', trans_date: '20250101' }),
        insuranceRow({ ins_form_code: 'BMC-35', policy_no: undefined, effective_date: '20260601', trans_date: '20260401' }),
    ]);
    assert.equal(cancelled.bipdStatus, 'cancelled');
    // A filing received after the notice is a replacement, not the cancelled policy.
    const replaced = insure([
        insuranceRow({ policy_no: undefined, effective_date: '20260501', trans_date: '20260520' }),
        insuranceRow({ ins_form_code: 'BMC-35', policy_no: 'Q-7', effective_date: '20260601', trans_date: '20260401' }),
    ]);
    assert.equal(replaced.bipdStatus, 'active');
});

test('a BMC-35 is read as a notice whatever its spelling or type code', () => {
    for (const form of ['BMC-35', 'bmc 35', 'BMC35', '35']) {
        const result = insure([insuranceRow({ ins_form_code: form, effective_date: '20260601' })]);
        assert.equal(result.activeBipd, false, form);
        assert.equal(result.bipdStatus, 'cancelled', form);
    }
    const untyped = insure([insuranceRow({ ins_form_code: 'BMC-35', ins_type_code: undefined, effective_date: '20260601' })]);
    assert.equal(untyped.bipdStatus, 'cancelled');
    // A cargo cancellation (BMC-35, type 2) says nothing about BIPD.
    const cargo = insure([insuranceRow({ ins_form_code: 'BMC-35', ins_type_code: '2', max_cov_amount: '5000.00' })]);
    assert.equal(cargo.activeBipd, null);
    assert.equal(cargo.bipdStatus, 'unfiled');
    assert.equal(cargo.bipdCancellationNoticeCount, 0);
});

test('unfiled carriers: activeBipd is null (unknown) and adds 0 points', () => {
    for (const rows of [[], [insuranceRow({ ins_form_code: 'BMC-34', ins_type_code: '2', max_cov_amount: '5000.00' })]]) {
        const result = assess({}, rows);
        assert.equal(result.insurance.activeBipd, null);
        assert.equal(result.insurance.bipdStatus, 'unfiled');
        assert.equal(result.insurance.activeBipdPolicyCount, 0);
        assert.equal(result.insurance.maxCoverageUsd, null);
        const flag = result.riskFlags.find((f) => f.code === 'NO_BIPD_FILING_IN_PUBLIC_DATA');
        assert.equal(flag.points, 0);
        assert.deepEqual([result.riskScore, result.riskLevel], [0, 'LOW']);
    }
});

test('only future-dated BIPD filings: false (not in force yet), informational only', () => {
    const result = assess({}, [insuranceRow({ effective_date: '20270101' })]);
    assert.equal(result.insurance.activeBipd, false);
    assert.equal(result.insurance.bipdStatus, 'not_yet_effective');
    assert.equal(result.riskFlags.find((f) => f.code === 'BIPD_FILING_NOT_YET_EFFECTIVE').points, 0);
    assert.ok(!codes(result).includes('BIPD_INSURANCE_CANCELLED'));
    assert.equal(result.riskScore, 0);
});
