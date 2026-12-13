// T-048: every dataset view column is a real output field, the output schema links every view, inputs match the code.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { enrichCarrier } from '../src/enrich.js';
import { TRACKED_FIELDS, changeColumns, classifyCarrier } from '../src/delta.js';
import { DEFAULT_STATE_STORE_NAME, STATE_STORE_NAME_PATTERN } from '../src/input.js';
import { DELTA_COLUMNS, censusRow, fakeClient, insuranceRow } from './helpers.js';

const json = (path) => JSON.parse(fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
const { views, fields } = json('.actor/dataset_schema.json');
const VIEWS = ['overview', 'out_of_service', 'high_risk', 'insurance_gaps', 'delta_changes'];
const item = { type: 'dot', inputValue: '264184' };
const enriched = (handlers) => enrichCarrier(item, { row: censusRow(), docketNumber: null, warnings: [] }, {
    client: fakeClient({ insurance: [insuranceRow()], ...handlers }),
    options: { includeInsurance: true, includeRevocations: true, includeCrashes: true },
});

/** A changed delta row: the widest row the Actor writes. */
async function deltaRow() {
    const saved = classifyCarrier(await enriched(), null).entry;
    const record = await enriched({ outOfService: [{ oos_date: '20261201' }] });
    return { ...changeColumns(classifyCarrier(record, saved)), ...record };
}

test('the five views exist and every column is a real, flattened and labelled output field', async () => {
    const row = await deltaRow();
    assert.deepEqual(Object.keys(views), VIEWS);
    for (const [name, view] of Object.entries(views)) {
        const { transformation, display } = view;
        assert.ok(view.title && view.description, name);
        assert.deepEqual(Object.keys(display.properties), transformation.fields, `${name}: one label per column, same order`);
        for (const column of transformation.fields) {
            const [head, ...rest] = column.split('.');
            assert.ok(Object.hasOwn(row, head), `${name}: ${column}`);
            if (rest.length) {
                assert.ok(transformation.flatten.includes(head), `${name}: ${head} must be flattened`);
                assert.ok(Object.hasOwn(row[head], rest.join('.')), `${name}: ${column}`);
            }
            assert.ok(display.properties[column].label);
            assert.match(display.properties[column].format, /^(text|number|date|link|boolean|image|array|object)$/);
        }
    }
    const lead = (name, n) => views[name].transformation.fields.slice(0, n);
    assert.deepEqual(lead('out_of_service', 1), ['outOfService.inEffect']);
    assert.deepEqual(lead('high_risk', 2), ['riskLevel', 'riskScore']);
    assert.deepEqual(lead('insurance_gaps', 1), ['insurance.bipdStatus']);
    assert.deepEqual(lead('delta_changes', 2), ['changeType', 'changeSummary']);
});

test('a delta row has exactly the fields declared in the dataset schema, and every tracked field is documented', async () => {
    const row = await deltaRow();
    assert.deepEqual(Object.keys(row).sort(), Object.keys(fields.properties).sort());
    assert.deepEqual(Object.keys(await enriched()).filter((name) => DELTA_COLUMNS.includes(name)), [], 'absent without delta mode');
    for (const field of TRACKED_FIELDS) assert.ok(fields.properties.changedFields.description.includes(field), field);
    assert.deepEqual(fields.properties.changeType.enum, ['new', 'updated', null]);
});

test('output schema is registered, version 1, and links every view plus the OUTPUT record', () => {
    const actor = json('.actor/actor.json');
    assert.equal(actor.output, './output_schema.json');
    assert.equal(actor.storages.dataset, './dataset_schema.json');
    const output = json('.actor/output_schema.json');
    assert.equal(output.actorOutputSchemaVersion, 1);
    assert.deepEqual(Object.values(output.properties).map((p) => p.template), [
        ...VIEWS.map((view) => `{{links.apiDefaultDatasetUrl}}/items?view=${view}`),
        '{{links.apiDefaultKeyValueStoreUrl}}/records/OUTPUT',
    ]);
    assert.ok(Object.values(output.properties).every((p) => p.type === 'string' && p.title && p.description));
});

test('input schema: delta mode is off by default and the store name rule matches the code', () => {
    const { deltaMode, stateStoreName } = json('.actor/input_schema.json').properties;
    assert.equal(deltaMode.default, false);
    assert.equal(stateStoreName.default, DEFAULT_STATE_STORE_NAME);
    assert.equal(stateStoreName.pattern, STATE_STORE_NAME_PATTERN);
});

test('listing: event name and price are unchanged, and delta mode is described the same way everywhere', () => {
    const spec = json('docs/APIFY_DEPLOY_SPEC.json');
    assert.deepEqual(Object.keys(spec.ppe_event), ['carrier-enriched']);
    assert.equal(spec.ppe_event['carrier-enriched'].eventPriceUsd, 0.004);
    assert.ok(spec.description.length <= 300 && spec.seoDescription.length <= 160, `${spec.description.length} ${spec.seoDescription.length}`);
    const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    for (const name of [...VIEWS, ...TRACKED_FIELDS, DEFAULT_STATE_STORE_NAME, 'deltaMode', 'stateStoreName', 'incompleteCheckCount']) {
        assert.ok(readme.includes(`\`${name}\``), `README documents ${name}`);
    }
});
