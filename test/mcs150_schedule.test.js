/** OVERDUE_MCS150 follows the 49 CFR 390.19(b) biennial schedule (T-067), same as CarrierShield. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRisk, mcs150Overdue, mcs150Schedule } from '../src/risk.js';
import { censusRow } from './helpers.js';

const day = (text) => new Date(`${text}T00:00:00Z`);
const iso = (date) => date.toISOString().slice(0, 10);
const flags = (record, asOf) => evaluateRisk({ record }, { asOf }).riskFlags.map((f) => f.code);
const MONTH_BY_LAST_DIGIT = [10, 1, 2, 3, 4, 5, 6, 7, 8, 9];

for (const [secondLast, odd] of [[3, true], [4, false]]) {
    for (let last = 0; last <= 9; last += 1) {
        test(`USDOT ending ${secondLast}${last}: month ${MONTH_BY_LAST_DIGIT[last]}, ${odd ? 'odd' : 'even'} years`, () => {
            const dot = `10${secondLast}${last}`;
            const month = MONTH_BY_LAST_DIGIT[last];
            const asOf = day('2026-12-15');
            const s = mcs150Schedule(dot, asOf);
            assert.equal(s.filingMonth, month);
            assert.equal(s.oddYears, odd);
            // On 15 Dec 2026 every due month (Jan-Oct) of this year has passed.
            const dueYear = odd ? 2025 : 2026;
            assert.equal(s.lastDeadline.getUTCFullYear(), dueYear);
            assert.equal(s.lastDeadline.getUTCMonth() + 1, month);
            assert.equal(s.nextDeadline.getUTCFullYear(), dueYear + 2);
            assert.equal(s.cycleStart.getUTCDate(), 1);
            assert.equal(iso(s.cycleStart), iso(new Date(Date.UTC(dueYear - 2, month, 1))));
            const dayBefore = new Date(s.cycleStart.getTime() - 86_400_000);
            assert.equal(mcs150Overdue(dot, s.cycleStart, asOf), null);
            assert.ok(mcs150Overdue(dot, dayBefore, asOf));
            const row = (filed) => censusRow({ dot_number: dot, mcs150_date: iso(filed).replaceAll('-', '') });
            assert.ok(!flags(row(s.cycleStart), asOf).includes('OVERDUE_MCS150'));
            assert.ok(flags(row(dayBefore), asOf).includes('OVERDUE_MCS150'));
        });
    }
}

test('0 is October and the due date is the last day of the month', () => {
    const s = mcs150Schedule('1000010', day('2026-12-15'));
    assert.equal(iso(s.lastDeadline), '2025-10-31');
    assert.equal(iso(s.nextDeadline), '2027-10-31');
});

test('a one-digit USDOT number files in even years; leading zeros are not digits', () => {
    const s = mcs150Schedule('5', day('2026-12-15'));
    assert.equal(s.oddYears, false);
    assert.equal(iso(s.lastDeadline), '2026-05-31');
    assert.deepEqual(mcs150Schedule('0005', day('2026-12-15')), s);
});

test('carriershield-mcp#2: USDOT 2555 filed 2024-10-27 is not yet due', () => {
    const asOf = day('2026-12-13');
    const s = mcs150Schedule('2555', asOf);
    assert.equal(iso(s.lastDeadline), '2025-05-31');
    assert.equal(iso(s.nextDeadline), '2027-05-31');
    assert.equal(mcs150Overdue('2555', day('2024-10-27'), asOf), null);
    assert.ok(!flags(censusRow({ dot_number: '2555', mcs150_date: '20241027' }), asOf).includes('OVERDUE_MCS150'));
});

test('a carrier inside its due month is not overdue until the month has ended', () => {
    const row = censusRow({ dot_number: '2555', mcs150_date: '20241027' });
    for (const text of ['2027-05-01', '2027-05-15', '2027-05-31']) {
        assert.equal(mcs150Overdue('2555', day('2024-10-27'), day(text)), null, text);
        assert.ok(!flags(row, day(text)).includes('OVERDUE_MCS150'), text);
    }
    assert.equal(iso(mcs150Overdue('2555', day('2024-10-27'), day('2027-06-01')).lastDeadline), '2027-05-31');
    assert.ok(flags(row, day('2027-06-01')).includes('OVERDUE_MCS150'));
});

test('an overdue carrier gets +18 and the missed due date', () => {
    // USDOT 1000004: April of even years; 2022-04-30 met only the April 2022 due date.
    const result = evaluateRisk({ record: censusRow({ dot_number: '1000004', mcs150_date: '20220430' }) },
        { asOf: day('2026-12-15') });
    const flag = result.riskFlags.find((f) => f.code === 'OVERDUE_MCS150');
    assert.equal(flag.points, 18);
    assert.match(flag.detail, /April in even-numbered years/);
    assert.match(flag.detail, /2026-04-30/);
});

test('unknown or implausible dates are never overdue', () => {
    const asOf = day('2026-12-15');
    assert.equal(mcs150Overdue('2555', null, asOf), null);
    assert.equal(mcs150Overdue('', day('2010-01-01'), asOf), null);
    assert.equal(mcs150Overdue(undefined, day('2010-01-01'), asOf), null);
    assert.equal(mcs150Overdue('000', day('2010-01-01'), asOf), null);
    assert.equal(mcs150Overdue('2555', day('2027-01-01'), asOf), null);
    assert.equal(mcs150Overdue('2555', day('2010-01-01'), asOf, { added: day('2025-06-02') }), null);
    assert.ok(mcs150Overdue('2555', day('2010-01-01'), asOf, { added: day('2025-05-31') }));
    const codes = flags(censusRow({ dot_number: '2555', mcs150_date: undefined }), asOf);
    assert.ok(codes.includes('MISSING_MCS150') && !codes.includes('OVERDUE_MCS150'));
});
