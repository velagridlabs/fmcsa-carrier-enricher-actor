/**
 * Deterministic 0-100 double-brokering and compliance risk score.
 *
 * Registration-data rules mirror CarrierShield's risk engine point for point. Supplemental rules only fire on
 * data actually returned: an unavailable or skipped dataset never adds or removes points.
 */
import { cleanInt, cleanStr, daysBetween, parseFmcsaDate } from './normalize.js';
import { isFallbackRow } from './census_fallback.js';

const FREE_WEBMAIL_DOMAINS = new Set([
    'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'aol.com', 'live.com', 'msn.com',
    'icloud.com', 'ymail.com', 'protonmail.com', 'proton.me', 'mail.com', 'gmx.com',
]);

// Whitespace is collapsed before matching, so no unbounded quantifier is needed.
const PO_BOX_RE = /(?:^|[ ,/#])(?:P\.? ?O\.? ?BOX|POST OFFICE BOX|POB [0-9]|PMB [0-9])(?:\b|$)/i;

// An unrescinded federal out-of-service order forbids operating at all: it forces CRITICAL (score >= 85) and,
// like cancelled insurance or inactive/pending authority, voids tenure and fleet credits.
export const OOS_ORDER_CODE = 'FMCSA_OUT_OF_SERVICE_ORDER';
export const OOS_MIN_SCORE = 85;
const CREDIT_VOIDING_CODES = new Set([
    'BIPD_INSURANCE_CANCELLED',
    OOS_ORDER_CODE,
    'OPERATING_AUTHORITY_INACTIVE',
    'OPERATING_AUTHORITY_PENDING',
]);

export function isPoBox(street) {
    return PO_BOX_RE.test(street.slice(0, 200).split(/\s+/).join(' '));
}

export function scoreToLevel(score) {
    if (score >= 70) return 'CRITICAL';
    if (score >= 45) return 'HIGH';
    if (score >= 25) return 'MODERATE';
    return 'LOW';
}

const upper = (raw) => cleanStr(raw)?.toUpperCase() ?? '';
const iso = (date) => date.toISOString().slice(0, 10);

/**
 * census.carship lists what the entity registered as, joined by ';': C carrier, B broker, F freight forwarder,
 * S shipper, I intermodal equipment provider, T cargo tank facility. Only a carrier needs trucks.
 */
const NON_CARRIER_ENTITY_CODES = new Set(['B', 'F', 'S', 'I', 'T']);

/**
 * T-057 broker exemption, shared with CarrierShield (T-055). ZERO_POWER_UNITS applies only to motor carriers.
 * An entity is NOT a motor carrier when both hold:
 *  1. census `carship` is filled and every code in it is one of B, F, S, I, T (so no 'C', no unknown code);
 *  2. the authority file (inys-ebih) does not show an ACTIVE motor carrier authority.
 * A blank carship keeps the carrier treatment; an unavailable authority file leaves rule 1 to decide alone.
 */
export function isMotorCarrier(record, authority) {
    if (authority?.status === 'ok' && authority.carrierAuthority === 'ACTIVE') return true;
    const codes = upper(record.carship).split(';').map((c) => c.trim()).filter(Boolean);
    return !codes.length || codes.some((c) => !NON_CARRIER_ENTITY_CODES.has(c));
}

const MONTH_NAMES = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
    'October', 'November', 'December'];
const monthEnd = (year, month) => new Date(Date.UTC(year, month, 0));
const dayStart = (date) => Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());

/**
 * The 49 CFR 390.19(b) biennial MCS-150 update schedule of a USDOT number (shared with CarrierShield, T-067).
 * Due by the last day of a month set by the last digit (1 = January ... 9 = September, 0 = October), in
 * odd-numbered years when the next-to-last digit is odd, even-numbered years when it is even (a one-digit USDOT
 * number counts as even). Any filing after the previous due date satisfies a due date. Dates are UTC days.
 * @returns {{ filingMonth: number, monthName: string, oddYears: boolean, lastDeadline: Date, nextDeadline: Date,
 *   cycleStart: Date } | null} null without a USDOT number.
 */
export function mcs150Schedule(dotNumber, asOf) {
    const digits = String(dotNumber ?? '').replace(/[^0-9]/g, '').replace(/^0+/, '');
    if (!digits) return null;
    const last = Number(digits.at(-1));
    const month = last === 0 ? 10 : last;
    const oddYears = digits.length >= 2 && Number(digits.at(-2)) % 2 === 1;
    const today = dayStart(asOf);
    let year = (asOf.getUTCFullYear() % 2 === 1) === oddYears ? asOf.getUTCFullYear() : asOf.getUTCFullYear() - 1;
    let lastDeadline;
    let nextDeadline;
    const due = monthEnd(year, month);
    if (due.getTime() >= today) {
        // Still inside (or before) this cycle's due month: not due yet.
        nextDeadline = due;
        year -= 2;
        lastDeadline = monthEnd(year, month);
    } else {
        lastDeadline = due;
        nextDeadline = monthEnd(year + 2, month);
    }
    const cycleStart = new Date(monthEnd(year - 2, month).getTime() + 86_400_000);
    return { filingMonth: month, monthName: MONTH_NAMES[month], oddYears, lastDeadline, nextDeadline, cycleStart };
}

/**
 * The schedule when the latest passed due date went without a filing, else null. Conservative: an unknown USDOT
 * number or filing date, a filing dated after asOf, or a registration added after that due date is never overdue.
 */
export function mcs150Overdue(dotNumber, lastFiling, asOf, { added = null } = {}) {
    const schedule = mcs150Schedule(dotNumber, asOf);
    if (!schedule || !lastFiling || lastFiling.getTime() > dayStart(asOf)) return null;
    if (added && added.getTime() > schedule.lastDeadline.getTime()) return null;
    return lastFiling.getTime() < schedule.cycleStart.getTime() ? schedule : null;
}

const NEW_AUTHORITY_DAYS = 90;
const YOUNG_AUTHORITY_DAYS = 180;

/**
 * T-057 new-authority rule, shared with CarrierShield (T-055). Two dates count: the USDOT registration
 * (census add_date) and the most recent first-time authority grant (normalizeAuthorityHistory). The younger one
 * decides, once: <= 90 days NEW, < 180 days YOUNG. A new or young grant also withholds the tenure credit.
 * Without a grant date (no row on file, or history unavailable) the USDOT registration decides alone.
 */
function authorityAgeRules(record, authorityHistory, { asOf, creditEligible }, add) {
    const dated = (date) => (date ? { date, age: Math.max(0, daysBetween(date, asOf)) } : null);
    const usdot = dated(parseFmcsaDate(record.add_date));
    const latestGrant = authorityHistory?.status === 'ok' ? authorityHistory.latestGrant : null;
    const grant = dated(parseFmcsaDate(latestGrant?.date));
    const youngest = Math.min(usdot?.age ?? Infinity, grant?.age ?? Infinity);

    const describe = (isRecent) => {
        const recentGrant = Boolean(grant && isRecent(grant.age));
        const recentUsdot = Boolean(usdot && isRecent(usdot.age));
        let trigger = 'the USDOT registration date';
        if (recentGrant) trigger = recentUsdot ? 'both the authority grant and the USDOT registration date' : 'the authority grant date';
        const parts = [`Triggered by ${trigger}.`];
        if (grant) {
            const docket = latestGrant.docketNumber ? `, ${latestGrant.docketNumber}` : '';
            parts.push(`Operating authority (${latestGrant.authorityType}${docket}) granted on ${iso(grant.date)} (${grant.age} days ago).`);
            if (recentGrant && authorityHistory.heldSince < latestGrant.date) {
                parts.push(`Other operating authority on file since ${authorityHistory.heldSince}.`);
            }
        }
        if (usdot) parts.push(`USDOT registration added on ${iso(usdot.date)} (${usdot.age} days ago).`);
        return parts.join(' ');
    };

    if (youngest <= NEW_AUTHORITY_DAYS) {
        add('NEW_AUTHORITY_90D', 'high', 25, 'New Authority or USDOT Registration (90 Days or Less)',
            describe((age) => age <= NEW_AUTHORITY_DAYS));
    } else if (youngest < YOUNG_AUTHORITY_DAYS) {
        add('YOUNG_AUTHORITY_180D', 'moderate', 12, 'Young Authority or USDOT Registration (< 180 Days)',
            describe((age) => age < YOUNG_AUTHORITY_DAYS));
    } else if (usdot && usdot.age > 1095 && creditEligible) {
        add('ESTABLISHED_AUTHORITY', 'positive', -8, 'Established Operating History (> 3 Years)',
            `Active registration since ${iso(usdot.date)}.`);
    }
}

function censusRules(record, { authority, authorityHistory }, asOf, add) {
    const statusCode = upper(record.status_code);
    const isActive = statusCode === 'A';
    const isUnsatisfactory = upper(record.safety_rating) === 'U';
    // Stability credits must never offset an inactive or Unsatisfactory-rated registration, nor apply to an SMS
    // census fallback row (T-067), which has no safety rating to rule that out.
    const creditEligible = isActive && !isUnsatisfactory && !isFallbackRow(record);

    if (!isActive) {
        const desc = {
            I: 'Inactive (I)', O: 'Out of Service (O)', P: 'Pending (P)', '': 'Missing / Unverified',
        }[statusCode] ?? `Non-Active (${statusCode})`;
        add('INACTIVE_STATUS', 'critical', 45, 'Inactive FMCSA Operating Status',
            `FMCSA status code is '${desc}' instead of Active ('A').`);
    }

    if (isUnsatisfactory) {
        add('UNSATISFACTORY_SAFETY_RATING', 'critical', 45, 'Unsatisfactory FMCSA Safety Rating',
            "FMCSA lists an 'Unsatisfactory' safety rating (see 49 CFR 385.13).");
    }

    authorityAgeRules(record, authorityHistory, { asOf, creditEligible }, add);

    const powerUnits = cleanInt(record.power_units) ?? 0;
    const drivers = cleanInt(record.total_drivers) ?? 0;
    if (powerUnits === 0 && isActive && isMotorCarrier(record, authority)) {
        add('ZERO_POWER_UNITS', 'high', 25, 'Zero Power Units on Active Carrier',
            'FMCSA census lists 0 power units on an active registration, a common re-brokering red flag.');
    } else if (powerUnits > 0 && drivers > powerUnits * 4) {
        add('DRIVER_UNIT_ANOMALY', 'high', 15, 'Abnormal Driver-to-Truck Ratio',
            `${drivers} drivers for ${powerUnits} power units (above the 4.0x threshold).`);
    } else if (powerUnits >= 10 && creditEligible) {
        add('LARGE_STABLE_FLEET', 'positive', -6, 'Substantial Active Fleet (10+ Power Units)',
            `${powerUnits} power units and ${drivers} drivers on file.`);
    }

    const mcs150 = parseFmcsaDate(record.mcs150_date);
    if (!mcs150) {
        add('MISSING_MCS150', 'moderate', 12, 'Missing MCS-150 Biennial Filing Date',
            'No MCS-150 update date is recorded in FMCSA census data.');
    } else {
        const overdue = mcs150Overdue(record.dot_number, mcs150, asOf, { added: parseFmcsaDate(record.add_date) });
        if (overdue) {
            add('OVERDUE_MCS150', 'high', 18, 'Overdue MCS-150 Biennial Update',
                `Last MCS-150 update was ${iso(mcs150)}. Under 49 CFR 390.19(b) this USDOT number updates by the end of `
                + `${overdue.monthName} in ${overdue.oddYears ? 'odd' : 'even'}-numbered years; no update is on record `
                + `for the ${iso(overdue.lastDeadline)} due date.`);
        }
    }

    const email = cleanStr(record.email_address)?.toLowerCase() ?? '';
    const domain = email.includes('@') ? email.slice(email.lastIndexOf('@') + 1).trim() : '';
    if (FREE_WEBMAIL_DOMAINS.has(domain)) {
        add('FREE_WEBMAIL_DOMAIN', 'moderate', 8, 'Free Personal Webmail Domain',
            `Registered contact uses '@${domain}' rather than a company domain.`);
    }

    const street = cleanStr(record.phy_street);
    const issues = [];
    if (!street || !cleanStr(record.phy_city) || !cleanStr(record.phy_state)) {
        issues.push('incomplete physical business address');
    } else if (isPoBox(street)) {
        issues.push('PO Box / mail-drop street address');
    }
    if (['U', 'Y', 'YES', 'TRUE', '1'].includes(upper(record.undeliv_phy))) {
        issues.push('FMCSA-flagged undeliverable physical address');
    }
    if (!cleanStr(record.phone) && !cleanStr(record.cell_phone)) issues.push('no registered telephone number');
    if (issues.length) {
        add('ADDRESS_OR_PHONE_GAP', 'moderate', 10, 'Physical Address or Contact Phone Anomaly',
            `Detected ${issues.join('; ')}.`);
    }

    if (upper(record.prior_revoke_flag) === 'Y') {
        add('PRIOR_REVOCATION_HISTORY', 'info', 0, 'Prior Revocation Flag on File',
            'FMCSA indicates a prior revocation flag associated with this carrier record.');
    }

    const docketStatuses = [1, 2, 3].map((n) => upper(record[`docket${n}_status_code`])).filter(Boolean);
    if (isActive && docketStatuses.length && docketStatuses.every((s) => s === 'I')) {
        add('DOCKET_AUTHORITY_INACTIVE', 'info', 0, 'No Active MC / MX / FF Docket',
            'The USDOT registration is active, but every docket number on file is marked Inactive.');
    }

    return { isActive, powerUnits, hasActiveDocket: docketStatuses.includes('A') };
}

function revocationRules(revocations, asOf, add) {
    if (revocations?.status !== 'ok') return;
    const recent = revocations.orders.filter((order) => {
        const served = parseFmcsaDate(order.serveDate);
        return served && daysBetween(served, asOf) <= 365;
    });
    const isVoluntary = (o) => /(?<!in)voluntary/i.test(o.description ?? '');
    const involuntary = recent.filter((o) => /involuntary|revocation/i.test(o.description ?? '') && !isVoluntary(o));
    const voluntary = recent.filter(isVoluntary);

    if (involuntary.length) {
        const latest = involuntary[0];
        add('INVOLUNTARY_SUSPENSION_RECENT', 'high', 20, 'Involuntary Suspension Notice (12 Months)',
            `Notice served ${latest.serveDate}${latest.effectiveDate ? `, effective ${latest.effectiveDate}` : ''}. `
            + 'It may since have been resolved; confirm current authority status.');
        const dates = new Set(involuntary.map((o) => o.serveDate));
        if (dates.size >= 3) {
            add('REPEATED_SUSPENSION_NOTICES', 'high', 10, 'Repeated Involuntary Suspension Notices',
                `Involuntary notices served on ${dates.size} separate dates in the last 12 months.`);
        }
    }
    if (voluntary.length) {
        add('VOLUNTARY_SUSPENSION_RECENT', 'moderate', 5, 'Voluntary Authority Suspension (12 Months)',
            `Voluntary suspension notice served ${voluntary[0].serveDate}.`);
    }
}

function insuranceRules(insurance, census, add) {
    if (insurance?.status !== 'ok') return;
    const { bipdStatus, bipdCancellationDate: date } = insurance;
    if (bipdStatus === 'cancelled') {
        // CarrierShield's BIPD_INSURANCE_CANCELLED rule: +25, and it voids the stability credits (see evaluateRisk).
        add('BIPD_INSURANCE_CANCELLED', 'high', 25, 'BIPD Liability Insurance Cancelled',
            `A BMC-35 cancellation notice${date ? ` took effect ${date} and` : ''} left no BIPD filing in force in `
            + 'the public insurance file. Confirm a current certificate of insurance before tendering.');
    } else if (bipdStatus === 'cancellation_pending') {
        add('BIPD_CANCELLATION_PENDING', 'moderate', 10, 'BIPD Insurance Cancellation Pending',
            `The insurer filed a BMC-35 cancellation notice effective ${date}, and no BIPD filing without a `
            + 'cancellation date is on record.');
    }

    if (insurance.activeBipd) {
        const max = insurance.maxCoverageUsd;
        // $300k is the lowest federal BIPD minimum for any for-hire property carrier.
        if (max !== null && max < 300_000) {
            add('BIPD_BELOW_FEDERAL_MINIMUM', 'high', 10, 'BIPD Coverage Below $300,000',
                `Highest active BIPD filing on record is $${max}.`);
        }
    } else if (bipdStatus === 'not_yet_effective') {
        add('BIPD_FILING_NOT_YET_EFFECTIVE', 'info', 0, 'BIPD Filing Not Yet Effective',
            'The only BIPD filings on record start in the future. No points are assigned.');
    } else if (insurance.activeBipd === null && census.isActive && census.hasActiveDocket) {
        // Zero points on purpose: the public file covers only part of the carriers that must file.
        add('NO_BIPD_FILING_IN_PUBLIC_DATA', 'info', 0, 'No BIPD Filing in Public Dataset',
            'This public file is incomplete, so verify insurance directly. No points are assigned.');
    }
}

function outOfServiceRules(outOfService, add) {
    if (outOfService?.status !== 'ok') return;
    const active = outOfService.orders.filter((o) => o.inEffect);
    if (outOfService.inEffect || active.length) {
        const latest = active[0];
        const count = Math.max(active.length, outOfService.activeOrderCount ?? 0, 1);
        const date = latest?.oosDate ?? outOfService.latestOrderDate ?? 'an unlisted date';
        const reason = latest?.reason ?? outOfService.latestOrderReason ?? 'reason not listed';
        add(OOS_ORDER_CODE, 'critical', OOS_MIN_SCORE, 'Federal Out-of-Service Order in Effect',
            `FMCSA out-of-service order issued ${date} for '${reason}'`
            + `${count > 1 ? ` (${count} unrescinded orders on file)` : ''} has no rescind date in dataset p2mt-9ige. `
            + 'The carrier may not operate until FMCSA rescinds it, whatever its USDOT status shows. Do not tender freight.');
        return;
    }
    const rescinded = outOfService.orders.filter((o) => !o.inEffect);
    if (rescinded.length) {
        const last = [...rescinded].sort((a, b) => (b.rescindDate ?? '').localeCompare(a.rescindDate ?? ''))[0];
        const total = Math.max(rescinded.length, outOfService.rescindedOrderCount ?? 0);
        add('OOS_ORDER_RESCINDED', 'info', 0, 'Past Out-of-Service Order (Rescinded)',
            `${total} historical FMCSA out-of-service order${total === 1 ? '' : 's'} on file, all rescinded. Latest: `
            + `issued ${last.oosDate ?? 'unlisted date'} for '${last.reason}', rescinded ${last.rescindDate ?? 'on an unlisted date'}. `
            + 'Shown as history, not scored.');
    }
}

function needsOperatingAuthority(record) {
    const classdef = upper(record.classdef);
    return classdef.includes('AUTHORIZED FOR HIRE') || classdef.includes('BROKER');
}

function authorityRules(authority, record, add) {
    // No row is not proof of anything: the authority file covers only part of carriers.
    if (authority?.status !== 'ok' || !authority.authorities.length || !needsOperatingAuthority(record)) return;
    const listed = authority.authorities.slice(0, 4)
        .map((a) => `${a.docketNumber ?? 'no docket'} ${a.authorityType}: ${a.status}`).join('; ');
    if (authority.overall === 'INACTIVE') {
        add('OPERATING_AUTHORITY_INACTIVE', 'critical', 45, 'No Active Operating Authority',
            `Every operating authority on file in FMCSA dataset inys-ebih is inactive or withdrawn (${listed}). `
            + 'A for-hire carrier or broker without active authority may not arrange or haul interstate for-hire freight.');
    } else if (authority.overall === 'PENDING') {
        add('OPERATING_AUTHORITY_PENDING', 'high', 45, 'Operating Authority Pending, Not Granted',
            `FMCSA dataset inys-ebih lists only pending authority (${listed}). `
            + 'Interstate for-hire operation starts only once authority is granted.');
    }
}

function crashRules(crashes, census, add) {
    if (crashes?.status !== 'ok' || !crashes.count) return;
    const { powerUnits } = census;
    if (crashes.count >= 3 && powerUnits > 0 && crashes.count / powerUnits > 0.5) {
        add('HIGH_CRASH_RATE', 'high', 10, 'High Crash Rate for Fleet Size',
            `${crashes.count} crash records in 24 months for ${powerUnits} power units.`);
    }
    if (crashes.fatalities > 0) {
        const smallFleet = powerUnits < 100;
        add('FATAL_CRASH_24M', smallFleet ? 'moderate' : 'info', smallFleet ? 5 : 0, 'Fatal Crash in Last 24 Months',
            `${crashes.fatalities} fatalities recorded. Crash records do not assign fault.`);
    }
}

export function evaluateRisk(
    { record, insurance, revocations, crashes, outOfService, authority, authorityHistory },
    { asOf = new Date() } = {},
) {
    const riskFlags = [];
    const add = (flagCode, severity, points, label, detail) => {
        riskFlags.push({ code: flagCode, severity, points, label, detail });
    };

    const census = censusRules(record, { authority, authorityHistory }, asOf, add);
    outOfServiceRules(outOfService, add);
    authorityRules(authority, record, add);
    revocationRules(revocations, asOf, add);
    insuranceRules(insurance, census, add);
    crashRules(crashes, census, add);

    // Like an inactive status, cancelled insurance means the carrier is not cleared to haul for hire right now,
    // so tenure and fleet credits must not pull the score back down (CarrierShield does the same).
    const flags = riskFlags.some((f) => CREDIT_VOIDING_CODES.has(f.code))
        ? riskFlags.filter((f) => f.points >= 0)
        : riskFlags;
    const total = flags.reduce((sum, flag) => sum + flag.points, 0);
    let riskScore = Math.max(0, Math.min(100, total));
    // Defensive floor: nothing may pull an active out-of-service order below CRITICAL.
    if (flags.some((f) => f.code === OOS_ORDER_CODE)) riskScore = Math.max(riskScore, OOS_MIN_SCORE);
    return { riskScore, riskLevel: scoreToLevel(riskScore), riskFlags: flags };
}
