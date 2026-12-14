/**
 * T-067: the FMCSA census (az4n-8mr2) answering HTTP 429. The dataset is paused instead of hammered, and USDOT
 * lookups fall back to FMCSA's SMS census (kjg3-diqy; rows in the exact live shape read on 2026-12-15).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSocrataClient, parseRetryAfterMs, UpstreamError } from '../src/socrata.js';
import { FALLBACK_WARNING, dmyToYyyymmdd, isFallbackRow, smsRowToCensus } from '../src/census_fallback.js';
import { enrichCarrier, resolveInput } from '../src/enrich.js';
import { parseInput } from '../src/input.js';
import { fakeClient } from './helpers.js';

const SMS_1000004 = {
    dot_number: '1000004', legal_name: 'RAY TRUCKING LLC', carrier_operation: 'C', hm_flag: 'false', pc_flag: 'false',
    phy_street: '218 PEACHTREE ST', phy_city: 'WARWICK', phy_state: 'GA', phy_zip: '31796', phy_country: 'US',
    mailing_street: 'PO BOX 281', mailing_city: 'WARWICK', mailing_state: 'GA', mailing_zip: '31796',
    mailing_country: 'US', telephone: '(229) 535-4140', email_address: 'MONTOYARAY@YMAIL.COM',
    mcs150_date: '30-APR-22', mcs150_mileage: '100', mcs150_mileage_year: '2022', add_date: '22-JAN-02',
    oic_state: 'GA', nbr_power_unit: '2', driver_total: '1', recent_mileage: '0', recent_mileage_year: '0',
    private_only: 'false', authorized_for_hire: 'true', exempt_for_hire: 'false', private_property: 'false',
    private_passenger_business: 'false', private_passenger_nonbusiness: 'false', migrant: 'false', us_mail: 'false',
    federal_government: 'false', state_government: 'false', local_government: 'false', indian_tribe: 'false',
    op_other: 'N',
};
const SMS_3101987 = {
    dot_number: '3101987', legal_name: 'EASTERN VIRGINIA NURSERY LLC', dba_name: 'CROOKHORN NURSERY',
    carrier_operation: 'A', hm_flag: 'false', pc_flag: 'false', phy_street: '2178 CROOKHORN RD', phy_city: 'MONTROSS',
    phy_state: 'VA', phy_zip: '22520-2817', phy_country: 'US', mailing_street: '2178 CROOKHORN RD',
    mailing_city: 'MONTROSS', mailing_state: 'VA', mailing_zip: '22520-2817', mailing_country: 'US',
    telephone: '(804) 493-8236', email_address: 'CHANDLERLF@HOTMAIL.COM', mcs150_date: '06-MAY-24',
    mcs150_mileage: '10400', mcs150_mileage_year: '2019', add_date: '26-FEB-18', oic_state: 'VA',
    nbr_power_unit: '3', driver_total: '2', private_only: 'true', authorized_for_hire: 'false',
    exempt_for_hire: 'false', private_property: 'true',
};
const SMS = { 1000004: SMS_1000004, 3101987: SMS_3101987 };
const ASOF = new Date('2026-12-15T12:00:00Z');
const THROTTLED = new UpstreamError('FMCSA data service returned HTTP 429.', { status: 429 });

const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers });

function client(responses, options = {}) {
    const requests = [];
    const sleeps = [];
    let clock = 1_000_000;
    const instance = createSocrataClient({
        minIntervalMs: 0,
        random: () => 0.5,
        sleep: async (ms) => { sleeps.push(ms); clock += ms; },
        now: () => clock,
        fetchImpl: async (url) => {
            requests.push(url);
            const next = responses.length > 1 ? responses.shift() : responses[0];
            return next();
        },
        ...options,
    });
    return { ...instance, requests, sleeps, advance: (ms) => { clock += ms; } };
}

// --------------------------------------------------------------------------- 429 handling

test('Retry-After parses delta-seconds and HTTP-dates', () => {
    const now = Date.UTC(2026, 11, 15, 12, 0, 0);
    assert.equal(parseRetryAfterMs('120', now), 120_000);
    assert.equal(parseRetryAfterMs(new Date(now + 90_000).toUTCString(), now), 90_000);
    assert.equal(parseRetryAfterMs(new Date(now - 90_000).toUTCString(), now), 0);
    assert.equal(parseRetryAfterMs(null, now), null);
    assert.equal(parseRetryAfterMs('soon', now), null);
    assert.equal(parseRetryAfterMs('1', now), 1000);
});

test('a long Retry-After is not waited out: the dataset is paused and later queries send nothing', async () => {
    const c = client([json({}, 429, { 'retry-after': '120' })]);
    await assert.rejects(c.query('census', { dot_number: '1' }), (err) => err.status === 429 && /paused/.test(err.message));
    assert.equal(c.requests.length, 1);
    assert.deepEqual(c.sleeps, []);
    await assert.rejects(c.query('census', { dot_number: '2' }), /rate-limiting/);
    assert.equal(c.requests.length, 1);
    // Other datasets are not paused.
    await assert.rejects(c.query('insurance', { usdot_number: '2' }));
    assert.equal(c.requests.length, 2);
});

test('a 429 that outlasts the retries pauses the dataset, doubling while it persists', async () => {
    const c = client([json({}, 429)]);
    await assert.rejects(c.query('census', {}));
    assert.equal(c.requests.length, 4); // the usual bounded retries
    c.advance(29_000);
    await assert.rejects(c.query('census', {}), /about 1 s/); // still paused
    assert.equal(c.requests.length, 4);
    c.advance(1_000);
    await assert.rejects(c.query('census', {}), /about 60 s/); // one probe, 429 again: twice as long
    assert.equal(c.requests.length, 8);
});

test('after the pause one probe goes out, and a success clears the pause', async () => {
    const c = client([json({}, 429, { 'retry-after': '60' }), json([{ ok: 1 }])]);
    await assert.rejects(c.query('census', {}));
    c.advance(60_000);
    assert.deepEqual(await c.query('census', {}), [{ ok: 1 }]);
    assert.deepEqual(await c.query('census', {}), [{ ok: 1 }]);
    assert.equal(c.requests.length, 3);
});

// --------------------------------------------------------------------------- mapping

test('SMS census rows map to census field names', () => {
    const raw = smsRowToCensus(SMS_1000004, ASOF);
    assert.ok(isFallbackRow(raw));
    assert.equal(raw.status_code, 'A');
    assert.equal(raw.mcs150_date, '20220430');
    assert.equal(raw.add_date, '20020122');
    assert.equal(raw.phone, '(229) 535-4140');
    assert.equal(raw.power_units, '2');
    assert.equal(raw.total_drivers, '1');
    assert.equal(raw.classdef, 'AUTHORIZED FOR HIRE');
    assert.equal(raw.carrier_mailing_street, 'PO BOX 281');
    assert.equal(dmyToYyyymmdd('01-JUN-74', ASOF), '19740601');
    assert.equal(dmyToYyyymmdd('31-FEB-24', ASOF), null);
    assert.equal(dmyToYyyymmdd('garbage', ASOF), null);
    assert.equal(smsRowToCensus(SMS_3101987, ASOF).classdef, 'PRIVATE PROPERTY');
});

// --------------------------------------------------------------------------- lookups

const options = parseInput({ dotNumbers: ['1'] }).options;
const smsHandler = (params) => (SMS[params.dot_number] ? [SMS[params.dot_number]] : []);

for (const dot of ['1000004', '3101987']) {
    test(`USDOT ${dot} during a census 429 comes from the SMS census, unbilled and never LOW`, async () => {
        const fake = fakeClient({ census: THROTTLED, smsCensus: smsHandler });
        const item = parseInput({ dotNumbers: [dot] }).items[0];
        const matches = await resolveInput(item, { client: fake, options });
        assert.equal(matches.length, 1);
        assert.equal(matches[0].censusFallback, true);
        const record = await enrichCarrier(item, matches[0], { client: fake, options, asOf: ASOF });
        assert.equal(record.status, 'error'); // delivered, but an upstream failure: never billed, never a delta
        assert.equal(record.dotNumber, dot);
        assert.equal(record.legalName, SMS[dot].legal_name);
        assert.equal(record.statusCode, 'A');
        assert.ok(record.enrichmentWarnings.includes(FALLBACK_WARNING));
        assert.notEqual(record.riskLevel, 'LOW');
        assert.ok(record.riskFlags.every((f) => f.points >= 0), 'no stability credit');
        assert.deepEqual(fake.calls.map((c) => c.dataset).slice(0, 2), ['census', 'smsCensus']);
    });
}

test('the fallback scores MCS-150 on the 390.19 schedule', async () => {
    const fake = fakeClient({ census: THROTTLED, smsCensus: smsHandler });
    const item = parseInput({ dotNumbers: ['1000004'] }).items[0];
    const [match] = await resolveInput(item, { client: fake, options });
    const record = await enrichCarrier(item, match, { client: fake, options, asOf: ASOF });
    assert.ok(record.riskFlags.some((f) => f.code === 'OVERDUE_MCS150')); // April 2026 due date missed
});

test('a USDOT missing from the SMS census stays an upstream failure, never not_found', async () => {
    const fake = fakeClient({ census: THROTTLED, smsCensus: [] });
    const item = parseInput({ dotNumbers: ['9999991'] }).items[0];
    await assert.rejects(resolveInput(item, { client: fake, options }), (err) => err.name === 'UpstreamError'
        && /monthly census of active carriers/.test(err.message) && /HTTP 429/.test(err.message));
});

test('when the SMS census fails too, the error says neither source answered', async () => {
    const fake = fakeClient({ census: THROTTLED, smsCensus: THROTTLED });
    const item = parseInput({ dotNumbers: ['1000004'] }).items[0];
    await assert.rejects(resolveInput(item, { client: fake, options }), (err) => err.name === 'UpstreamError'
        && /backup census \(kjg3-diqy\) did not answer/.test(err.message));
});

test('MC and name lookups do not use the fallback (the SMS census has no dockets)', async () => {
    const fake = fakeClient({ census: THROTTLED, smsCensus: smsHandler });
    const item = parseInput({ mcNumbers: ['MC-133655'] }).items[0];
    await assert.rejects(resolveInput(item, { client: fake, options }), /HTTP 429/);
    assert.deepEqual(fake.calls.map((c) => c.dataset), ['census']);
});
