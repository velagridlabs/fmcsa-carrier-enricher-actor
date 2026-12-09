import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    InputError, clampInt, inputKey, parseDocket, parseInput, sanitizeSearchQuery, validateDot, validateStateFilter,
} from '../src/input.js';
import * as queries from '../src/queries.js';
import { isPoBox } from '../src/risk.js';
import { parseFmcsaDate } from '../src/normalize.js';

test('USDOT: accepts 1-9 ASCII digits, strings or integers, and strips padding', () => {
    assert.equal(validateDot('264184'), '264184');
    assert.equal(validateDot(' 00264184 '), '264184');
    assert.equal(validateDot(264184), '264184');
    assert.equal(validateDot('999999999'), '999999999');
});

test('USDOT: rejects everything else', () => {
    const bad = ['', '0', '000', '1234567890', '12a', '-5', '1.5', '1e3', '１２３', '١٢٣', '1 OR 1=1', "1'--",
        '264184;', '264184\n1', -1, 1.5, 0, NaN, Infinity, null, undefined, {}, [], true];
    for (const value of bad) assert.equal(validateDot(value), null, JSON.stringify(value));
});

test('docket: MC / MX / FF variants resolve to a canonical form', () => {
    for (const raw of ['MC-133655', 'mc133655', 'MC 133655', '133655', 'MC-000133655'.replace('000', '0'), 133655]) {
        assert.equal(parseDocket(raw).label, 'MC-133655', String(raw));
    }
    assert.equal(parseDocket('MX-42').label, 'MX-42');
    assert.equal(parseDocket('ff000042').label, 'FF-42');
});

test('docket: rejects malformed and hostile values', () => {
    for (const raw of ['MC', 'MC-', 'MC-0', 'DOT123', 'MC--1', 'MC-123456789', "MC-1' OR '1'='1", 'MC-1;DROP', '', null, {}]) {
        assert.equal(parseDocket(raw), null, JSON.stringify(raw));
    }
});

test('search: allows real company names', () => {
    for (const name of ["O'Reilly Transport", 'J.B. Hunt', 'A & B Trucking, LLC', 'Union Select Freight', 'AT/T 24-7']) {
        assert.notEqual(sanitizeSearchQuery(name), null, name);
    }
    assert.equal(sanitizeSearchQuery('  swift   transport '), 'swift transport');
    assert.equal(sanitizeSearchQuery('O’Reilly'), "O'Reilly");
});

test('search: rejects SoQL injection payloads and out-of-bounds lengths', () => {
    const payloads = [
        "x' OR '1'='1", "' OR 1=1 --", "abc'; DROP TABLE x", 'abc -- comment', 'abc /* c */', 'abc */', 'a;b',
        "abc') OR ('1'='1", 'a%27b', 'name = 1', 'a"b', 'a\\b', 'a_b', 'a%b', "trailing'", "'leading", "a''b",
        'x\u0000y', 'a', 'x'.repeat(81), 'x'.repeat(100_000), 42, null, ['abc'],
    ];
    for (const payload of payloads) {
        assert.equal(sanitizeSearchQuery(payload), null, String(payload).slice(0, 40));
    }
});

test('queries: escape apostrophes and refuse unvalidated values', () => {
    const where = queries.censusSearch("O'Reilly", 'MO', 500);
    assert.match(where.$where, /'O''REILLY'/);
    assert.match(where.$where, /phy_state = 'MO'$/);
    assert.equal(where.$limit, 50);
    assert.throws(() => queries.censusSearch("x' OR 1=1", null, 5));
    assert.throws(() => queries.censusSearch('abc', "MO' OR '1", 5));
    assert.throws(() => queries.censusByDot('1 OR 1=1'));
    assert.throws(() => queries.censusByDocket({ prefix: "MC' OR '", number: '1' }));
    assert.throws(() => queries.censusByDocket({ prefix: 'MC', number: "1')" }));
    assert.throws(() => queries.insuranceByDot("1')--"));
    assert.throws(() => queries.revocationsByDot(undefined));
    assert.throws(() => queries.crashSummary('1', "20240101' OR '1"));
});

test('queries: DOT and docket lookups cover unpadded and zero-padded storage formats', () => {
    assert.equal(queries.insuranceByDot('264184').$where, "usdot_number in ('264184','00264184')");
    assert.match(queries.crashSummary('264184', '20241208').$where, /^dot_number in \('264184','00264184'\) AND /);
    const clause = queries.censusByDocket({ prefix: 'MC', number: '42' }).$where;
    assert.match(clause, /docket1 in \('42','000042','0000042'\)/);
    assert.match(clause, /docket3prefix = 'MC'/);
    // census.dot_number is numeric: a plain parameter, never interpolated
    assert.deepEqual(queries.censusByDot('264184'), { dot_number: '264184', $limit: 1 });
});

test('queries: a digits-only search is an exact USDOT lookup', () => {
    assert.deepEqual(queries.censusSearch('264184', 'WI', 10), { dot_number: '264184', $limit: 1, phy_state: 'WI' });
});

test('state filter whitelist', () => {
    assert.equal(validateStateFilter('tx'), 'TX');
    assert.equal(validateStateFilter('ON'), 'ON');
    assert.equal(validateStateFilter(''), null);
    assert.equal(validateStateFilter(undefined), null);
    for (const bad of ['ZZ', 'Texas', "T'", 5, {}]) assert.throws(() => validateStateFilter(bad), InputError);
});

test('clampInt', () => {
    assert.equal(clampInt(undefined, 1, 50, 10), 10);
    assert.equal(clampInt(null, 1, 50, 10), 10);
    assert.equal(clampInt('abc', 1, 50, 10), 10);
    assert.equal(clampInt(0, 1, 50, 10), 1);
    assert.equal(clampInt(1e9, 1, 50, 10), 50);
    assert.equal(clampInt(7.9, 1, 50, 10), 7);
});

test('parseInput: deduplicates, keeps invalid entries as unbillable errors, applies defaults', () => {
    const { items, duplicates, options } = parseInput({
        dotNumbers: ['264184', 264184, '00264184', 'abc', 'abc', '', null],
        mcNumbers: ['MC-1', 'mc1', '1'],
        searchQueries: ['Swift', 'SWIFT '],
    });
    assert.deepEqual(items.map((i) => [i.type, i.value === null]), [
        ['dot', false], ['dot', true], ['mc', false], ['search', false],
    ]);
    assert.equal(duplicates, 6);
    assert.deepEqual(options, {
        stateFilter: null,
        maxResultsPerQuery: 10,
        maxItems: 200,
        includeInsurance: true,
        includeRevocations: true,
        includeCrashes: true,
        maxConcurrency: 3,
    });
});

test('parseInput: fails fast on unusable input', () => {
    for (const input of [null, {}, { dotNumbers: [] }, { dotNumbers: '264184' }, { dotNumbers: ['1'], stateFilter: 'ZZ' },
        { dotNumbers: Array(10_001).fill('1') }]) {
        assert.throws(() => parseInput(input), InputError);
    }
});

test('input keys are stable when recomputed from a stored inputValue', () => {
    const { items } = parseInput({
        dotNumbers: [' 00264184', 'abc\u0007def', 'y'.repeat(500)],
        mcNumbers: ['mc 133655'],
        searchQueries: ['  O’Reilly  ', "bad' OR 1=1"],
        stateFilter: 'mo',
    });
    for (const item of items) {
        assert.equal(inputKey(item.type, item.inputValue, 'MO'), item.key);
        assert.ok(item.inputValue.length <= 100);
    }
});

test('ReDoS: hostile long inputs are handled in bounded time', () => {
    const started = process.hrtime.bigint();
    const evil = ['9'.repeat(200_000) + 'x', ' '.repeat(200_000), 'MC-' + '0'.repeat(200_000),
        "a'".repeat(100_000), '-'.repeat(200_000), 'P O '.repeat(50_000), '0'.repeat(200_000) + '!'];
    for (const value of evil) {
        validateDot(value);
        parseDocket(value);
        sanitizeSearchQuery(value);
        isPoBox(value);
        parseFmcsaDate(value);
        inputKey('dot', value);
    }
    assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 1000);
});
