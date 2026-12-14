/** Preloaded with --import by e2e.test.js: a stubbed Socrata API plus platform events and faults. */
import { Actor } from 'apify';
import { censusRow } from './helpers.js';

const mode = process.env.E2E_MODE ?? 'ok';

globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.hostname !== 'data.transportation.gov') throw new Error(`unexpected host ${url.hostname}`);
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (mode === 'census429' && url.pathname.endsWith('/az4n-8mr2.json')) {
        // T-067: the census answers 429 to everything; the SMS census lists USDOTs not starting with 9.
        return new Response(JSON.stringify({ message: 'Too many requests' }), { status: 429 });
    }
    if (url.pathname.endsWith('/kjg3-diqy.json')) {
        const dot = url.searchParams.get('dot_number');
        return json(dot && !dot.startsWith('9') ? [{
            dot_number: dot, legal_name: `SMS CARRIER ${dot}`, carrier_operation: 'A', phy_street: '1 MAIN ST',
            phy_city: 'OMAHA', phy_state: 'NE', telephone: '(402) 555-0100', email_address: 'ops@example.com',
            mcs150_date: '30-APR-22', add_date: '22-JAN-02', nbr_power_unit: '2', driver_total: '1',
            authorized_for_hire: 'true',
        }] : []);
    }
    if (url.pathname.endsWith('/az4n-8mr2.json')) {
        const dot = url.searchParams.get('dot_number');
        // USDOT numbers starting with 9 do not exist.
        return json(dot && !dot.startsWith('9') ? [censusRow({ dot_number: dot, legal_name: `CARRIER ${dot}` })] : []);
    }
    if (url.pathname.endsWith('/p2mt-9ige.json')) {
        const ordered = (process.env.E2E_OOS ?? '').split(',').filter(Boolean);
        return json(ordered.some((dot) => url.searchParams.get('$where').includes(`'${dot}'`))
            ? [{ oos_date: '20261201', oos_reason: 'UNSAT/UNFIT', status: 'ACTIVE' }] : []);
    }
    return json([]); // no insurance, revocations, crashes or authority rows on file
};

// The platform raises these while a run is in progress: here, right after the third charge.
if (mode === 'aborting' || mode === 'migrating') {
    const original = Actor.charge.bind(Actor);
    let charges = 0;
    Actor.charge = async (options) => {
        const result = await original(options);
        charges += 1;
        if (charges === 3) {
            Actor.config.getEventManager().emit(mode);
            await new Promise((resolve) => { setTimeout(resolve, 50); });
        }
        return result;
    };
}

// Billing resilience: the charge reaches the platform, then the call itself fails (third charge).
if (mode === 'chargefail') {
    const original = Actor.charge.bind(Actor);
    let charges = 0;
    Actor.charge = async (options) => {
        await original(options);
        charges += 1;
        if (charges === 3) throw new Error('charge response lost');
        return { chargedCount: options.count, eventChargeLimitReached: false };
    };
}
