import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identifierLabel, parseBatchText, parseIdentifier, parseRow } from '../src/identifiers.js';
import { displayValue, inputKey, parseDocket, parseInput, validateDot } from '../src/input.js';
import { reconcileState } from '../src/pipeline.js';
import { BENCHMARK_CASES, REAL, benchmarkInput, runBenchmark, scoreBenchmark } from './messy_bench.js';

const BARE_MC = new Set(REAL.filter(([kind, raw]) => kind === 'mc' && /^\s*[0-9]+\s*$/.test(raw)).map((c) => c[1]));

test('benchmark: all 52 messy inputs with a real target resolve (was 27/52)', async () => {
    const run = await runBenchmark();
    const { outcomes, resolved } = scoreBenchmark(run);
    const failed = outcomes.filter((o) => o.dot !== null && !o.outcome.startsWith('correct'));
    assert.deepEqual(failed, []);
    assert.equal(resolved, 52);
    assert.equal(REAL.length, 52);
});

test('benchmark: nonexistent rows are not_found and invalid rows are errors, all free', async () => {
    const run = await runBenchmark();
    const { outcomes } = scoreBenchmark(run);
    for (const o of outcomes.filter((x) => x.kind === 'nonexistent')) assert.equal(o.outcome, 'not_found', o.raw);
    for (const o of outcomes.filter((x) => x.kind === 'invalid')) assert.equal(o.outcome, 'error', o.raw);
    const ok = run.dataset.filter((r) => r.status === 'ok');
    assert.equal(run.charges.length, ok.length);
    assert.deepEqual(run.charges.map((c) => c.dotNumber).sort(), ok.map((r) => r.dotNumber).sort());
    assert.equal(new Set(ok.map((r) => r.dotNumber)).size, ok.length, 'each carrier delivered and billed once');
    // 52 targets, 3 duplicated carriers (9 inputs) -> 46 distinct carriers billed
    assert.equal(ok.length, 46);
});

test('benchmark: only strictly validated digits reach SoQL', async () => {
    const { queries } = await runBenchmark();
    assert.ok(queries.length > 0);
    for (const q of queries) {
        if (q.dot_number !== undefined) {
            assert.match(String(q.dot_number), /^[1-9][0-9]{0,8}$/);
        } else {
            assert.match(q.$where, /^\(docket1prefix = '(?:MC|MX|FF)' AND docket1 in \('[0-9]{1,8}'(?:,'[0-9]{1,8}')*\)\)( OR \(docket[23]prefix = '(?:MC|MX|FF)' AND docket[23] in \('[0-9]{1,8}'(?:,'[0-9]{1,8}')*\)\))*$/);
        }
    }
});

test('benchmark: keys recomputed from stored rows match the input keys (restart safety)', async () => {
    const run = await runBenchmark();
    const keys = new Set(run.items.map((i) => i.key));
    for (const record of run.dataset) assert.ok(keys.has(inputKey(record.inputType, record.inputValue, null)), record.inputValue);
    // Kill after half the rows, rebuild state from the dataset only, resume: no repeats, no double charge.
    const survived = run.dataset.slice(0, Math.floor(run.dataset.length / 2));
    const state = reconcileState({}, survived, null);
    const resumed = await runBenchmark(benchmarkInput(), { state });
    const all = [...survived, ...resumed.dataset];
    assert.equal(all.length, run.dataset.length);
    const okDots = all.filter((r) => r.status === 'ok').map((r) => r.dotNumber);
    assert.equal(new Set(okDots).size, okDots.length);
    assert.equal(resumed.charges.length, okDots.length - survived.filter((r) => r.status === 'ok').length);
});

for (const [kind, raw, dot, mc] of REAL) {
    test(`parser: ${kind} ${JSON.stringify(raw)} -> ${dot}`, () => {
        if (kind === 'mc') {
            const docket = parseDocket(raw);
            assert.equal(docket?.label, `MC-${mc}`);
            return;
        }
        const { items } = parseInput({ dotNumbers: [raw] });
        assert.equal(items.length, 1);
        assert.equal(items[0].error, null);
        assert.equal(items[0].lookup, 'dot');
        assert.equal(items[0].value, dot);
        assert.equal(items[0].key, `dot:${dot}`);
        assert.equal(inputKey('dot', items[0].inputValue), items[0].key);
    });
}

test('parser: the 7 invalid benchmark inputs stay invalid (free error rows)', () => {
    for (const [, raw] of BENCHMARK_CASES.filter((c) => c[0] === 'invalid')) {
        assert.equal(validateDot(raw), null, raw);
        const { items } = parseInput({ dotNumbers: [raw] });
        assert.equal(items.length, 1);
        assert.equal(items[0].value, null);
        assert.ok(items[0].error);
    }
});

test('parser: extra label forms and the shared grammar', () => {
    const cases = {
        'USDOT No. 264184': 'dot:264184', 'U.S. DOT # 264184': 'dot:264184', 'US-DOT: 264184': 'dot:264184',
        'DOT Number 264184': 'dot:264184', '(264184)': 'dot:264184', '264184;': 'dot:264184', '﻿264184': 'dot:264184',
        '264184 ': 'dot:264184', 'MX-12345': 'mc:MX-12345', 'ff 0012': 'mc:FF-12', 'MC No. 133655': 'mc:MC-133655',
        'MC:133655': 'mc:MC-133655', 'MC.133655': 'mc:MC-133655',
    };
    for (const [raw, key] of Object.entries(cases)) assert.equal(inputKey('dot', raw), key, raw);
    for (const raw of ['٢٦٤١٨٤', '２６４１８４', 'MC-١٢٣', '264184 OR 1=1', "264184' OR '1'='1", 'MC-123456789',
        'USDOT 1234567890', 'MCX123', 'DOTS 123', '264184.5', '1,23,456', 'MC-', 'USDOT#', '0000', 'MC-0000', '264184/1']) {
        assert.equal(parseIdentifier(raw), null, raw);
    }
    assert.equal(parseRow('A1 TRUCKING 24 LLC').ids.length, 0);
});

test('parser: bare MC numbers in mcNumbers are MC, in dotNumbers USDOT', () => {
    for (const raw of BARE_MC) {
        assert.equal(inputKey('mc', raw), `mc:MC-${raw.trim()}`);
        assert.equal(inputKey('dot', raw), `dot:${raw.trim()}`);
    }
});

test('dotNumbers entries naming a docket are looked up by docket, keyed like mcNumbers (deduplicated)', () => {
    const { items, duplicates } = parseInput({ dotNumbers: ['MC#133655', 'USDOT 5'], mcNumbers: ['MC-133655', 'USDOT#5', '7'] });
    assert.deepEqual(items.map((i) => [i.type, i.lookup, i.key]), [
        ['dot', 'mc', 'mc:MC-133655'], ['dot', 'dot', 'dot:5'], ['mc', 'mc', 'mc:MC-7'],
    ]);
    assert.equal(duplicates, 2);
    assert.deepEqual(items[0].value, { prefix: 'MC', number: '133655', label: 'MC-133655' });
});

test('an entry listing several identifiers becomes one item per identifier with a canonical value', () => {
    const { items } = parseInput({ dotNumbers: ['264184, 239039 MC-77'], mcNumbers: ['MC-5; USDOT 6; 8'] });
    assert.deepEqual(items.map((i) => [i.type, i.lookup, i.inputValue, i.key]), [
        ['dot', 'dot', '264184', 'dot:264184'],
        ['dot', 'dot', '239039', 'dot:239039'],
        ['dot', 'mc', 'MC-77', 'mc:MC-77'],
        ['mc', 'mc', 'MC-5', 'mc:MC-5'],
        ['mc', 'dot', 'USDOT 6', 'dot:6'],
        ['mc', 'mc', 'MC-8', 'mc:MC-8'],
    ]);
    for (const item of items) assert.equal(inputKey(item.type, item.inputValue), item.key);
});

test('usdotsText: header-aware CSV paste with USDOT and MC columns, bad lines named as free errors', () => {
    const text = '﻿Company,Phone,US DOT #,MC Number\n'
        + 'ACME,555,264184,133655\n'
        + 'BETA,555,,1264406\n'
        + '"GAMMA, INC",555,000239039,MC-77\n'
        + 'DELTA,555,n/a,\n'
        + 'ACME AGAIN,555,264184,\n';
    const { items, duplicates } = parseInput({ usdotsText: text });
    assert.deepEqual(items.map((i) => [i.lookup, i.inputValue, i.error === null]), [
        ['dot', '264184', true], ['mc', 'MC-1264406', true], ['dot', '239039', true], ['dot', 'DELTA,555,n/a,', false],
    ]);
    assert.equal(duplicates, 1);
    for (const item of items) assert.equal(inputKey(item.type, item.inputValue), item.key);
});

test('usdotsText: the benchmark CSV (header + 8 rows) yields its 8 carriers', () => {
    const lines = BENCHMARK_CASES.filter((c) => c[0] === 'csv_line');
    const { items } = parseInput({ usdotsText: `USDOT,Company\n${lines.map((c) => c[1]).join('\n')}` });
    assert.deepEqual(items.map((i) => i.value), lines.map((c) => c[2]));
});

test('usdotsText: plain list of messy lines, and type/size limits', () => {
    const { items } = parseInput({ usdotsText: 'USDOT# 264184\nDOT 239039, 223009\nMC - 142310\nTBD\n' });
    assert.deepEqual(items.map((i) => i.key), ['dot:264184', 'dot:239039', 'dot:223009', 'mc:MC-142310', 'invalid:dot:TBD']);
    assert.throws(() => parseInput({ usdotsText: ['264184'] }), /must be a string/);
    assert.throws(() => parseInput({ usdotsText: '1\n'.repeat(600_000) }), /at most/);
});

test('batch text parser: header-less rows, thousands separators, tab-separated rows', () => {
    const { entries, header } = parseBatchText('1,451,130\n6174183\tAS-SAKB LOGISTICS LLC\n"2,119,082",ACME\n');
    assert.equal(header, null);
    assert.deepEqual(entries.map((e) => identifierLabel(e.ident)), ['1451130', '6174183', '2119082']);
});

test('tabs survive in the stored inputValue so a tab-separated row keeps its key', () => {
    const raw = '6174183\tAS-SAKB LOGISTICS LLC';
    assert.equal(displayValue(raw), raw);
    assert.equal(inputKey('dot', displayValue(raw)), 'dot:6174183');
    assert.equal(displayValue('a\u0007b\nc'), 'a b c');
});

test('ReDoS: hostile messy inputs are handled in bounded time', () => {
    const started = process.hrtime.bigint();
    const evil = ['USDOT ' + ' '.repeat(100_000) + '1', 'MC' + '-'.repeat(100_000) + '1', '1,'.repeat(100_000),
        `${'"'.repeat(50_000)},1`, 'D.O.T. '.repeat(20_000), `${'0'.repeat(200_000)}1`, `${'a,'.repeat(100_000)}1`];
    for (const value of evil) {
        parseIdentifier(value);
        parseRow(value);
        parseInput({ dotNumbers: [value], mcNumbers: [value] });
    }
    parseBatchText(evil.join('\n'));
    assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 2000);
});
