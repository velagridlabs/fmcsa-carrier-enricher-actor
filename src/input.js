/**
 * Strict input validation. Everything that ever reaches a SoQL clause passes through here.
 * All regexes are anchored or linear (no nested quantifiers) and length-capped before use.
 */

import { identifierLabel, parseBatchText, parseIdentifier, parseRow } from './identifiers.js';

export const MAX_LIST_ENTRIES = 10_000;
export const MAX_TEXT_CHARS = 1_000_000;

const DOT_RE = /^[0-9]{1,9}$/;
const DOCKET_DIGITS_RE = /^[0-9]{1,8}$/;
const SEARCH_WHITELIST_RE = /^[A-Za-z0-9 &.,\-/']+$/;
// Comment/statement tokens only. SQL keywords are allowed: real carriers are named "Union ..." /
// "Select ...", and the quoted, escaped literal already neutralizes them.
const FORBIDDEN_SOQL_RE = /--|\/\*|\*\/|;/;
const LETTER_RE = /^[A-Za-z]$/;

export const VALID_STATE_CODES = new Set((
    // US states, DC, territories
    'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND '
    + 'OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR VI GU AS MP '
    // Canada
    + 'AB BC MB NB NL NS NT NU ON PE QC SK YT '
    // Mexico, as used in the FMCSA census
    + 'AG BN BS CH CI CL CP CS DF DG EM GJ GR HG JA MX NA OA PU QE QI SI SL SO TA TB TL VC YU ZA'
).split(' '));

export const DEFAULT_STATE_STORE_NAME = 'fmcsa-carrier-enricher-delta-state';
/** Apify storage names: 3 to 63 letters, digits and hyphens, starting and ending with a letter or digit. */
export const STATE_STORE_NAME_PATTERN = '^[a-zA-Z0-9][a-zA-Z0-9-]{1,61}[a-zA-Z0-9]$';
const STATE_STORE_NAME_RE = new RegExp(STATE_STORE_NAME_PATTERN);

export class InputError extends Error {
    constructor(message) {
        super(message);
        this.name = 'InputError';
    }
}

function asText(raw) {
    if (typeof raw === 'string') return raw;
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return String(raw);
    return null;
}

/** Strip leading zeros; returns '' for an all-zero string. */
export function stripLeadingZeros(digits) {
    let i = 0;
    while (i < digits.length && digits[i] === '0') i += 1;
    return digits.slice(i);
}

/**
 * One USDOT number in any pasted form ("264184", "USDOT#264184", "DOT 264184", "000264184",
 * "264184.0", "1,451,130") -> canonical unpadded digits, re-checked against DOT_RE.
 * @returns {string | null}
 */
export function validateDot(raw) {
    const text = asText(raw);
    if (text === null || text.length > 128) return null;
    const ident = parseIdentifier(text, { bare: 'dot' });
    if (!ident || ident.kind !== 'dot' || !DOT_RE.test(ident.number)) return null;
    return ident.number;
}

function docketValue(ident) {
    if (!ident || ident.kind !== 'docket' || !DOCKET_DIGITS_RE.test(ident.number)) return null;
    return { prefix: ident.prefix, number: ident.number, label: identifierLabel(ident) };
}

/**
 * Accepts "MC-123456", "MC 123456", "MC123456", "MC#123456", "MC - 123456", "MX-1", "FF123" or bare
 * digits (treated as MC).
 * @returns {{ prefix: 'MC'|'MX'|'FF', number: string, label: string } | null}
 */
export function parseDocket(raw) {
    const text = asText(raw);
    if (text === null || text.length > 128) return null;
    return docketValue(parseIdentifier(text, { bare: 'docket' }));
}

/** Lookup value for an identifier: a USDOT string or a docket object. */
function lookupOf(ident) {
    if (ident.kind === 'dot') return DOT_RE.test(ident.number) ? { lookup: 'dot', value: ident.number } : null;
    const value = docketValue(ident);
    return value ? { lookup: 'mc', value } : null;
}

/**
 * Identifiers in one dotNumbers / mcNumbers entry. The entry may be a single messy identifier or a
 * whole pasted CSV line. `bare` is what unlabelled digits mean in that list.
 * @returns {{ ids: object[], record: boolean }}
 */
export function entryIdentifiers(type, raw) {
    const text = asText(raw);
    if (text === null) return { ids: [], record: false };
    const { ids, record } = parseRow(text, { bare: type === 'mc' ? 'docket' : 'dot' });
    return { ids, record: record || ids.length === 1 };
}

/** @returns {string | null} normalized company-name query, or null when it is not safe to send */
export function sanitizeSearchQuery(raw) {
    if (typeof raw !== 'string' || raw.length > 200) return null;
    // Phone keyboards substitute typographic apostrophes.
    const cleaned = raw.replace(/[‘’]/g, "'").split(/\s+/).filter(Boolean).join(' ');
    if (cleaned.length < 2 || cleaned.length > 80) return null;
    if (!SEARCH_WHITELIST_RE.test(cleaned) || FORBIDDEN_SOQL_RE.test(cleaned)) return null;
    // Apostrophes only inside words (O'REILLY), which rejects quote-breaking attempts.
    for (let i = 0; i < cleaned.length; i += 1) {
        if (cleaned[i] !== "'") continue;
        if (!LETTER_RE.test(cleaned[i - 1] ?? '') || !LETTER_RE.test(cleaned[i + 1] ?? '')) return null;
    }
    return cleaned;
}

export function validateStateFilter(raw) {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'string') throw new InputError('"stateFilter" must be a 2-letter state code string.');
    const cleaned = raw.trim().toUpperCase();
    if (!cleaned) return null;
    if (!VALID_STATE_CODES.has(cleaned)) {
        throw new InputError('Invalid "stateFilter". Use a 2-letter US, Canadian or Mexican code such as TX, WI or ON.');
    }
    return cleaned;
}

/** Strict: a mistyped deltaMode must not quietly turn into a fully billed run. */
export function parseDeltaMode(raw) {
    if (raw === undefined || raw === null) return false;
    if (typeof raw !== 'boolean') throw new InputError('"deltaMode" must be true or false.');
    return raw;
}

/**
 * Name of the key-value store that keeps delta state between runs. It becomes a storage name on the platform, so
 * anything outside the closed alphabet is rejected rather than rewritten.
 */
export function parseStateStoreName(raw) {
    if (raw === undefined || raw === null || raw === '') return DEFAULT_STATE_STORE_NAME;
    if (typeof raw !== 'string') throw new InputError('"stateStoreName" must be a string.');
    const name = raw.trim();
    if (!STATE_STORE_NAME_RE.test(name)) {
        throw new InputError('"stateStoreName" must be 3-63 characters of letters, digits and hyphens, starting and ending '
            + 'with a letter or digit.');
    }
    if (name.toLowerCase() === 'default') {
        throw new InputError('"stateStoreName" must not be "default": the run\'s default store does not survive between runs.');
    }
    return name;
}

export function clampInt(value, min, max, fallback) {
    if (value === null || value === undefined || value === '') return fallback;
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(num)));
}

/** Echo of a user value that is safe to store and log. */
export function displayValue(raw) {
    const text = typeof raw === 'string' ? raw : (JSON.stringify(raw) ?? String(raw));
    // Tabs are kept: they separate the cells of a pasted spreadsheet row.
    // eslint-disable-next-line no-control-regex
    return text.slice(0, 100).replace(/[\u0000-\u0008\u000a-\u001f\u007f]/g, ' ').trim();
}

function identifierKey(ident) {
    return ident.kind === 'dot' ? `dot:${ident.number}` : `mc:${identifierLabel(ident)}`;
}

/**
 * Identity of one input entry. Used for deduplication, and to rebuild progress from dataset rows
 * after a restart, so it must give the same key for the raw input and for the stored `inputValue`.
 */
export function inputKey(type, value, stateFilter = null) {
    if (type === 'dot' || type === 'mc') {
        // Derived from the stored form, so the raw input and its inputValue always agree.
        const { ids, record } = entryIdentifiers(type, displayValue(value));
        if (record && ids.length === 1 && lookupOf(ids[0])) return identifierKey(ids[0]);
    } else {
        const query = sanitizeSearchQuery(value);
        if (query) return `search:${query.toUpperCase()}|${stateFilter ?? ''}`;
    }
    return `invalid:${type}:${displayValue(value)}`;
}

const DOT_ERROR = 'Invalid USDOT number: expected 1 to 9 digits greater than zero (USDOT#, DOT and MC- labels, '
    + 'leading zeros and pasted CSV rows are fine).';
const MC_ERROR = 'Invalid docket number: expected MC, MX or FF followed by up to 8 digits.';
const SEARCH_ERROR = 'Invalid search query: use 2 to 80 letters, digits, spaces or & . , - / (apostrophes only inside words).';

const LIST_FIELDS = [
    { field: 'dotNumbers', type: 'dot', error: DOT_ERROR },
    { field: 'mcNumbers', type: 'mc', error: MC_ERROR },
    { field: 'searchQueries', type: 'search', error: SEARCH_ERROR },
];

/** Canonical inputValue for one identifier of a multi-identifier entry (re-parses to the same key). */
function canonicalValue(type, ident) {
    if (ident.kind === 'docket') return identifierLabel(ident);
    return type === 'mc' ? `USDOT ${ident.number}` : ident.number;
}

/**
 * Work items for one dotNumbers / mcNumbers entry. A single identifier (or a CSV row describing
 * one carrier) keeps the raw text as inputValue; an entry listing several ("264184, MC-133655")
 * becomes one item per identifier with a canonical inputValue. `type` stays the input list, and
 * `lookup` says how to query: 'dot' (census by USDOT) or 'mc' (census by docket).
 */
function identifierItems(type, raw, error) {
    const { ids, record } = entryIdentifiers(type, raw);
    if (record && ids.length === 1) {
        const found = lookupOf(ids[0]);
        const key = inputKey(type, raw);
        if (found && !key.startsWith('invalid:')) {
            return [{ type, key, inputValue: displayValue(raw), lookup: found.lookup, value: found.value, error: null }];
        }
    }
    const items = ids.map((ident) => ({ ident, found: lookupOf(ident) })).filter((x) => x.found).map(({ ident, found }) => {
        const inputValue = canonicalValue(type, ident);
        return { type, key: inputKey(type, inputValue), inputValue, lookup: found.lookup, value: found.value, error: null };
    });
    if (items.length) return items;
    return [{ type, key: inputKey(type, raw), inputValue: displayValue(raw), lookup: type, value: null, error }];
}

/** Work items for the free-text paste field (lines or a CSV/TSV table, header optional). */
function textItems(text) {
    const parsed = parseBatchText(text, { maxLines: MAX_LIST_ENTRIES });
    return parsed.entries.map(({ ident, line }) => {
        const found = ident ? lookupOf(ident) : null;
        if (!found) {
            return { type: 'dot', key: inputKey('dot', line), inputValue: displayValue(line), lookup: 'dot', value: null, error: DOT_ERROR };
        }
        const inputValue = canonicalValue('dot', ident);
        return { type: 'dot', key: inputKey('dot', inputValue), inputValue, lookup: found.lookup, value: found.value, error: null };
    });
}

/** Turn raw Actor input into validated work items and options. Throws InputError. */
export function parseInput(rawInput) {
    const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
    const stateFilter = validateStateFilter(input.stateFilter);
    const deltaMode = parseDeltaMode(input.deltaMode);
    // Validated even when delta mode is off, so a typo is caught before the first delta run.
    const stateStoreName = parseStateStoreName(input.stateStoreName);

    const items = [];
    const seen = new Set();
    let duplicates = 0;

    const add = (item) => {
        if (seen.has(item.key)) {
            duplicates += 1;
            return;
        }
        seen.add(item.key);
        items.push(item);
    };

    for (const { field, type, error } of LIST_FIELDS) {
        const list = input[field];
        if (list === undefined || list === null) continue;
        if (!Array.isArray(list)) throw new InputError(`"${field}" must be an array.`);
        if (list.length > MAX_LIST_ENTRIES) {
            throw new InputError(`"${field}" accepts at most ${MAX_LIST_ENTRIES} entries per run.`);
        }
        for (const raw of list) {
            if (raw === null || raw === undefined || (typeof raw === 'string' && !raw.trim())) continue;
            if (type === 'search') {
                const value = sanitizeSearchQuery(raw);
                add({
                    type, key: inputKey(type, raw, stateFilter), inputValue: displayValue(raw), lookup: type, value,
                    error: value === null ? error : null,
                });
                continue;
            }
            for (const item of identifierItems(type, raw, error)) add(item);
        }
    }

    if (input.usdotsText !== undefined && input.usdotsText !== null) {
        if (typeof input.usdotsText !== 'string') throw new InputError('"usdotsText" must be a string.');
        if (input.usdotsText.length > MAX_TEXT_CHARS) {
            throw new InputError(`"usdotsText" accepts at most ${MAX_TEXT_CHARS} characters per run.`);
        }
        const pasted = textItems(input.usdotsText);
        if (pasted.length > MAX_LIST_ENTRIES) {
            throw new InputError(`"usdotsText" accepts at most ${MAX_LIST_ENTRIES} lines per run.`);
        }
        for (const item of pasted) add(item);
    }

    if (items.length === 0) {
        throw new InputError('Provide at least one value in "dotNumbers", "mcNumbers", "usdotsText" or "searchQueries".');
    }

    return {
        items,
        duplicates,
        options: {
            stateFilter,
            maxResultsPerQuery: clampInt(input.maxResultsPerQuery, 1, 50, 10),
            maxItems: clampInt(input.maxItems, 1, 5000, 200),
            includeInsurance: input.includeInsurance !== false,
            includeRevocations: input.includeRevocations !== false,
            includeCrashes: input.includeCrashes !== false,
            maxConcurrency: clampInt(input.maxConcurrency, 1, 10, 3),
            ...(deltaMode ? { deltaMode, stateStoreName } : {}),
        },
    };
}
