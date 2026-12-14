/**
 * Census fallback (T-067, same as CarrierShield). When the FMCSA census (az4n-8mr2) does not answer a USDOT
 * lookup, the carrier is read from FMCSA's SMS census (kjg3-diqy, "SMS Input - Motor Carrier Census
 * Information"): the registration data of every ACTIVE carrier from FMCSA's monthly CSA run, on the same portal.
 *
 * It has no USDOT status column (every row is active as of that run), no docket, safety rating, cargo, officers
 * or entity type. A record built from it is delivered as `error` (an upstream failure: never billed, never a delta,
 * never LOW) with a warning saying so.
 */
export const SMS_CENSUS_DATASET = 'kjg3-diqy';
export const FALLBACK_SOURCE_KEY = '_census_source';
export const FALLBACK_WARNING = 'The FMCSA census (az4n-8mr2) did not answer, so this record comes from FMCSA\'s monthly '
    + 'census of active carriers (kjg3-diqy): status "A" means listed there as active; docket, safety rating and '
    + 'cargo are not in it, and no stability credit or LOW verdict is given. Not billed; re-run for the full record.';

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const COPIED = ['dot_number', 'legal_name', 'dba_name', 'carrier_operation', 'phy_street', 'phy_city', 'phy_state',
    'phy_zip', 'phy_country', 'email_address', 'fax', 'mcs150_mileage', 'mcs150_mileage_year'];
const RENAMED = [['mailing_street', 'carrier_mailing_street'], ['mailing_city', 'carrier_mailing_city'],
    ['mailing_state', 'carrier_mailing_state'], ['mailing_zip', 'carrier_mailing_zip'],
    ['mailing_country', 'carrier_mailing_country'], ['telephone', 'phone'], ['nbr_power_unit', 'power_units'],
    ['driver_total', 'total_drivers']];
const CLASSDEF_FLAGS = [['authorized_for_hire', 'AUTHORIZED FOR HIRE'], ['exempt_for_hire', 'EXEMPT FOR HIRE'],
    ['private_property', 'PRIVATE PROPERTY'], ['private_passenger_business', 'PRIVATE PASSENGERS (BUSINESS)'],
    ['private_passenger_nonbusiness', 'PRIVATE PASSENGERS (NON-BUSINESS)'], ['migrant', 'MIGRANT'],
    ['us_mail', 'U.S. MAIL'], ['federal_government', 'FEDERAL GOVERNMENT'], ['state_government', 'STATE GOVERNMENT'],
    ['local_government', 'LOCAL GOVERNMENT'], ['indian_tribe', 'INDIAN TRIBE']];

const filled = (value) => value !== undefined && value !== null && value !== '';
const isTrue = (value) => ['true', 'y', 'yes', '1', 'x'].includes(String(value ?? '').trim().toLowerCase());

/** '30-APR-22' (kjg3-diqy) -> '20220430'; YYYYMMDD passes through; anything else -> null. */
export function dmyToYyyymmdd(raw, asOf = new Date()) {
    const text = String(raw ?? '').trim();
    if (/^[0-9]{8}$/.test(text)) return text;
    const match = /^([0-9]{1,2})-([A-Za-z]{3})-([0-9]{2}|[0-9]{4})$/.exec(text);
    if (!match) return null;
    const month = MONTHS.indexOf(match[2].toUpperCase()) + 1;
    if (!month) return null;
    let year = Number(match[3]);
    // Two-digit years: no FMCSA date is more than a year in the future.
    if (match[3].length === 2) year += year <= (asOf.getUTCFullYear() % 100) + 1 ? 2000 : 1900;
    const day = Number(match[1]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
    return date.toISOString().slice(0, 10).replaceAll('-', '');
}

/** One kjg3-diqy row in the az4n-8mr2 field names the rest of the Actor reads. */
export function smsRowToCensus(row, asOf = new Date()) {
    const out = {};
    for (const name of COPIED) if (filled(row[name])) out[name] = row[name];
    for (const [from, to] of RENAMED) if (filled(row[from])) out[to] = row[from];
    // The SMS census lists active carriers only (dataset description).
    out.status_code = 'A';
    for (const name of ['mcs150_date', 'add_date']) {
        const converted = dmyToYyyymmdd(row[name], asOf);
        if (converted) out[name] = converted;
    }
    out.hm_ind = isTrue(row.hm_flag) ? 'Y' : 'N';
    const classes = CLASSDEF_FLAGS.filter(([flag]) => isTrue(row[flag])).map(([, label]) => label);
    if (classes.length) out.classdef = classes.join(';');
    out[FALLBACK_SOURCE_KEY] = SMS_CENSUS_DATASET;
    return out;
}

export const isFallbackRow = (row) => row?.[FALLBACK_SOURCE_KEY] === SMS_CENSUS_DATASET;
