// End to end: the real Apify SDK, local storage and local pay-per-event emulation; only fetch is stubbed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const DOTS = Array.from({ length: 10 }, (_, i) => String(1000 + i));

async function runActor(input, { mode = 'ok', env = {}, account = null } = {}) {
    // `account`: a storage folder that outlives the run, as named stores do on the platform.
    const dir = account ?? await mkdtemp(path.join(tmpdir(), 'fmcsa-e2e-'));
    if (account) await rm(path.join(dir, 'datasets'), { recursive: true, force: true });
    const kv = path.join(dir, 'key_value_stores', 'default');
    await mkdir(kv, { recursive: true });
    await writeFile(path.join(kv, 'INPUT.json'), JSON.stringify(input));
    const run = spawnSync(process.execPath, [
        '--import', pathToFileURL(path.join(here, 'fixtures-fetch.js')).href, path.join(here, '..', 'src', 'main.js'),
    ], {
        encoding: 'utf8',
        timeout: 60_000,
        env: {
            PATH: process.env.PATH,
            CRAWLEE_STORAGE_DIR: dir,
            ACTOR_TEST_PAY_PER_EVENT: 'true',
            ACTOR_USE_CHARGING_LOG_DATASET: 'true',
            E2E_MODE: mode,
            ...env,
        },
    });
    const readAll = async (name) => {
        const folder = path.join(dir, 'datasets', name);
        const files = await readdir(folder).catch(() => []);
        return Promise.all(files.filter((f) => /^\d+\.json$/.test(f)).map(async (f) => JSON.parse(await readFile(path.join(folder, f)))));
    };
    const readKey = (key) => readFile(path.join(kv, `${key}.json`), 'utf8').then(JSON.parse, () => null);
    const result = {
        code: run.status,
        log: `${run.stdout}${run.stderr}`,
        items: await readAll('default'),
        charged: (await readAll('charging_log')).filter((c) => c.eventName === 'carrier-enriched').reduce((sum, c) => sum + c.chargedCount, 0),
        output: await readKey('OUTPUT'),
        state: await readKey('RUN_STATE'),
    };
    if (!account) await rm(dir, { recursive: true, force: true });
    return result;
}

const okRows = (items) => items.filter((i) => i.status === 'ok');

test('end to end: charges once per ok carrier, not_found is free, OUTPUT.charged is the SDK count', async () => {
    const run = await runActor({ dotNumbers: [...DOTS.slice(0, 4), '999001'] });
    assert.equal(run.code, 0, run.log);
    assert.equal(run.items.length, 5);
    assert.equal(okRows(run.items).length, 4);
    assert.equal(run.charged, 4);
    assert.equal(run.output.charged, 4);
    assert.equal(run.output.notFound, 1);
    assert.equal(run.output.status, 'succeeded');
    assert.equal(run.state.pending, null);
});

test('end to end: an aborting event drains the commit in flight and writes RUN_STATE and OUTPUT before exit', async () => {
    const run = await runActor({ dotNumbers: DOTS, maxConcurrency: 1 }, { mode: 'aborting' });
    assert.equal(run.code, 0, run.log);
    assert.equal(okRows(run.items).length, 3);
    assert.equal(run.charged, 3);
    assert.equal(run.output.status, 'aborted');
    assert.equal(run.output.charged, 3);
    assert.equal(run.output.ok, 3);
    assert.equal(run.state.pending, null);
});

test('end to end: a migrating event saves progress and the run resumes as a new segment without repeats', async () => {
    const run = await runActor({ dotNumbers: DOTS, maxConcurrency: 2 }, { mode: 'migrating' });
    assert.equal(run.code, 0, run.log);
    assert.equal(run.items.length, 10);
    assert.equal(new Set(run.items.map((i) => i.dotNumber)).size, 10);
    assert.equal(run.charged, 10);
    assert.equal(run.output.charged, 10);
    assert.equal(run.output.status, 'succeeded');
    assert.equal(run.output.runSegments, 2);
});

test('end to end: a lost charge response fails the run and leaves the carrier pending for the resurrect', async () => {
    const run = await runActor({ dotNumbers: DOTS, maxConcurrency: 1 }, { mode: 'chargefail' });
    assert.notEqual(run.code, 0);
    assert.equal(okRows(run.items).length, 3);
    assert.equal(run.charged, 3);
    assert.equal(run.output.charged, 3);
    assert.equal(run.output.status, 'failed');
    assert.equal(run.output.awaitingChargeConfirmation, 1);
    assert.equal(run.state.pending.dotNumber, '1002');
});

test('end to end: delta mode over three runs with a real named store delivers and charges only the changed carrier', async () => {
    const account = await mkdtemp(path.join(tmpdir(), 'fmcsa-e2e-delta-'));
    const input = { dotNumbers: [...DOTS.slice(0, 4), '999001'], deltaMode: true, stateStoreName: 'e2e-watch' };
    try {
        const first = await runActor(input, { account });
        assert.equal(first.code, 0, first.log);
        assert.equal(first.charged, 4);
        assert.ok(okRows(first.items).every((r) => r.changeType === 'new'));

        const second = await runActor(input, { account });
        assert.equal(second.code, 0, second.log);
        assert.equal(okRows(second.items).length, 0);
        assert.equal(second.charged, 0);
        assert.equal(second.output.deltaSkippedUnchanged, 4);
        assert.match(second.log, /0 new and 0 changed carriers delivered, 4 unchanged skipped at \$0/);

        const third = await runActor(input, { account, env: { E2E_OOS: '1002' } });
        assert.equal(third.code, 0, third.log);
        assert.deepEqual(okRows(third.items).map((r) => [r.dotNumber, r.changeType]), [['1002', 'updated']]);
        assert.equal(third.charged, 1);
        assert.deepEqual(third.items.find((r) => r.status === 'ok').changes[0], {
            field: 'operatingStatus', label: 'Operating status', previousValue: 'ACTIVE', currentValue: 'OUT_OF_SERVICE',
        });

        const foreign = path.join(account, 'key_value_stores', 'e2e-watch', 'MANIFEST.json');
        await writeFile(foreign, JSON.stringify({ actor: 'someone-else' }));
        const refused = await runActor(input, { account });
        assert.notEqual(refused.code, 0);
        assert.match(refused.log, /already used by something else.*Use another stateStoreName/);
        assert.equal(refused.charged, 0);
    } finally {
        await rm(account, { recursive: true, force: true });
    }
});

test('end to end: census 429 (T-067) delivers SMS census rows unbilled and reports the outage', async () => {
    const run = await runActor({ dotNumbers: ['1000004', '3101987', '999001'] }, { mode: 'census429' });
    assert.equal(run.charged, 0);
    assert.equal(run.items.length, 3);
    assert.ok(run.items.every((i) => i.status === 'error'));
    const byDot = Object.fromEntries(run.items.map((i) => [i.inputValue, i]));
    assert.equal(byDot['1000004'].legalName, 'SMS CARRIER 1000004');
    assert.equal(byDot['3101987'].dotNumber, '3101987');
    assert.ok(byDot['1000004'].enrichmentWarnings.some((w) => w.includes('kjg3-diqy')));
    assert.equal(byDot['999001'].legalName, null);
    assert.match(byDot['999001'].enrichmentWarnings.join(' '), /monthly census of active carriers/);
    // The census was paused after its first 429 burst, not queried once per carrier.
    assert.match(run.log, /not querying it for 30 s/);
    assert.match(run.log, /backup census \(kjg3-diqy\)/);
});
