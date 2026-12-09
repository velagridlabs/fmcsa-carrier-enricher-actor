/**
 * Strict input validation. Everything that ever reaches a SoQL clause passes through here.
 * All regexes are anchored or linear (no nested quantifiers) and length-capped before use.
 */

export const MAX_LIST_ENTRIES = 10_000;

const DOT_RE = /^[0-9]{1,9}$/;
const DOCKET_RE = /^(?:(MC|MX|FF)[ -]?)?([0-9]{1,8})$/;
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

/** @returns {string | null} canonical (unpadded) USDOT number */
export function validateDot(raw) {
    const text = asText(raw);
    if (text === null || text.length > 32) return null;
    const cleaned = text.trim();
    if (!DOT_RE.test(cleaned)) return null;
    return stripLeadingZeros(cleaned) || null;
}

/**
 * Accepts "MC-123456", "MC 123456", "MC123456", "MX-1", "FF123" or bare digits (treated as MC).
 * @returns {{ prefix: 'MC'|'MX'|'FF', number: string, label: string } | null}
 */
export function parseDocket(raw) {
    const text = asText(raw);
    if (text === null || text.length > 32) return null;
    const match = DOCKET_RE.exec(text.trim().toUpperCase());
    if (!match) return null;
    const prefix = match[1] ?? 'MC';
    const number = stripLeadingZeros(match[2]);
    if (!number) return null;
    return { prefix, number, label: `${prefix}-${number}` };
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

export function clampInt(value, min, max, fallback) {
    if (value === null || value === undefined || value === '') return fallback;
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(num)));
}

/** Echo of a user value that is safe to store and log. */
function displayValue(raw) {
    const text = typeof raw === 'string' ? raw : (JSON.stringify(raw) ?? String(raw));
    // eslint-disable-next-line no-control-regex
    return text.slice(0, 100).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
}

/**
 * Identity of one input entry. Used for deduplication, and to rebuild progress from dataset rows
 * after a restart, so it must give the same key for the raw input and for the stored `inputValue`.
 */
export function inputKey(type, value, stateFilter = null) {
    if (type === 'dot') {
        const dot = validateDot(value);
        if (dot) return `dot:${dot}`;
    } else if (type === 'mc') {
        const docket = parseDocket(value);
        if (docket) return `mc:${docket.label}`;
    } else {
        const query = sanitizeSearchQuery(value);
        if (query) return `search:${query.toUpperCase()}|${stateFilter ?? ''}`;
    }
    return `invalid:${type}:${displayValue(value)}`;
}

const LIST_FIELDS = [
    {
        field: 'dotNumbers',
        type: 'dot',
        parse: validateDot,
        error: 'Invalid USDOT number: expected 1 to 9 digits greater than zero.',
    },
    {
        field: 'mcNumbers',
        type: 'mc',
        parse: parseDocket,
        error: 'Invalid docket number: expected MC, MX or FF followed by up to 8 digits.',
    },
    {
        field: 'searchQueries',
        type: 'search',
        parse: sanitizeSearchQuery,
        error: 'Invalid search query: use 2 to 80 letters, digits, spaces or & . , - / (apostrophes only inside words).',
    },
];

/** Turn raw Actor input into validated work items and options. Throws InputError. */
export function parseInput(rawInput) {
    const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
    const stateFilter = validateStateFilter(input.stateFilter);

    const items = [];
    const seen = new Set();
    let duplicates = 0;

    for (const { field, type, parse, error } of LIST_FIELDS) {
        const list = input[field];
        if (list === undefined || list === null) continue;
        if (!Array.isArray(list)) throw new InputError(`"${field}" must be an array.`);
        if (list.length > MAX_LIST_ENTRIES) {
            throw new InputError(`"${field}" accepts at most ${MAX_LIST_ENTRIES} entries per run.`);
        }
        for (const raw of list) {
            if (raw === null || raw === undefined || (typeof raw === 'string' && !raw.trim())) continue;
            const key = inputKey(type, raw, stateFilter);
            if (seen.has(key)) {
                duplicates += 1;
                continue;
            }
            seen.add(key);
            const value = parse(raw);
            items.push({ type, key, inputValue: displayValue(raw), value, error: value === null ? error : null });
        }
    }

    if (items.length === 0) {
        throw new InputError('Provide at least one value in "dotNumbers", "mcNumbers" or "searchQueries".');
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
        },
    };
}
