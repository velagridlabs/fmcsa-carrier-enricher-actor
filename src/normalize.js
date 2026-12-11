/** Normalization of raw FMCSA Socrata rows into the Actor's output shapes. */
import { stripLeadingZeros } from './input.js';
import { AUTHORITY_ROW_LIMIT, INSURANCE_ROW_LIMIT, OOS_ROW_LIMIT, REVOCATION_ROW_LIMIT } from './queries.js';

export const STATUS_LABELS = { A: 'Active', I: 'Inactive', O: 'Out of Service', P: 'Pending' };
const OPERATION_LABELS = { A: 'Interstate', B: 'Intrastate Only (HazMat)', C: 'Intrastate Only (Non-HazMat)' };
const SAFETY_RATING_LABELS = { S: 'Satisfactory', C: 'Conditional', U: 'Unsatisfactory' };
const INSURANCE_TYPES = { 1: 'BIPD', 2: 'CARGO', 3: 'BOND', 4: 'TRUST_FUND' };
const INSURANCE_CLASSES = { P: 'Primary', E: 'Excess' };
const MAX_LISTED_FILINGS = 50;
const MAX_LISTED_ORDERS = 25;
export const CRASH_WINDOW_MONTHS = 24;

export const INSURANCE_NOTE = 'FMCSA\'s public insurance file lists active and pending filings plus cancellation '
    + 'notices (BMC-35), and does not cover every carrier. No filing here is not proof that a carrier is uninsured: '
    + 'verify the certificate of insurance.';
export const OOS_NOTE = 'FMCSA out-of-service orders (p2mt-9ige). An order without a rescind date is in effect: '
    + 'the carrier may not operate until FMCSA rescinds it, whatever its USDOT status says.';
export const AUTHORITY_NOTE = 'FMCSA operating-authority records (inys-ebih) cover only part of carriers. No record '
    + 'means unknown, not inactive: verify authority in FMCSA L&I.';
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
        bipdStatus: null,
        activeBipdPolicyCount: null,
        bipdCancellationNoticeCount: null,
        bipdCancellationDate: null,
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

/** 'BMC-35', 'BMC35', 'bmc 35' and '35' all key to '35'; '91X' stays '91X'. */
const formKey = (form) => form?.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^BMC/, '') ?? null;

// BMC-35 cancels an insurance policy (BIPD or cargo), BMC-36 a surety bond. On a notice the effective date is the
// date coverage ENDS, so a notice is never coverage, whatever its ins_type_code.
const CANCELLATION_FORMS = new Set(['35', '36']);

/** Policy numbers are typed by hand ('URG-02339' vs 'URG02339'); compare alphanumerics only. */
const policyKey = (policy) => policy?.toUpperCase().replace(/[^0-9A-Z]/g, '') || null;

const dayKey = (date) => date?.toISOString().slice(0, 10) ?? null;

/**
 * Does cancellation notice `notice` end coverage filing `filing`? Same policy number: yes, unless the filing
 * starts after the notice takes effect (a reinstatement or new term on the same number). If either side has no
 * policy number, fall back to timing, as CarrierShield does: a filing that started before the notice and was
 * not received after it is the one being cancelled. A different policy number is separate coverage.
 */
function cancels(notice, filing) {
    if (notice.type !== filing.type) return false;
    const [nKey, fKey] = [policyKey(notice.policyNumber), policyKey(filing.policyNumber)];
    if (nKey && fKey && nKey !== fKey) return false;
    if (!notice.effectiveDate || !filing.effectiveDate) return true;
    if (filing.effectiveDate < notice.effectiveDate) {
        return Boolean(nKey && fKey) || !filing.receivedDate || !notice.receivedDate
            || filing.receivedDate <= notice.receivedDate;
    }
    // Same-day start: cancelled only if this filing was not received after the notice.
    return filing.effectiveDate === notice.effectiveDate
        && (!filing.receivedDate || !notice.receivedDate || filing.receivedDate <= notice.receivedDate);
}

/**
 * Three-state `activeBipd`:
 * - true: a BIPD filing (BMC-91/91X, or a policy whose BMC-35 takes effect in the future) is in force today;
 * - false: BIPD filings exist but none is in force (cancelled by a BMC-35 in effect, or not yet effective);
 * - null: the public file has no BIPD filing at all for this carrier (unfiled or not covered: unknown).
 */
export function normalizeInsurance(rows, { asOf = new Date() } = {}) {
    const today = dayKey(asOf);
    const seen = new Set();
    const filings = [];
    for (const row of rows) {
        const formCode = cleanStr(row.ins_form_code);
        const isNotice = CANCELLATION_FORMS.has(formKey(formCode));
        const typeCode = cleanStr(row.ins_type_code);
        // A BMC-35 without a type code is read the way CarrierShield reads every BMC-35: as a BIPD cancellation.
        const type = INSURANCE_TYPES[typeCode] ?? typeCode ?? (formKey(formCode) === '35' ? 'BIPD' : null);
        const classCode = code(row.ins_class_code);
        const filing = {
            formCode,
            type,
            coverageClass: classCode ? (INSURANCE_CLASSES[classCode] ?? classCode) : null,
            coverageUsd: coverageUsd(row.max_cov_amount, type),
            effectiveDate: isoDate(row.effective_date),
            receivedDate: isoDate(row.trans_date),
            insurer: cleanStr(row.insurance_company_name),
            policyNumber: cleanStr(row.policy_no),
            docketNumber: cleanStr(row.docket_number),
            isCancellationNotice: isNotice,
        };
        // The source file repeats identical rows.
        const identity = JSON.stringify({ ...filing, receivedDate: null });
        if (seen.has(identity)) continue;
        seen.add(identity);
        filings.push(filing);
    }

    const notices = filings.filter((f) => f.isCancellationNotice);
    const inEffect = (date) => !date || date <= today;
    const matched = new Set();
    for (const filing of filings) {
        if (filing.isCancellationNotice) {
            filing.state = inEffect(filing.effectiveDate) ? 'cancellation_effective' : 'cancellation_scheduled';
            filing.cancellationDate = filing.effectiveDate;
            continue;
        }
        const ending = notices.filter((n) => cancels(n, filing));
        ending.forEach((n) => matched.add(n));
        const ended = ending.filter((n) => inEffect(n.effectiveDate));
        const scheduled = ending.filter((n) => !inEffect(n.effectiveDate)).map((n) => n.effectiveDate).sort();
        if (ended.length) {
            filing.state = 'cancelled';
            filing.cancellationDate = ended.map((n) => n.effectiveDate).filter(Boolean).sort()[0] ?? null;
        } else if (filing.effectiveDate && filing.effectiveDate > today) {
            filing.state = 'pending';
            filing.cancellationDate = scheduled[0] ?? null;
        } else {
            filing.state = 'active';
            filing.cancellationDate = scheduled[0] ?? null;
        }
    }

    const bipd = filings.filter((f) => f.type === 'BIPD');
    const bipdNotices = bipd.filter((f) => f.isCancellationNotice);
    // A future-dated notice proves its policy is on file and in force until then, even when the source has
    // already dropped the BMC-91/91X row it cancels.
    const inForce = [
        ...bipd.filter((f) => f.state === 'active'),
        ...bipdNotices.filter((n) => n.state === 'cancellation_scheduled' && !matched.has(n)),
    ];
    const amounts = inForce.map((f) => f.coverageUsd).filter((v) => v !== null);

    let bipdStatus;
    let bipdCancellationDate = null;
    if (inForce.length) {
        const pendingDates = inForce.map((f) => f.cancellationDate);
        // Only when every in-force policy has a cancellation date is the carrier about to lose BIPD cover.
        bipdStatus = pendingDates.every(Boolean) ? 'cancellation_pending' : 'active';
        if (bipdStatus === 'cancellation_pending') bipdCancellationDate = pendingDates.sort().at(-1);
    } else if (bipd.some((f) => f.state === 'cancelled' || f.state === 'cancellation_effective')) {
        bipdStatus = 'cancelled';
        bipdCancellationDate = bipd
            .filter((f) => f.state === 'cancelled' || f.state === 'cancellation_effective')
            .map((f) => f.cancellationDate).filter(Boolean).sort().at(-1) ?? null;
    } else if (bipd.length) {
        bipdStatus = 'not_yet_effective';
    } else {
        bipdStatus = 'unfiled';
    }

    return {
        status: 'ok',
        activeBipd: bipdStatus === 'unfiled' ? null : inForce.length > 0,
        bipdStatus,
        activeBipdPolicyCount: inForce.length,
        bipdCancellationNoticeCount: bipdNotices.length,
        bipdCancellationDate,
        policyCount: filings.length,
        maxCoverageUsd: amounts.length ? Math.max(...amounts) : null,
        insurers: [...new Set(inForce.map((f) => f.insurer).filter(Boolean))],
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

const MAX_LISTED_OOS_ORDERS = 25;
const MAX_LISTED_AUTHORITIES = 20;

export function emptyOutOfService(status) {
    return {
        status,
        inEffect: null,
        activeOrderCount: null,
        rescindedOrderCount: null,
        latestOrderDate: null,
        latestOrderReason: null,
        latestRescindDate: null,
        orders: [],
        note: null,
    };
}

/**
 * p2mt-9ige has one order per row. An order is in effect while `rescind_date` is empty. The `status` column is
 * the USDOT number's status (data dictionary Rev03), not the order's, so it never decides whether an order is
 * active: an ACTIVE USDOT can be under an order, and an INACTIVE one can still have one in effect.
 */
export function normalizeOutOfService(rows) {
    const seen = new Set();
    const orders = [];
    for (const row of rows) {
        const rescindRaw = cleanStr(row.rescind_date);
        const order = {
            oosDate: isoDate(row.oos_date),
            reason: cleanStr(row.oos_reason) ?? 'Reason not listed',
            rescindDate: isoDate(rescindRaw),
            // Any rescind value, even one that does not parse, means FMCSA lifted the order.
            inEffect: rescindRaw === null,
            usdotStatus: code(row.status),
        };
        const identity = JSON.stringify(order);
        if (seen.has(identity)) continue;
        seen.add(identity);
        orders.push(order);
    }
    // Orders in effect first, newest first within each group.
    orders.sort((a, b) => (Number(b.inEffect) - Number(a.inEffect)) || (b.oosDate ?? '').localeCompare(a.oosDate ?? ''));
    const active = orders.filter((o) => o.inEffect);
    const rescinded = orders.filter((o) => !o.inEffect);
    const rescindDates = rescinded.map((o) => o.rescindDate).filter(Boolean).sort();

    return {
        status: 'ok',
        inEffect: active.length > 0,
        activeOrderCount: active.length,
        rescindedOrderCount: rescinded.length,
        latestOrderDate: active[0]?.oosDate ?? null,
        latestOrderReason: active[0]?.reason ?? null,
        latestRescindDate: rescindDates.at(-1) ?? null,
        orders: orders.slice(0, MAX_LISTED_OOS_ORDERS),
        note: OOS_NOTE + (rows.length >= OOS_ROW_LIMIT ? ' Results were truncated.' : ''),
    };
}

export function emptyAuthority(status) {
    return {
        status,
        overall: null,
        carrierAuthority: null,
        brokerAuthority: null,
        activeCount: null,
        pendingCount: null,
        inactiveCount: null,
        authorities: [],
        note: null,
    };
}

function authorityCategory(type) {
    const text = (type ?? '').toLowerCase();
    if (text.includes('broker')) return 'broker';
    if (text.includes('freight forwarder')) return 'freight_forwarder';
    if (text.includes('motor carrier') || text.includes('temporary authority')) return 'carrier';
    return 'other';
}

/** ACTIVE if any authority is active, else PENDING if any is pending, else INACTIVE; NONE_ON_FILE without rows. */
export function rollupAuthority(statuses) {
    if (!statuses.length) return 'NONE_ON_FILE';
    const set = new Set(statuses.map((s) => s.toUpperCase()));
    if (set.has('ACTIVE')) return 'ACTIVE';
    if (set.has('PENDING')) return 'PENDING';
    return 'INACTIVE';
}

const titleCase = (text) => text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();

/**
 * inys-ebih lists one row per operating authority. Census docket status stays 'A' after authority is revoked, so
 * this file is the only authority source. Amounts are whole dollars ("750000.000000"), despite the dictionary.
 */
export function normalizeAuthority(rows) {
    const seen = new Set();
    const authorities = [];
    for (const row of rows) {
        const authorityType = cleanStr(row.op_auth_type) ?? 'Operating authority';
        const entry = {
            docketNumber: cleanStr(row.docket_number),
            authorityType,
            category: authorityCategory(authorityType),
            status: titleCase(cleanStr(row.op_auth_status) ?? 'Unknown'),
            bipdRequiredUsd: coverageUsd(row.min_cov_amount, null),
            bipdOnFileUsd: coverageUsd(row.bipd_file, null),
        };
        const identity = `${entry.docketNumber}|${entry.authorityType}|${entry.status}`;
        if (seen.has(identity)) continue;
        seen.add(identity);
        authorities.push(entry);
    }
    const rank = { Active: 0, Pending: 1, Inactive: 2, Withdrawn: 3 };
    authorities.sort((a, b) => ((rank[a.status] ?? 4) - (rank[b.status] ?? 4))
        || a.category.localeCompare(b.category) || (a.docketNumber ?? '').localeCompare(b.docketNumber ?? ''));
    const statuses = authorities.map((a) => a.status);
    const byCategory = (category) => rollupAuthority(authorities.filter((a) => a.category === category).map((a) => a.status));

    return {
        status: 'ok',
        overall: rollupAuthority(statuses),
        carrierAuthority: byCategory('carrier'),
        brokerAuthority: byCategory('broker'),
        activeCount: statuses.filter((s) => s === 'Active').length,
        pendingCount: statuses.filter((s) => s === 'Pending').length,
        inactiveCount: statuses.filter((s) => s === 'Inactive' || s === 'Withdrawn').length,
        authorities: authorities.slice(0, MAX_LISTED_AUTHORITIES),
        note: AUTHORITY_NOTE + (rows.length >= AUTHORITY_ROW_LIMIT ? ' Results were truncated.' : ''),
    };
}

export function emptyAuthorityHistory(status) {
    return { status, latestGrant: null, heldSince: null };
}

/**
 * yu5v-wbh6 has one row per status change of each authority (docket number + authority type).
 *
 * The grant date of an authority is the day it was FIRST held: its earliest Active or Inactive row. Only
 * authorities with a 'Granted' row count. FMCSA writes a new 'Granted' row when an old authority comes back
 * after a suspension, so the newest 'Granted' row alone would report decades-old authorities as new.
 * `latestGrant` is the most recently granted authority; `heldSince` is the earliest date of any authority.
 */
export function normalizeAuthorityHistory(rows) {
    const byAuthority = new Map();
    let heldSince = null;
    for (const row of rows) {
        const status = code(row.op_auth_status);
        const date = isoDate(row.status_change_date);
        if (!date || (status !== 'ACTIVE' && status !== 'INACTIVE')) continue;
        const docketNumber = cleanStr(row.docket_number);
        const authorityType = cleanStr(row.op_auth_type) ?? 'Operating authority';
        const key = `${docketNumber}|${authorityType}`;
        const entry = byAuthority.get(key) ?? { date, authorityType, docketNumber, granted: false };
        if (date < entry.date) entry.date = date;
        if (status === 'ACTIVE' && code(row.reason) === 'GRANTED') entry.granted = true;
        byAuthority.set(key, entry);
        if (heldSince === null || date < heldSince) heldSince = date;
    }
    const [latest] = [...byAuthority.values()].filter((entry) => entry.granted)
        .sort((a, b) => b.date.localeCompare(a.date) || (a.docketNumber ?? '').localeCompare(b.docketNumber ?? '')
            || a.authorityType.localeCompare(b.authorityType));
    if (!latest) return { status: 'no_grant_on_file', latestGrant: null, heldSince };
    const { date, authorityType, docketNumber } = latest;
    return { status: 'ok', latestGrant: { date, authorityType, docketNumber }, heldSince };
}

/**
 * One status a broker can act on. Never "Active" while a federal out-of-service order is in effect or every
 * operating authority is inactive. ACTIVE_UNVERIFIED means the out-of-service check did not answer.
 */
export function deriveOperatingStatus({ statusCode, statusLabel }, outOfService, authority) {
    if (outOfService?.status === 'ok' && outOfService.inEffect) {
        return { operatingStatus: 'OUT_OF_SERVICE', operatingStatusLabel: 'Out of Service' };
    }
    if (statusCode !== 'A') {
        return { operatingStatus: 'USDOT_INACTIVE', operatingStatusLabel: `USDOT ${statusLabel ?? 'Unknown'}` };
    }
    if (authority?.status === 'ok' && authority.overall === 'INACTIVE') {
        return { operatingStatus: 'AUTHORITY_INACTIVE', operatingStatusLabel: 'Authority Inactive' };
    }
    if (authority?.status === 'ok' && authority.overall === 'PENDING') {
        return { operatingStatus: 'AUTHORITY_PENDING', operatingStatusLabel: 'Authority Pending' };
    }
    if (outOfService?.status !== 'ok') {
        return { operatingStatus: 'ACTIVE_UNVERIFIED', operatingStatusLabel: 'USDOT Active, out-of-service orders not checked' };
    }
    return { operatingStatus: 'ACTIVE', operatingStatusLabel: 'Active' };
}
