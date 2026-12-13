import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { baseRecord, enrichCarrier, pickDocketMatch, resolveInput } from '../src/enrich.js';
import { parseInput } from '../src/input.js';
import { UpstreamError } from '../src/socrata.js';
import { DELTA_COLUMNS, ASOF, censusRow, fakeClient, insuranceRow } from './helpers.js';

const schema = JSON.parse(fs.readFileSync(new URL('../.actor/dataset_schema.json', import.meta.url)));
const inputSchema = JSON.parse(fs.readFileSync(new URL('../.actor/input_schema.json', import.meta.url)));

/** Minimal check of a record against the dataset schema Apify enforces on push. */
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

const item = (input) => parseInput(input).items[0];
const dotItem = item({ dotNumbers: ['264184'] });
const options = parseInput({ dotNumbers: ['1'] }).options;
const match = { row: censusRow(), docketNumber: null, warnings: [] };
const down = new UpstreamError('FMCSA data service returned HTTP 503.');
const handlers = {
    insurance: [insuranceRow()],
    revocations: [],
    crashes: (params) => (params.$select.includes('count(*)') ? [{ crash_count: '0' }] : []),
};

test('full enrichment produces a schema-conforming ok record', async () => {
    const record = await enrichCarrier(dotItem, match, { client: fakeClient(handlers), options, asOf: ASOF });
    assert.equal(record.status, 'ok');
    assert.equal(record.insurance.maxCoverageUsd, 1_000_000);
    assert.equal(record.revocations.count, 0);
    assert.equal(record.crashes.count, 0);
    assert.equal(record.carrierShieldUrl, 'https://carriershield.velagridlabs.com/carrier/264184');
    assert.equal(record.riskScore, 0);
    assert.deepEqual(record.enrichmentWarnings, []);
    assertMatchesSchema(record);
});

test('empty records also conform to the schema', () => {
    assertMatchesSchema(baseRecord(dotItem, { status: 'not_found' }));
    assertMatchesSchema(baseRecord(dotItem, { status: 'error', warnings: ['x'] }));
});

test('disabled sections are skipped and never queried', async () => {
    const client = fakeClient(handlers);
    const record = await enrichCarrier(dotItem, match, {
        client, options: { ...options, includeInsurance: false, includeRevocations: false, includeCrashes: false }, asOf: ASOF,
    });
    // Out-of-service orders and operating authority are safety checks and cannot be switched off.
    assert.deepEqual(client.calls.map((c) => c.dataset).sort(), ['authority', 'authorityHistory', 'outOfService']);
    assert.equal(record.status, 'ok');
    assert.deepEqual([record.insurance.status, record.revocations.status, record.crashes.status],
        ['skipped', 'skipped', 'skipped']);
    assert.equal(record.outOfService.status, 'ok');
});

test('a partial supplemental failure keeps the record, warns, and does not add risk points', async () => {
    const good = await enrichCarrier(dotItem, match, { client: fakeClient(handlers), options, asOf: ASOF });
    const record = await enrichCarrier(dotItem, match, {
        client: fakeClient({ ...handlers, insurance: down }), options, asOf: ASOF,
    });
    assert.equal(record.status, 'ok');
    assert.equal(record.insurance.status, 'unavailable');
    assert.equal(record.insurance.activeBipd, null);
    assert.equal(record.riskScore, good.riskScore);
    assert.match(record.enrichmentWarnings[0], /Insurance data unavailable.*503/);
    assertMatchesSchema(record);
});

test('when every requested supplemental dataset fails the record is an unbillable error', async () => {
    const client = fakeClient({
        insurance: down, revocations: down, crashes: down, outOfService: down, authority: down,
    });
    const record = await enrichCarrier(dotItem, match, { client, options, asOf: ASOF });
    assert.equal(record.status, 'error');
    assert.equal(record.legalName, 'EXAMPLE CARRIERS INC');
    assert.match(record.enrichmentWarnings.at(-1), /not billed/);
    assertMatchesSchema(record);
});

test('MC resolution prefers the active docket on an active carrier and reports the others', async () => {
    const docket = { prefix: 'MC', number: '150', label: 'MC-150' };
    const rows = [
        censusRow({ dot_number: '900', docket1: '150', docket1_status_code: 'I', status_code: 'I' }),
        censusRow({ dot_number: '100', docket1: '999', docket2prefix: 'MC', docket2: '000150', docket2_status_code: 'A' }),
        censusRow({ dot_number: '500', docket1: '150', docket1_status_code: 'I' }),
        censusRow({ dot_number: '700', docket1prefix: 'FF', docket1: '150' }),
    ];
    const picked = pickDocketMatch(rows, docket);
    assert.equal(picked.row.dot_number, '100');
    assert.deepEqual(picked.others, ['500', '900']);

    const [resolved] = await resolveInput(item({ mcNumbers: ['MC150'] }), { client: fakeClient({ census: rows }), options });
    assert.equal(resolved.docketNumber, 'MC-150');
    assert.match(resolved.warnings[0], /500, 900/);
});

test('resolution returns nothing for unknown carriers and respects maxResultsPerQuery', async () => {
    const empty = fakeClient({ census: [] });
    for (const input of [{ dotNumbers: ['1'] }, { mcNumbers: ['1'] }, { searchQueries: ['nobody'] }]) {
        assert.deepEqual(await resolveInput(item(input), { client: empty, options }), []);
    }
    const many = fakeClient({ census: Array.from({ length: 9 }, (_, i) => censusRow({ dot_number: String(i + 1) })) });
    const found = await resolveInput(item({ searchQueries: ['example'] }), {
        client: many, options: { ...options, maxResultsPerQuery: 4 },
    });
    assert.equal(found.length, 4);
});

test('input schema matches the code defaults and marks the token secret', () => {
    const props = inputSchema.properties;
    for (const key of ['maxResultsPerQuery', 'maxItems', 'includeInsurance', 'includeRevocations', 'includeCrashes',
        'maxConcurrency']) {
        assert.equal(props[key].default, options[key], key);
    }
    assert.equal(props.socrataAppToken.isSecret, true);
    assert.equal(props.socrataAppToken.default, undefined);
});
