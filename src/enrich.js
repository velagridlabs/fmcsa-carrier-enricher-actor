/** Resolve one input entry to census rows, then enrich each carrier from the supplemental files. */
import * as queries from './queries.js';
import {
    canonicalId,
    crashWindowStart,
    deriveOperatingStatus,
    daysBetween,
    emptyAuthority,
    emptyAuthorityHistory,
    emptyCrashes,
    emptyInsurance,
    emptyOutOfService,
    emptyRevocations,
    formatDocket,
    normalizeCarrier,
    normalizeCrashes,
    normalizeAuthority,
    normalizeAuthorityHistory,
    normalizeInsurance,
    normalizeOutOfService,
    normalizeRevocations,
    parseFmcsaDate,
} from './normalize.js';
import { evaluateRisk } from './risk.js';
import { UpstreamError } from './socrata.js';
import { FALLBACK_WARNING, SMS_CENSUS_DATASET, smsRowToCensus } from './census_fallback.js';

export const CARRIERSHIELD_BASE = 'https://carriershield.velagridlabs.com/carrier/';
export const OOS_STATUS_LABEL = 'Out of Service (federal order)';
export const AUTHORITY_INACTIVE_STATUS_LABEL = 'Authority Inactive';
export const AUTHORITY_PENDING_STATUS_LABEL = 'Authority Pending';
// Dating the authority is an extra: a slow history file must not hold up the record for long.
const AUTHORITY_HISTORY_LIMITS = Object.freeze({ timeoutMs: 15_000, maxAttempts: 2 });
const SMS_CENSUS_LIMITS = Object.freeze({ timeoutMs: 15_000, maxAttempts: 2 });

/**
 * The census did not answer a USDOT lookup: read the carrier from the SMS census (T-067). A USDOT it does not
 * list, or no answer from it either, stays an upstream failure (never "not found").
 */
async function censusFallback(dot, cause, client) {
    let rows;
    try {
        rows = await client.query('smsCensus', queries.smsCensusByDot(dot), SMS_CENSUS_LIMITS);
    } catch (err) {
        const reason = err?.name === 'UpstreamError' ? err.message : 'Unexpected response.';
        throw new UpstreamError(`${cause.message} FMCSA's backup census (${SMS_CENSUS_DATASET}) did not answer `
            + `either: ${reason} Not checked; this does not mean the carrier does not exist.`);
    }
    const row = rows.find((r) => canonicalId(r.dot_number) === dot);
    if (!row) {
        throw new UpstreamError(`${cause.message} USDOT ${dot} is not in FMCSA's monthly census of active carriers `
            + `(${SMS_CENSUS_DATASET}) either, so it may be inactive; not checked until the full census answers.`);
    }
    return [{ row: smsRowToCensus(row), docketNumber: null, warnings: [FALLBACK_WARNING], censusFallback: true }];
}

/**
 * The headline status label. The census USDOT label ("Active") is kept in usdotStatusLabel; the headline never
 * reads "Active" over a federal out-of-service order or when every operating authority is inactive (matches
 * CarrierShield).
 */
export function headlineStatusLabel(operatingStatus, censusLabel) {
    if (operatingStatus === 'OUT_OF_SERVICE') return OOS_STATUS_LABEL;
    if (operatingStatus === 'AUTHORITY_INACTIVE') return AUTHORITY_INACTIVE_STATUS_LABEL;
    if (operatingStatus === 'AUTHORITY_PENDING') return AUTHORITY_PENDING_STATUS_LABEL;
    return censusLabel;
}

/** Every output row has the same keys, so the dataset schema always holds. */
export function baseRecord(item, { status, warnings = [], asOf = new Date() }) {
    return {
        inputType: item.type,
        inputValue: item.inputValue,
        status,
        dotNumber: null,
        docketNumber: null,
        legalName: null,
        dbaName: null,
        statusCode: null,
        statusLabel: null,
        usdotStatusLabel: null,
        operatingStatus: null,
        operatingStatusLabel: null,
        operationType: null,
        phyAddress: null,
        phyCity: null,
        phyState: null,
        phone: null,
        emailAddress: null,
        powerUnits: null,
        totalDrivers: null,
        mcs150Date: null,
        addDate: null,
        authorityAgeDays: null,
        authorityGrantDate: null,
        authorityGrantAgeDays: null,
        authorityHistoryStatus: 'skipped',
        safetyRating: null,
        insurance: emptyInsurance('skipped'),
        revocations: emptyRevocations('skipped'),
        crashes: emptyCrashes('skipped'),
        outOfService: emptyOutOfService('skipped'),
        operatingAuthority: emptyAuthority('skipped'),
        riskScore: null,
        riskLevel: null,
        riskFlags: [],
        enrichmentWarnings: warnings,
        carrierShieldUrl: null,
        fetchedAt: asOf.toISOString(),
    };
}

/**
 * A docket can be listed on several USDOT registrations (reissued or duplicated entries). Pick one
 * deterministically: docket active, then carrier active, then the newest registration.
 */
export function pickDocketMatch(rows, docket) {
    const slotOf = (row) => [1, 2, 3].find((n) => (
        String(row[`docket${n}prefix`] ?? '').toUpperCase() === docket.prefix
        && canonicalId(row[`docket${n}`]) === docket.number
    ));
    const ranked = rows
        .map((row) => ({ row, slot: slotOf(row) }))
        .filter((entry) => entry.slot !== undefined && canonicalId(entry.row.dot_number))
        .map((entry) => ({
            ...entry,
            rank: (String(entry.row[`docket${entry.slot}_status_code`] ?? '') === 'A' ? 2 : 0)
                + (entry.row.status_code === 'A' ? 1 : 0),
        }))
        .sort((a, b) => b.rank - a.rank || Number(b.row.dot_number) - Number(a.row.dot_number));
    if (!ranked.length) return null;
    return {
        row: ranked[0].row,
        others: ranked.slice(1).map((entry) => canonicalId(entry.row.dot_number)),
    };
}

/**
 * Name-search order: active USDOT registrations first, then exact names, then names where the query ends on a
 * whole word, then other prefix matches, then USDOT number. Mirrors the $order of queries.censusSearch.
 */
export function rankSearchMatches(rows, query) {
    const wanted = query.trim().toUpperCase();
    const relevance = (row) => Math.min(...[row.legal_name, row.dba_name].map((raw) => {
        const name = String(raw ?? '').trim().toUpperCase();
        if (name === wanted) return 0;
        return name.startsWith(`${wanted} `) || name.startsWith(`${wanted},`) ? 1 : 2;
    }));
    return rows
        .map((row) => ({ row, inactive: row.status_code === 'A' ? 0 : 1, relevance: relevance(row) }))
        .sort((a, b) => a.inactive - b.inactive || a.relevance - b.relevance
            || Number(a.row.dot_number) - Number(b.row.dot_number))
        .map((entry) => entry.row);
}

/**
 * @returns {Promise<Array<{ row: object, docketNumber: string|null, warnings: string[] }>>}
 *          empty when nothing matches. Upstream failures throw.
 */
export async function resolveInput(item, { client, options }) {
    // `lookup` is how to query; `type` is the input list the value came from.
    const lookup = item.lookup ?? item.type;
    if (lookup === 'dot') {
        let rows;
        try {
            rows = await client.query('census', queries.censusByDot(item.value));
        } catch (err) {
            if (err?.name !== 'UpstreamError') throw err;
            return censusFallback(item.value, err, client);
        }
        return rows.slice(0, 1).map((row) => ({ row, docketNumber: null, warnings: [] }));
    }

    if (lookup === 'mc') {
        const rows = await client.query('census', queries.censusByDocket(item.value));
        const match = pickDocketMatch(rows, item.value);
        if (!match) return [];
        const warnings = match.others.length
            ? [`${item.value.label} is also listed on USDOT ${match.others.join(', ')}; verify which one you mean.`]
            : [];
        return [{ row: match.row, docketNumber: formatDocket(item.value.prefix, item.value.number), warnings }];
    }

    const rows = await client.query(
        'census',
        queries.censusSearch(item.value, options.stateFilter, options.maxResultsPerQuery),
    );
    return rankSearchMatches(rows, item.value)
        .slice(0, options.maxResultsPerQuery)
        .filter((row) => canonicalId(row.dot_number))
        .map((row) => ({ row, docketNumber: null, warnings: [] }));
}

/**
 * Build the output record for one carrier. A failing supplemental dataset is reported as
 * `unavailable` and never fails the whole record, unless every requested one fails: that is an
 * upstream failure, so the record is `error` and is not billed.
 */
export async function enrichCarrier(item, match, { client, options, asOf = new Date() }) {
    const carrier = normalizeCarrier(match.row, { asOf });
    const dot = carrier.dotNumber;
    const warnings = [...match.warnings];
    let requested = 0;
    let failed = 0;

    const section = async (enabled, label, empty, load) => {
        if (!enabled) return empty('skipped');
        requested += 1;
        try {
            return await load();
        } catch (err) {
            failed += 1;
            const reason = err?.name === 'UpstreamError' ? err.message : 'Unexpected response.';
            warnings.push(`${label} data unavailable: ${reason}`);
            return empty('unavailable');
        }
    };

    // Authority history only dates the authority. It stays outside `section` on purpose: it must not count as a
    // delivered supplemental dataset, or a record whose every check failed would become billable.
    const loadAuthorityHistory = async () => {
        try {
            return normalizeAuthorityHistory(await client.query(
                'authorityHistory', queries.authorityHistoryByDot(dot), AUTHORITY_HISTORY_LIMITS,
            ));
        } catch (err) {
            const reason = err?.name === 'UpstreamError' ? err.message : 'Unexpected response.';
            warnings.push(`Authority history data unavailable: ${reason} New-authority detection used the USDOT registration date only.`);
            return emptyAuthorityHistory('unavailable');
        }
    };

    const since = crashWindowStart(asOf);
    // Out-of-service orders and operating authority are always checked: they decide whether the carrier may
    // operate at all, so they cannot be switched off.
    const [insurance, revocations, crashes, outOfService, authority, authorityHistory] = await Promise.all([
        section(options.includeInsurance, 'Insurance', emptyInsurance, async () => (
            normalizeInsurance(await client.query('insurance', queries.insuranceByDot(dot)), { asOf })
        )),
        section(options.includeRevocations, 'Revocation', emptyRevocations, async () => (
            normalizeRevocations(await client.query('revocations', queries.revocationsByDot(dot)))
        )),
        section(options.includeCrashes, 'Crash', emptyCrashes, async () => {
            const [summary, recent] = await Promise.all([
                client.query('crashes', queries.crashSummary(dot, since)),
                client.query('crashes', queries.crashRecent(dot, since)),
            ]);
            return normalizeCrashes(summary, recent);
        }),
        section(true, 'Out-of-service order', emptyOutOfService, async () => (
            normalizeOutOfService(await client.query('outOfService', queries.outOfServiceByDot(dot)))
        )),
        section(true, 'Operating authority', emptyAuthority, async () => (
            normalizeAuthority(await client.query('authority', queries.authorityByDot(dot)))
        )),
        loadAuthorityHistory(),
    ]);
    if (outOfService.status !== 'ok') {
        warnings.push('Federal out-of-service orders could not be checked: do not treat this carrier as cleared to operate.');
    }
    const grantDate = authorityHistory.latestGrant?.date ?? null;
    const operating = deriveOperatingStatus(carrier, outOfService, authority);

    const allFailed = requested > 0 && failed === requested;
    if (allFailed) warnings.push('All requested supplemental datasets failed. This record was not billed.');
    const risk = evaluateRisk({
        record: match.row, insurance, revocations, crashes, outOfService, authority, authorityHistory,
    }, { asOf });
    // A partial census record from the fallback never reads LOW (CarrierShield reports it INCOMPLETE).
    if (match.censusFallback && risk.riskLevel === 'LOW') risk.riskLevel = null;

    return {
        ...baseRecord(item, { status: allFailed || match.censusFallback ? 'error' : 'ok', warnings, asOf }),
        ...carrier,
        // The census USDOT status is kept in statusCode / usdotStatusLabel; the label never reads "Active" over
        // an out-of-service order or inactive operating authority.
        statusLabel: headlineStatusLabel(operating.operatingStatus, carrier.statusLabel),
        usdotStatusLabel: carrier.statusLabel,
        ...operating,
        docketNumber: match.docketNumber ?? carrier.docketNumber,
        authorityGrantDate: grantDate,
        authorityGrantAgeDays: grantDate ? Math.max(0, daysBetween(parseFmcsaDate(grantDate), asOf)) : null,
        authorityHistoryStatus: authorityHistory.status,
        insurance,
        revocations,
        crashes,
        outOfService,
        operatingAuthority: authority,
        ...risk,
        carrierShieldUrl: `${CARRIERSHIELD_BASE}${dot}`,
    };
}
