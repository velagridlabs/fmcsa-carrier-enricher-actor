/**
 * SoQL parameter builders. Callers pass validated values; each builder re-asserts the shape of
 * anything it interpolates, so a validation bug upstream cannot become an injection.
 */
import { VALID_STATE_CODES, sanitizeSearchQuery } from './input.js';

export const INSURANCE_ROW_LIMIT = 500;
export const REVOCATION_ROW_LIMIT = 200;
export const RECENT_CRASH_LIMIT = 10;
export const OOS_ROW_LIMIT = 100;
export const AUTHORITY_ROW_LIMIT = 50;
export const AUTHORITY_HISTORY_ROW_LIMIT = 500;

const DIGITS_RE = /^[0-9]{1,9}$/;

function assertDigits(value) {
    if (typeof value !== 'string' || !DIGITS_RE.test(value)) throw new Error('Expected a digits-only identifier.');
    return value;
}

export function escapeSoqlLiteral(value) {
    return value.replaceAll("'", "''");
}

/**
 * Text columns could carry zero-padded identifiers (legacy FMCSA L&I files padded to 6-8 digits).
 * The live datasets are currently unpadded; querying both forms costs nothing and stays correct.
 */
export function paddedVariants(digits, widths) {
    assertDigits(digits);
    return [...new Set([digits, ...widths.map((width) => digits.padStart(width, '0'))])];
}

const quotedList = (values) => values.map((v) => `'${v}'`).join(',');

const usdotClause = (column, dot) => `${column} in (${quotedList(paddedVariants(dot, [8]))})`;

export function censusByDot(dot) {
    // census.dot_number is numeric and is passed as a plain parameter (no SoQL interpolation).
    return { dot_number: assertDigits(dot), $limit: 1 };
}

/** kjg3-diqy (SMS census): dot_number is text, passed as a plain parameter (no SoQL interpolation). */
export function smsCensusByDot(dot) {
    return { dot_number: assertDigits(dot), $limit: 5 };
}

export function censusByDocket({ prefix, number }) {
    if (!['MC', 'MX', 'FF'].includes(prefix)) throw new Error('Unsupported docket prefix.');
    const values = quotedList(paddedVariants(number, [6, 7]));
    const clause = [1, 2, 3]
        .map((n) => `(docket${n}prefix = '${prefix}' AND docket${n} in (${values}))`)
        .join(' OR ');
    return { $where: clause, $order: 'dot_number', $limit: 25 };
}

export function censusSearch(query, state, limit) {
    const clean = sanitizeSearchQuery(query);
    if (clean === null) throw new Error('Unsafe search query.');
    if (state && !VALID_STATE_CODES.has(state)) throw new Error('Unsafe state code.');
    const bounded = Math.min(50, Math.max(1, Math.trunc(limit)));

    // A digits-only query is a USDOT lookup, matching the CarrierShield search box.
    if (DIGITS_RE.test(clean)) {
        return { dot_number: clean, $limit: 1, ...(state ? { phy_state: state } : {}) };
    }

    const literal = escapeSoqlLiteral(clean.toUpperCase());
    let where = `(starts_with(upper(legal_name), '${literal}') OR starts_with(upper(dba_name), '${literal}'))`;
    if (state) where += ` AND phy_state = '${state}'`;
    // Active first, then name relevance, then USDOT number. Ranked by the server so that $limit keeps the best
    // matches; rankSearchMatches (enrich.js) applies the same order to the returned rows.
    const either = (test) => `${test('upper(legal_name)')} OR ${test('upper(dba_name)')}`;
    const exact = either((name) => `${name} = '${literal}'`);
    const wholeWord = either((name) => `starts_with(${name}, '${literal} ') OR starts_with(${name}, '${literal},')`);
    return {
        $where: where,
        $order: `case(status_code = 'A', 0, true, 1), case(${exact}, 0, ${wholeWord}, 1, true, 2), dot_number`,
        $limit: bounded,
    };
}

export function insuranceByDot(dot) {
    return {
        $where: usdotClause('usdot_number', dot),
        $order: 'effective_date DESC, policy_no, ins_form_code',
        $limit: INSURANCE_ROW_LIMIT,
    };
}

export function revocationsByDot(dot) {
    return {
        $where: usdotClause('usdot_number', dot),
        $order: 'order1_serve_date DESC, docket_number',
        $limit: REVOCATION_ROW_LIMIT,
    };
}

/** Federal out-of-service orders (p2mt-9ige): every order, rescinded or not, newest first. */
export function outOfServiceByDot(dot) {
    return {
        $where: usdotClause('dot_number', dot),
        $order: 'oos_date DESC',
        $limit: OOS_ROW_LIMIT,
    };
}

/** Operating authority (inys-ebih, Motus Carrier - All With History): one row per authority. */
export function authorityByDot(dot) {
    return {
        $select: 'docket_number,usdot_number,op_auth_type,op_auth_status,min_cov_amount,bipd_file',
        $where: usdotClause('usdot_number', dot),
        $order: 'docket_number',
        $limit: AUTHORITY_ROW_LIMIT,
    };
}

/**
 * Operating authority history (yu5v-wbh6): one row per status change. Pending and Withdrawn rows are
 * applications, not authority held, so they are left out. Re-grants need the older rows to be told apart from
 * first grants (see normalizeAuthorityHistory), so the whole history is read, not only the latest grant.
 */
export function authorityHistoryByDot(dot) {
    return {
        $select: 'docket_number,op_auth_type,op_auth_status,reason,status_change_date',
        $where: `${usdotClause('usdot_number', dot)} AND op_auth_status in ('Active','Inactive')`,
        $order: 'status_change_date DESC, docket_number, op_auth_type',
        $limit: AUTHORITY_HISTORY_ROW_LIMIT,
    };
}

function crashWhere(dot, since) {
    if (!/^[0-9]{8}$/.test(since)) throw new Error('Expected a YYYYMMDD date.');
    return `${usdotClause('dot_number', dot)} AND report_date >= '${since}'`;
}

export function crashSummary(dot, since) {
    return {
        $select: 'count(*) as crash_count, sum(fatalities::number) as fatalities, '
            + "sum(injuries::number) as injuries, count(case(tow_away = 'Y', 1)) as tow_aways",
        $where: crashWhere(dot, since),
    };
}

export function crashRecent(dot, since) {
    return {
        $select: 'crash_id,report_number,report_date,report_state,city,fatalities,injuries,tow_away,federal_recordable',
        $where: crashWhere(dot, since),
        $order: 'report_date DESC, crash_id DESC',
        $limit: RECENT_CRASH_LIMIT,
    };
}
