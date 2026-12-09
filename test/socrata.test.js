import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UpstreamError, backoffDelayMs, buildUrl, createSocrataClient } from '../src/socrata.js';

// A factory, so every attempt gets a fresh, un-teed body like a real fetch.
const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers });
const FAKE_TOKEN = 'fakeTokenForTests123';

function client(responses, options = {}) {
    const requests = [];
    const sleeps = [];
    const warnings = [];
    const instance = createSocrataClient({
        minIntervalMs: 0,
        random: () => 0.5,
        sleep: async (ms) => { sleeps.push(ms); },
        logger: { warning: (m) => warnings.push(m) },
        fetchImpl: async (url, init) => {
            requests.push({ url, init });
            const next = responses.length > 1 ? responses.shift() : responses[0];
            if (next instanceof Error) throw next;
            return next();
        },
        ...options,
    });
    return { ...instance, requests, sleeps, warnings };
}

test('requests are locked to the FMCSA host, never follow redirects and have a timeout', async () => {
    const c = client([json([{ a: 1 }])], { appToken: FAKE_TOKEN });
    assert.deepEqual(await c.query('census', { dot_number: '1', $where: "x = 'https://evil.example'" }), [{ a: 1 }]);
    const { url, init } = c.requests[0];
    assert.equal(url.protocol, 'https:');
    assert.equal(url.hostname, 'data.transportation.gov');
    assert.equal(url.pathname, '/resource/az4n-8mr2.json');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers['X-App-Token'], FAKE_TOKEN);
    assert.ok(!url.href.includes(FAKE_TOKEN));
});

test('only the four known datasets can be queried', () => {
    for (const key of ['users', '../x', '__proto__', 'toString']) assert.throws(() => buildUrl(key, {}));
});

test('429 and 5xx are retried with growing jittered backoff', async () => {
    const c = client([json({}, 429), json({}, 503), json({}, 500), json([{ ok: true }])]);
    assert.deepEqual(await c.query('crashes', {}), [{ ok: true }]);
    assert.equal(c.requests.length, 4);
    assert.deepEqual(c.sleeps, [375, 750, 1500]);
});

test('Retry-After is honored but capped', async () => {
    const c = client([json({}, 429, { 'retry-after': '3' }), json([])]);
    await c.query('census', {});
    assert.deepEqual(c.sleeps, [3000]);
    assert.equal(backoffDelayMs(1, '9999', () => 0), 15_000);
    assert.equal(backoffDelayMs(20, null, () => 1), 8000);
});

test('gives up after maxAttempts', async () => {
    const c = client([json({}, 502)]);
    await assert.rejects(c.query('census', {}), (err) => err instanceof UpstreamError && err.status === 502);
    assert.equal(c.requests.length, 4);
});

test('other 4xx errors are not retried', async () => {
    const c = client([json({ message: 'bad query' }, 400)]);
    await assert.rejects(c.query('census', {}), /HTTP 400/);
    assert.equal(c.requests.length, 1);
});

test('network errors and timeouts are retried and never leak their message or the token', async () => {
    const boom = new Error(`connect failed with ${FAKE_TOKEN}`);
    const c = client([boom], { appToken: FAKE_TOKEN, maxAttempts: 2 });
    await assert.rejects(c.query('census', {}), (err) => !err.message.includes(FAKE_TOKEN) && /network/.test(err.message));
    assert.equal(c.requests.length, 2);
    const timeout = Object.assign(new Error('aborted'), { name: 'TimeoutError' });
    await assert.rejects(client([timeout], { maxAttempts: 1 }).query('census', {}), /timed out/);
});

test('a real timeout aborts a hanging request', async () => {
    const hang = createSocrataClient({
        timeoutMs: 20,
        maxAttempts: 1,
        minIntervalMs: 0,
        fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
            const keepAlive = setTimeout(() => {}, 5000);
            signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(signal.reason); });
        }),
    });
    await assert.rejects(hang.query('census', {}), /timed out/);
});

test('oversized, non-JSON and non-array responses are rejected', async () => {
    const big = client([json(['x'.repeat(5000)])], { maxBytes: 1000 });
    await assert.rejects(big.query('census', {}), /size limit/);
    assert.equal(big.requests.length, 1);
    const declared = client([() => new Response('[]', { headers: { 'content-length': '999999999' } })]);
    await assert.rejects(declared.query('census', {}), /size limit/);
    const html = client([() => new Response('<html>')], { maxAttempts: 1 });
    await assert.rejects(html.query('census', {}), /invalid JSON/);
    await assert.rejects(client([json({ error: true })]).query('census', {}), /unexpected response/);
});

test('a rejected app token falls back to unauthenticated access', async () => {
    const c = client([json({}, 403), json([])], { appToken: FAKE_TOKEN });
    assert.deepEqual(await c.query('census', {}), []);
    assert.equal(c.requests[1].init.headers['X-App-Token'], undefined);
    assert.ok(c.warnings.every((w) => !w.includes(FAKE_TOKEN)));
    // 403 without a token is a plain failure, not a loop
    const anonymous = client([json({}, 403)]);
    await assert.rejects(anonymous.query('census', {}), /HTTP 403/);
    assert.equal(anonymous.requests.length, 1);
});

test('a malformed token is ignored rather than sent', async () => {
    const c = client([json([])], { appToken: 'bad\r\nX-Evil: 1' });
    await c.query('census', {});
    assert.equal(c.requests[0].init.headers['X-App-Token'], undefined);
    assert.ok(c.warnings.every((w) => !w.includes('X-Evil')));
});

test('unauthenticated requests are paced', async () => {
    const c = client([json([])], { minIntervalMs: undefined });
    await c.query('census', {});
    await c.query('census', {});
    assert.ok(c.sleeps.length === 1 && c.sleeps[0] > 200);
});
