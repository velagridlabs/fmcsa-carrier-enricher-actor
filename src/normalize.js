/** Normalization of raw FMCSA Socrata rows into the Actor's output shapes. */
import { stripLeadingZeros } from './input.js';
import { INSURANCE_ROW_LIMIT, REVOCATION_ROW_LIMIT } from './queries.js';

export const STATUS_LABELS = { A: 'Active', I: 'Inactive', O: 'Out of Service', P: 'Pending' };
const OPERATION_LABELS = { A: 'Interstate', B: 'Intrastate Only (HazMat)', C: 'Intrastate Only (Non-HazMat)' };
const SAFETY_RATING_LABELS = { S: 'Satisfactory', C: 'Conditional', U: 'Unsatisfactory' };
const INSURANCE_TYPES = { 1: 'BIPD', 2: 'CARGO', 3: 'BOND', 4: 'TRUST_FUND' };
const INSURANCE_CLASSES = { P: 'Primary', E: 'Excess' };
const MAX_LISTED_FILINGS = 50;
const MAX_LISTED_ORDERS = 25;
export const CRASH_WINDOW_MONTHS = 24;

export const INSURANCE_NOTE = 'FMCSA\'s public insurance file lists active or pending filings and does not cover every '
    + 'carrier. No filing here is not proof that a carrier is uninsured: verify the certificate of insurance.';
export const REVOCATION_NOTE = 'FMCSA\'s public suspension file starts in May 2026. A notice may since have been '
    + 'resolved, and no notice here does not describe earlier history.';

export function cleanStr(raw) {
    if (raw === null || raw === undefined) return null;
    return String(raw).trim() || null;
}

export function cleanInt(raw) {
    const text = cleanStr(raw);
    if (text === null) return null;
    const num = Number(text.replaceAll(',', ''));
    return Number.isFinite(num) ? Math.max(0, Math.trunc(num)) : null;
}

/** Identifiers may arrive zero-padded; the output is always the canonical unpadded form. */
export function canonicalId(raw) {
    const text = cleanStr(raw);
    return text === null ? null : stripLeadingZeros(text) || null;
}

/** Parses YYYYMMDD / YYYY-MM-DD (optionally followed by a time) into a UTC Date. */
export function parseFmcsaDate(raw) {
    const text = cleanStr(raw);
    if (text === null) return null;
    const match = /^([0-9]{4})-?([0-9]{2})-?([0-9]{2})(?:[ T]|$)/.exec(text);
    if (!match) return null;
    const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (year < 1900 || year > 2100) return null;
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null;
}

export const isoDate = (raw) => parseFmcsaDate(raw)?.toISOString().slice(0, 10) ?? null;

export function daysBetween(from, to) {
    const dayStart = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
    return Math.floor((dayStart - from.getTime()) / 86_400_000);
}

/** YYYYMMDD lower bound of the crash look-back window. */
export function crashWindowStart(asOf) {
    const year = asOf.getUTCFullYear() - CRASH_WINDOW_MONTHS / 12;
    const month = asOf.getUTCMonth();
    // Clamp Feb 29 to Feb 28 instead of rolling into March.
    const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return new Date(Date.UTC(year, month, Math.min(asOf.getUTCDate(), lastDay)))
        .toISOString().slice(0, 10).replaceAll('-', '');
}

export function formatPhone(raw) {
    const text = cleanStr(raw);
    if (text === null) return null;
    const digits = text.replace(/[^0-9]/g, '');
    if (digits.length === 10) return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
    if (digits.length === 11 && digits.startsWith('1')) {
        return `+1 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
    }
    return text;
}

export function formatDocket(prefix, number) {
    const digits = canonicalId(number);
    if (digits === null) return null;
    const label = cleanStr(prefix)?.toUpperCase();
    return label ? `${label}-${digits}` : digits;
}

const code = (raw) => cleanStr(raw)?.toUpperCase() ?? null;

export function normalizeCarrier(raw, { asOf = new Date() } = {}) {
    const dotNumber = canonicalId(raw.dot_number);
    const statusCode = code(raw.status_code);
    const operation = code(raw.carrier_operation);
    const rating = code(raw.safety_rating);
    const addDate = parseFmcsaDate(raw.add_date);

    return {
        dotNumber,
        docketNumber: formatDocket(raw.docket1prefix, raw.docket1),
        legalName: cleanStr(raw.legal_name),
        dbaName: cleanStr(raw.dba_name),
        statusCode,
        statusLabel: statusCode ? (STATUS_LABELS[statusCode] ?? statusCode) : 'Unknown',
        operationType: operation ? (OPERATION_LABELS[operation] ?? operation) : null,
        phyAddress: cleanStr(raw.phy_street),
        phyCity: cleanStr(raw.phy_city),
        phyState: cleanStr(raw.phy_state),
        phone: formatPhone(raw.phone),
        emailAddress: cleanStr(raw.email_address)?.toLowerCase() ?? null,
        powerUnits: cleanInt(raw.power_units),
        totalDrivers: cleanInt(raw.total_drivers),
        mcs150Date: isoDate(raw.mcs150_date),
        addDate: addDate?.toISOString().slice(0, 10) ?? null,
        authorityAgeDays: addDate ? Math.max(0, daysBetween(addDate, asOf)) : null,
        safetyRating: rating ? (SAFETY_RATING_LABELS[rating] ?? rating) : null,
    };
}

export function emptyInsurance(status) {
    return {
        status,
        activeBipd: null,
        activeBipdPolicyCount: null,
        policyCount: null,
        maxCoverageUsd: null,
        insurers: [],
        filings: [],
        note: null,
    };
}

/**
 * The BIPD data dictionary says amounts are "in thousands", but live values are whole dollars
 * (750000.00). Only an implausibly small BIPD value is read as thousands.
 */
function coverageUsd(raw, type) {
    const num = Number(cleanStr(raw)?.replaceAll(',', ''));
    if (!Number.isFinite(num) || num <= 0) return null;
    return type === 'BIPD' && num < 10_000 ? num * 1000 : num;
}

export function normalizeInsurance(rows, { asOf = new Date() } = {}) {
    const seen = new Set();
    const filings = [];
    for (const row of rows) {
        const typeCode = cleanStr(row.ins_type_code);
        const type = INSURANCE_TYPES[typeCode] ?? typeCode;
        const classCode = code(row.ins_class_code);
        const effective = parseFmcsaDate(row.effective_date);
        const filing = {
            formCode: cleanStr(row.ins_form_code),
            type,
            coverageClass: classCode ? (INSURANCE_CLASSES[classCode] ?? classCode) : null,
            coverageUsd: coverageUsd(row.max_cov_amount, type),
            effectiveDate: effective?.toISOString().slice(0, 10) ?? null,
            receivedDate: isoDate(row.trans_date),
            insurer: cleanStr(row.insurance_company_name),
            policyNumber: cleanStr(row.policy_no),
            docketNumber: cleanStr(row.docket_number),
            state: effective && effective > asOf ? 'pending' : 'active',
        };
        // The source file repeats identical rows.
        const identity = JSON.stringify({ ...filing, receivedDate: null });
        if (seen.has(identity)) continue;
        seen.add(identity);
        filings.push(filing);
    }

    const activeBipd = filings.filter((f) => f.type === 'BIPD' && f.state === 'active');
    const amounts = activeBipd.map((f) => f.coverageUsd).filter((v) => v !== null);

    return {
        status: 'ok',
        activeBipd: activeBipd.length > 0,
        activeBipdPolicyCount: activeBipd.length,
        policyCount: filings.length,
        maxCoverageUsd: amounts.length ? Math.max(...amounts) : null,
        insurers: [...new Set(activeBipd.map((f) => f.insurer).filter(Boolean))],
        filings: filings.slice(0, MAX_LISTED_FILINGS),
        note: INSURANCE_NOTE + (rows.length >= INSURANCE_ROW_LIMIT ? ' Results were truncated.' : ''),
    };
}

export function emptyRevocations(status) {
    return { status, count: null, recentOrderDate: null, recentOrderDesc: null, orders: [], note: null };
}

export function normalizeRevocations(rows) {
    const seen = new Set();
    const orders = [];
    for (const row of rows) {
        const order = {
            serveDate: isoDate(row.order1_serve_date),
            effectiveDate: isoDate(row.order1_effective_date),
            description: cleanStr(row.order1_type_desc),
            authorityType: cleanStr(row.op_auth_type),
            docketNumber: cleanStr(row.docket_number),
        };
        const identity = JSON.stringify(order);
        if (seen.has(identity)) continue;
        seen.add(identity);
        orders.push(order);
    }
    orders.sort((a, b) => (b.serveDate ?? '').localeCompare(a.serveDate ?? ''));

    return {
        status: 'ok',
        count: orders.length,
        recentOrderDate: orders[0]?.serveDate ?? null,
        recentOrderDesc: orders[0]?.description ?? null,
        orders: orders.slice(0, MAX_LISTED_ORDERS),
        note: REVOCATION_NOTE + (rows.length >= REVOCATION_ROW_LIMIT ? ' Results were truncated.' : ''),
    };
}

export function emptyCrashes(status) {
    return {
        status,
        windowMonths: CRASH_WINDOW_MONTHS,
        count: null,
        fatalities: null,
        injuries: null,
        towAways: null,
        recent: [],
    };
}

export function normalizeCrashes(summaryRows, recentRows) {
    const summary = summaryRows[0] ?? {};
    return {
        status: 'ok',
        windowMonths: CRASH_WINDOW_MONTHS,
        count: cleanInt(summary.crash_count) ?? 0,
        fatalities: cleanInt(summary.fatalities) ?? 0,
        injuries: cleanInt(summary.injuries) ?? 0,
        towAways: cleanInt(summary.tow_aways) ?? 0,
        recent: recentRows.map((row) => ({
            crashId: cleanStr(row.crash_id),
            reportNumber: cleanStr(row.report_number),
            reportDate: isoDate(row.report_date),
            state: cleanStr(row.report_state),
            city: cleanStr(row.city),
            fatalities: cleanInt(row.fatalities) ?? 0,
            injuries: cleanInt(row.injuries) ?? 0,
            towAway: code(row.tow_away) === 'Y',
            federalRecordable: code(row.federal_recordable) === 'Y',
        })),
    };
}
