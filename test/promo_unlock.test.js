// T-057: broker exemption, new-authority dating (yu5v-wbh6), name-search ranking, listing copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { enrichCarrier, rankSearchMatches, resolveInput } from '../src/enrich.js';
import { parseInput } from '../src/input.js';
import { emptyAuthority, emptyAuthorityHistory, normalizeAuthority, normalizeAuthorityHistory } from '../src/normalize.js';
import * as queries from '../src/queries.js';
import { evaluateRisk, isMotorCarrier } from '../src/risk.js';
import { UpstreamError, buildUrl, createSocrataClient } from '../src/socrata.js';
import { ASOF, censusRow, fakeClient } from './helpers.js';

const read = (path) => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const score = (record, extra = {}) => evaluateRisk({ record, ...extra }, { asOf: ASOF });
const flag = (result, code) => result.riskFlags.find((f) => f.code === code);
const PROPERTY = 'Motor Carrier of Property (Except Household Goods)';
const BROKER = 'Broker of Property (Except Household Goods)';
const authority = (...types) => normalizeAuthority(types.map(([type, status = 'Active']) => (
    { docket_number: 'MC1', op_auth_type: type, op_auth_status: status }
)));
/** Live yu5v-wbh6 row shape. */
const hist = (date, reason, { status = 'Active', docket = 'MC84080722', type = PROPERTY } = {}) => (
    { docket_number: docket, op_auth_type: type, op_auth_status: status, reason, status_change_date: date }
);
const history = (...rows) => ({ authorityHistory: normalizeAuthorityHistory(rows) });
const dotItem = parseInput({ dotNumbers: ['264184'] }).items[0];
const { options } = parseInput({ dotNumbers: ['1'] });
const enrich = (row, handlers) => enrichCarrier(dotItem, { row, docketNumber: null, warnings: [] }, {
    client: fakeClient(handlers), options, asOf: ASOF,
});

// ---------- 1. ZERO_POWER_UNITS applies to motor carriers only

test('broker-only and other non-carrier entities with 0 power units get no ZERO_POWER_UNITS', () => {
    for (const carship of ['B', 'F', 'S;B', 'F;B', 'F;S;B', 'I;B', 'I', 'T', ' b ; s ']) {
        for (const auth of [undefined, emptyAuthority('unavailable'), authority(), authority([BROKER])]) {
            const result = score(censusRow({ carship, power_units: '0', total_drivers: '0' }), { authority: auth });
            assert.equal(flag(result, 'ZERO_POWER_UNITS'), undefined, carship);
        }
    }
    const missing = score(censusRow({ carship: 'B', power_units: undefined, total_drivers: undefined }));
    assert.equal(flag(missing, 'ZERO_POWER_UNITS'), undefined);
});

test('motor carriers with 0 power units keep +25, including dual carrier + broker entities', () => {
    for (const carship of ['C', 'C;B', 'C;S;B', 'F;C;S;B', undefined, '', 'R', 'B;X']) {
        for (const auth of [undefined, authority([BROKER]), authority([PROPERTY], [BROKER])]) {
            const result = score(censusRow({ carship, power_units: '0' }), { authority: auth });
            assert.equal(flag(result, 'ZERO_POWER_UNITS')?.points, 25, String(carship));
        }
    }
});

test('active motor carrier authority overrides a broker-only census entry; inactive or pending does not', () => {
    const row = censusRow({ carship: 'B', power_units: '0' });
    assert.equal(isMotorCarrier(row, authority([PROPERTY], [BROKER])), true);
    assert.equal(flag(score(row, { authority: authority([PROPERTY], [BROKER]) }), 'ZERO_POWER_UNITS').points, 25);
    for (const status of ['Inactive', 'Pending', 'Withdrawn']) {
        assert.equal(isMotorCarrier(row, authority([PROPERTY, status], [BROKER])), false, status);
    }
});

test('the broker exemption changes nothing else in the score', () => {
    const base = { power_units: '0', total_drivers: '0', email_address: 'x@gmail.com' };
    const carrier = score(censusRow({ ...base, carship: 'C' }));
    const broker = score(censusRow({ ...base, carship: 'B' }));
    assert.deepEqual(broker.riskFlags, carrier.riskFlags.filter((f) => f.code !== 'ZERO_POWER_UNITS'));
});

// ---------- 2. NEW_AUTHORITY_90D dates from the authority grant or the USDOT registration

test('a recent grant on an old USDOT number is flagged (live case USDOT 3891884)', async () => {
    const record = await enrich(censusRow({ add_date: '20220527' }), {
        authorityHistory: [hist('20261206', 'Granted')],
    });
    const found = flag(record, 'NEW_AUTHORITY_90D');
    assert.equal(found.points, 25);
    assert.match(found.detail, /^Triggered by the authority grant date\. .*MC84080722\) granted on 2026-12-06 \(2 days ago\)\. USDOT registration added on 2022-05-27/);
    assert.equal(flag(record, 'ESTABLISHED_AUTHORITY'), undefined);
    assert.equal(record.authorityGrantDate, '2026-12-06');
    assert.equal(record.authorityGrantAgeDays, 2);
    assert.equal(record.authorityHistoryStatus, 'ok');
    // The existing field keeps its meaning: age of the USDOT registration.
    assert.equal(record.addDate, '2022-05-27');
    assert.equal(record.authorityAgeDays, 1656);
});

test('the detail names the triggering date, and two recent dates score once', () => {
    const old = history(hist('20100101', 'GRANTED'));
    const recent = history(hist('20261201', 'Granted'));
    const usdotOnly = score(censusRow({ add_date: '20261101' }), old);
    assert.match(flag(usdotOnly, 'NEW_AUTHORITY_90D').detail, /^Triggered by the USDOT registration date\./);
    const both = score(censusRow({ add_date: '20261101' }), recent);
    assert.match(flag(both, 'NEW_AUTHORITY_90D').detail, /^Triggered by both the authority grant and the USDOT registration date\./);
    assert.equal(both.riskFlags.filter((f) => f.code === 'NEW_AUTHORITY_90D').length, 1);
});

test('age boundaries: 90 days is new, 91 to 179 is young, 180 is neither', () => {
    const at = (days) => new Date(ASOF.getTime() - days * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '');
    const codeFor = (days, viaGrant) => score(
        censusRow({ add_date: viaGrant ? '20251001' : at(days) }),
        viaGrant ? history(hist(at(days), 'Granted')) : {},
    ).riskFlags.map((f) => f.code).find((c) => /_AUTHORITY/.test(c));
    for (const viaGrant of [true, false]) {
        assert.equal(codeFor(0, viaGrant), 'NEW_AUTHORITY_90D');
        assert.equal(codeFor(90, viaGrant), 'NEW_AUTHORITY_90D');
        assert.equal(codeFor(91, viaGrant), 'YOUNG_AUTHORITY_180D');
        assert.equal(codeFor(179, viaGrant), 'YOUNG_AUTHORITY_180D');
        assert.equal(codeFor(180, viaGrant), undefined);
    }
});

test('a re-grant after a suspension keeps the original date (live case USDOT 1004080)', () => {
    const regrant = history(
        hist('20261103', 'Granted', { docket: 'MC426101' }),
        hist('20261027', 'Involuntary Suspension', { status: 'Inactive', docket: 'MC426101' }),
        hist('20020501', 'GRANTED', { docket: 'MC426101' }),
    );
    assert.equal(regrant.authorityHistory.latestGrant.date, '2002-05-01');
    const result = score(censusRow(), regrant);
    assert.equal(flag(result, 'NEW_AUTHORITY_90D'), undefined);
    assert.equal(flag(result, 'ESTABLISHED_AUTHORITY').points, -8);
});

test('reinstatements, pending and withdrawn rows are never a new grant', () => {
    const rows = [
        hist('20261101', 'Reinstated - legacy common/contract authority consolidation corrected'),
        hist('20261120', 'Initial Status', { status: 'Pending', docket: 'MC2' }),
        hist('20261121', 'Withdrawn by someone', { status: 'Withdrawn', docket: 'MC3' }),
    ];
    assert.deepEqual(normalizeAuthorityHistory(rows).status, 'no_grant_on_file');
    assert.equal(flag(score(censusRow(), history(...rows)), 'NEW_AUTHORITY_90D'), undefined);
    // Held since a legacy reinstatement, then granted again: dated from when it was first held.
    const legacy = normalizeAuthorityHistory([hist('20261119', 'Granted'), hist('20220228', 'Discontinued Revocation')]);
    assert.equal(legacy.latestGrant.date, '2022-02-28');
});

test('an application date does not make the grant older, and row order does not matter', () => {
    const rows = [hist('20250101', 'Initial Status', { status: 'Pending' }), hist('20261201', 'Granted')];
    assert.equal(normalizeAuthorityHistory(rows).latestGrant.date, '2026-12-01');
    assert.deepEqual(normalizeAuthorityHistory([...rows].reverse()), normalizeAuthorityHistory(rows));
});

test('a further authority on an established carrier is flagged and says so', () => {
    const result = score(censusRow(), history(
        hist('19960521', 'GRANTED', { docket: 'MC133655' }),
        hist('20261108', 'Granted', { docket: 'MC95792035', type: BROKER }),
    ));
    assert.match(flag(result, 'NEW_AUTHORITY_90D').detail, /Broker of Property.*Other operating authority on file since 1996-05-21\./);
});

test('no grant on file: falls back to the USDOT registration date, without a warning', async () => {
    const old = await enrich(censusRow(), { authorityHistory: [] });
    assert.equal(old.authorityHistoryStatus, 'no_grant_on_file');
    assert.equal(old.authorityGrantDate, null);
    assert.equal(old.authorityGrantAgeDays, null);
    assert.deepEqual(old.enrichmentWarnings, []);
    assert.equal(flag(old, 'NEW_AUTHORITY_90D'), undefined);
    const recent = await enrich(censusRow({ add_date: '20261101' }), { authorityHistory: [] });
    assert.match(flag(recent, 'NEW_AUTHORITY_90D').detail, /^Triggered by the USDOT registration date\. USDOT registration added on 2026-11-01/);
});

test('history unavailable: record stays ok, warns, and falls back to the USDOT registration date', async () => {
    const down = new UpstreamError('FMCSA request timed out.');
    const record = await enrich(censusRow({ add_date: '20261101' }), { authorityHistory: down });
    assert.equal(record.status, 'ok');
    assert.equal(record.authorityHistoryStatus, 'unavailable');
    assert.equal(record.authorityGrantDate, null);
    assert.match(record.enrichmentWarnings[0], /Authority history data unavailable: .*timed out.*USDOT registration date only/);
    assert.equal(flag(record, 'NEW_AUTHORITY_90D').points, 25);
    assert.deepEqual(
        score(censusRow(), { authorityHistory: emptyAuthorityHistory('unavailable') }),
        score(censusRow()),
    );
});

test('billing: a history answer alone never turns an all-failed record into a billable ok', async () => {
    const down = new UpstreamError('FMCSA data service returned HTTP 503.');
    const record = await enrich(censusRow(), {
        insurance: down, revocations: down, crashes: down, outOfService: down, authority: down,
        authorityHistory: [hist('20261201', 'Granted')],
    });
    assert.equal(record.status, 'error');
    assert.match(record.enrichmentWarnings.at(-1), /not billed/);
});

test('history query is bounded, validated and leaves applications out', () => {
    const url = buildUrl('authorityHistory', queries.authorityHistoryByDot('3891884'));
    assert.equal(url.pathname, '/resource/yu5v-wbh6.json');
    assert.match(url.searchParams.get('$where'), /^usdot_number in \('3891884','03891884'\) AND op_auth_status in \('Active','Inactive'\)$/);
    assert.equal(url.searchParams.get('$limit'), '500');
    assert.throws(() => queries.authorityHistoryByDot("1' OR '1"));
});

test('history lookup uses a tighter retry limit than the safety-critical datasets', async () => {
    let calls = 0;
    const client = createSocrataClient({
        fetchImpl: async () => { calls += 1; return new Response('', { status: 503 }); },
        sleep: async () => {}, minIntervalMs: 0,
    });
    await assert.rejects(client.query('authorityHistory', {}, { maxAttempts: 2 }), UpstreamError);
    assert.equal(calls, 2);
    await assert.rejects(client.query('authority', {}), UpstreamError);
    assert.equal(calls, 2 + 4);
    const seen = [];
    await enrichCarrier(dotItem, { row: censusRow(), docketNumber: null, warnings: [] }, {
        client: { query: async (dataset, params, limits) => { seen.push([dataset, limits]); return []; } }, options, asOf: ASOF,
    });
    assert.deepEqual(seen.filter(([, limits]) => limits), [['authorityHistory', { timeoutMs: 15_000, maxAttempts: 2 }]]);
});

// ---------- 3. Name search: active first, then relevance

test('name search ranks active above inactive, and the closest names first within each group', async () => {
    const row = (dot_number, legal_name, status_code, dba_name) => censusRow({ dot_number, legal_name, status_code, dba_name });
    const rows = [
        row('1', 'MD GLOBAL', 'I'),
        row('2', 'MD GLOBALINK LLC', 'A'),
        row('3', 'MD GLOBAL TRUCKING', 'A'),
        row('4', 'MD GLOBAL USA INC', 'P'),
        row('900', 'SOMEONE ELSE LLC', 'A', 'MD GLOBAL'),
        row('10', 'MD GLOBAL, INC', 'A'),
        row('5', 'MD GLOBAL EXPRESS', undefined),
    ];
    const expected = ['900', '3', '10', '2', '1', '4', '5'];
    assert.deepEqual(rankSearchMatches(rows, 'md global').map((r) => r.dot_number), expected);
    assert.deepEqual(rankSearchMatches([...rows].reverse(), 'md global').map((r) => r.dot_number), expected);

    const [item] = parseInput({ searchQueries: ['MD Global'] }).items;
    const found = await resolveInput(item, { client: fakeClient({ census: rows }), options: { ...options, maxResultsPerQuery: 4 } });
    assert.deepEqual(found.map((m) => m.row.dot_number), expected.slice(0, 4));
});

test('name search asks the server for the same order, so the limit keeps the best matches', () => {
    const { $order } = queries.censusSearch("O'Reilly", null, 10);
    assert.match($order, /^case\(status_code = 'A', 0, true, 1\), case\(upper\(legal_name\) = 'O''REILLY' OR upper\(dba_name\) = 'O''REILLY', 0, /);
    assert.match($order, /, 1, true, 2\), dot_number$/);
});

// ---------- 4. Listing copy

test('listing files: parse, bill per match, keep canonical links and avoid banned phrases', () => {
    const files = ['README.md', '.actor/actor.json', '.actor/input_schema.json', '.actor/output_schema.json',
        '.actor/dataset_schema.json', 'docs/APIFY_DEPLOY_SPEC.json'];
    const text = Object.fromEntries(files.map((f) => [f, read(f)]));
    const json = Object.fromEntries(files.slice(1).map((f) => [f, JSON.parse(text[f])]));
    const spec = json['docs/APIFY_DEPLOY_SPEC.json'];
    assert.ok(spec.seoTitle.length <= 60);
    assert.equal(spec.github_repo, 'velagridlabs/fmcsa-carrier-enricher-actor');
    assert.equal(json['.actor/actor.json'].output, './output_schema.json');
    assert.equal(json['.actor/output_schema.json'].actorOutputSchemaVersion, 1);
    assert.match(text['README.md'], /^> \*\*Public Beta:\*\*/m);
    assert.match(text['README.md'], /mcp\.apify\.com\/\?actors=velagrid\/fmcsa-carrier-enricher/);
    assert.match(text['README.md'], /Name searches bill per match/);
    assert.match(json['.actor/input_schema.json'].properties.searchQueries.description, /charged as one carrier-enriched event/);
    assert.match(spec.ppe_event['carrier-enriched'].eventDescription, /one event per returned ok match/);
    for (const [file, body] of Object.entries(text)) {
        assert.doesNotMatch(body, /Kkordik|deckme\.io|no browser|no prox(y|ies)|no login|(light(weight)?|thin|simple) wrapper|free open api|brand-new authorit/i, file);
    }
});
