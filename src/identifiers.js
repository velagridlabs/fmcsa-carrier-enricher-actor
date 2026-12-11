/**
 * Messy carrier identifiers: USDOT and MC/MX/FF docket numbers in the forms people paste.
 * Same grammar as CarrierShield's app/identifiers.py, so both products read
 * "USDOT#264184", "DOT 264184", "000264184", "264184.0", "1,451,130", "MC-133655", "MC# 133655",
 * "mc - 133655" and pasted CSV rows the same way.
 *
 * Every number returned is ASCII digits only (1-9 for USDOT, 1-8 for a docket), without leading
 * zeros. All regexes are anchored and run only on length-capped text.
 */

export const MAX_CELL_CHARS = 64;
export const MAX_LINE_CHARS = 1000;
export const MAX_DOT_DIGITS = 9;
export const MAX_DOCKET_DIGITS = 8;
export const DOCKET_PREFIXES = ['MC', 'MX', 'FF'];

// [0-9], never \d: \d also matches Unicode digits that Socrata rejects.
const NUM = '([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\\.0*)?';
const WORD = '(?:\\s*(?:NUMBER|NUM|NO)(?![A-Z])\\.?)?';
const DOT_LABEL = '(?:U\\.?\\s?S\\.?[\\s\\-]?)?D\\.?O\\.?T(?![A-Z])\\.?';
const LABELLED_RE = new RegExp(`^(?:(${DOT_LABEL})|(MC|MX|FF)(?![A-Z]))${WORD}[\\s#:.\\-]*${NUM}$`, 'i');
const BARE_RE = new RegExp(`^#?\\s*${NUM}$`);
const LABEL_JOIN_RE = new RegExp(`\\b(${DOT_LABEL}|MC|MX|FF)${WORD}[\\s#:.\\-]*(?=[0-9])`, 'gi');
const ATTEMPT_RE = new RegExp(`^(?:${DOT_LABEL}|MC|MX|FF)?[\\s#:.\\-+]*[0-9][0-9\\s#:.,\\-+/]*$`, 'i');
const WRAP_CHARS = new Set([' ', '\t', '\r', '\n', '"', "'", '`', '(', ')', '[', ']', '{', '}', '<', '>', ' ', '﻿', '​']);
const TRAIL_CHARS = new Set([',', ';', ':']);
const DELIMS = ['\t', ';', '|', ','];
const NULL_MARKERS = new Set(['', 'n/a', 'na', 'none', 'null', 'nil', '-', '--', 'tbd', 'unknown', '?', '0']);
const DOT_HEADER_RE = /^(?:us)?dot(?:number|num|no|id)?$|^carrierdot$/;
const DOCKET_HEADER_RE = /^(?:mc|mx|ff|mcmx|mcmxff|mcff|docket|mcdocket|docketmc)(?:number|num|no|id)?$/;

function stripWrap(text) {
    let start = 0;
    let end = text.length;
    while (start < end && WRAP_CHARS.has(text[start])) start += 1;
    while (end > start && WRAP_CHARS.has(text[end - 1])) end -= 1;
    return text.slice(start, end);
}

export function cleanCell(raw) {
    let text = stripWrap(raw);
    while (text && TRAIL_CHARS.has(text[text.length - 1])) text = stripWrap(text.slice(0, -1));
    return text;
}

function collapse(text) {
    return text.split(/\s+/).filter(Boolean).join(' ');
}

function digitsOf(num, max) {
    const digits = num.replaceAll(',', '').replace(/^0+/, '');
    return digits && digits.length <= max ? digits : null;
}

/**
 * One cell -> { kind: 'dot'|'docket', number, prefix, explicit } or null.
 * `bare` says what unlabelled digits mean: 'dot' (USDOT lists) or 'docket' (MC lists, as MC).
 */
export function parseIdentifier(raw, { bare = 'dot' } = {}) {
    let text = raw;
    if (typeof text === 'number') {
        if (!Number.isSafeInteger(text) || text <= 0) return null;
        text = String(text);
    }
    if (typeof text !== 'string' || text.length > MAX_CELL_CHARS * 2) return null;
    text = collapse(cleanCell(text));
    if (!text || text.length > MAX_CELL_CHARS) return null;
    let match = BARE_RE.exec(text);
    if (match) {
        if (bare === 'docket') {
            const number = digitsOf(match[1], MAX_DOCKET_DIGITS);
            return number ? { kind: 'docket', prefix: 'MC', number, explicit: false } : null;
        }
        const number = digitsOf(match[1], MAX_DOT_DIGITS);
        return number ? { kind: 'dot', prefix: null, number, explicit: false } : null;
    }
    match = LABELLED_RE.exec(text);
    if (!match) return null;
    if (match[2]) {
        const number = digitsOf(match[3], MAX_DOCKET_DIGITS);
        return number ? { kind: 'docket', prefix: match[2].toUpperCase(), number, explicit: true } : null;
    }
    const number = digitsOf(match[3], MAX_DOT_DIGITS);
    return number ? { kind: 'dot', prefix: null, number, explicit: true } : null;
}

export function identifierLabel(ident) {
    return ident.kind === 'docket' ? `${ident.prefix}-${ident.number}` : ident.number;
}

/** A cell meant as an identifier (digits, maybe labelled) that is not a valid one. */
export function looksLikeIdentifier(raw) {
    const text = collapse(cleanCell(raw));
    return Boolean(text) && text.length <= MAX_CELL_CHARS && ATTEMPT_RE.test(text);
}

function splitCellTokens(cell, bare) {
    const joined = cell.replace(LABEL_JOIN_RE, (_m, label) => `${label.replace(/[\s.-]/g, '')}#`);
    const tokens = joined.split(/[\s,;]+/).filter((t) => stripWrap(t));
    if (tokens.length < 2) return null;
    const parsed = tokens.map((t) => parseIdentifier(t, { bare }));
    return parsed.every(Boolean) ? parsed : null;
}

/** Split one line into cells on tab, then ; then | then , (double quotes respected). */
export function splitRow(line) {
    const delimiter = DELIMS.find((d) => line.includes(d));
    if (!delimiter) return [line];
    const cells = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (ch === '"') {
            if (quoted && line[i + 1] === '"') {
                cell += '"';
                i += 1;
            } else {
                quoted = !quoted;
            }
        } else if (ch === delimiter && !quoted) {
            cells.push(cell);
            cell = '';
        } else {
            cell += ch;
        }
    }
    cells.push(cell);
    return cells;
}

/** A row that describes one carrier: labelled USDOT, then labelled docket, then the first bare number. */
export function pickOne(ids) {
    return ids.find((i) => i.kind === 'dot' && i.explicit)
        ?? ids.find((i) => i.kind === 'docket' && i.explicit)
        ?? ids[0];
}

/**
 * Identifiers on one pasted line, plus the cells that look like broken identifiers.
 * - The whole line as one identifier first (covers "1,451,130" and "MC - 142310").
 * - A row with free text (a company name, a phone) is one carrier: one identifier.
 * - One USDOT plus one docket ("USDOT#123, MC-456") is one carrier too.
 * - A row of identifiers only ("264184, 239039") is a list: every identifier.
 * @returns {{ ids: object[], broken: string[], record: boolean }}
 */
export function parseRow(line, { bare = 'dot' } = {}) {
    if (typeof line !== 'string' || line.length > MAX_LINE_CHARS) return { ids: [], broken: [], record: false };
    const whole = parseIdentifier(line, { bare });
    if (whole) return { ids: [whole], broken: [], record: true };
    const ids = [];
    const broken = [];
    let hasText = false;
    for (const rawCell of splitRow(line)) {
        const cell = cleanCell(rawCell);
        if (!cell) continue;
        const ident = parseIdentifier(cell, { bare });
        if (ident) {
            ids.push(ident);
            continue;
        }
        const tokens = splitCellTokens(cell, bare);
        if (tokens) ids.push(...tokens);
        else if (looksLikeIdentifier(cell)) broken.push(cell);
        else hasText = true;
    }
    if (!ids.length) return { ids: [], broken, record: false };
    const dots = ids.filter((i) => i.kind === 'dot').length;
    const dockets = ids.length - dots;
    if (hasText || (dots === 1 && dockets === 1)) return { ids: [pickOne(ids)], broken: [], record: true };
    return { ids, broken, record: false };
}

function headerColumns(cells) {
    let dotCol = null;
    let docketCol = null;
    cells.forEach((cell, idx) => {
        const key = cell.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (dotCol === null && DOT_HEADER_RE.test(key)) dotCol = idx;
        else if (docketCol === null && DOCKET_HEADER_RE.test(key)) docketCol = idx;
    });
    return { dotCol, docketCol };
}

/**
 * Pasted text (lines, or a CSV/TSV table with an optional header naming a USDOT/DOT and/or MC
 * column) -> identifiers in order, plus the lines that held none.
 * @returns {{ entries: Array<{ ident: object|null, line: string }>, header: string[]|null }}
 */
export function parseBatchText(text, { maxLines = 10_000 } = {}) {
    const out = { entries: [], header: null };
    if (typeof text !== 'string') return out;
    let lines = text.replaceAll('﻿', '').split(/\r\n|\r|\n/).filter((l) => l.trim()).slice(0, maxLines + 1);
    let dotCol = null;
    let docketCol = null;
    if (lines.length) {
        const first = splitRow(lines[0].slice(0, MAX_LINE_CHARS)).map(cleanCell);
        ({ dotCol, docketCol } = headerColumns(first));
        if ((dotCol !== null || docketCol !== null) && !first.some((c) => parseIdentifier(c))) {
            out.header = first;
            lines = lines.slice(1);
        } else {
            dotCol = null;
            docketCol = null;
        }
    }
    for (const line of lines.slice(0, maxLines)) {
        if (line.length > MAX_LINE_CHARS) {
            out.entries.push({ ident: null, line });
            continue;
        }
        if (out.header) {
            const cells = splitRow(line);
            let picked = null;
            for (const [col, kind] of [[dotCol, 'dot'], [docketCol, 'docket']]) {
                if (col === null || col >= cells.length) continue;
                const ident = parseIdentifier(cells[col], { bare: kind });
                if (ident) {
                    picked = ident;
                    break;
                }
            }
            const idCells = [dotCol, docketCol]
                .filter((col) => col !== null && col < cells.length)
                .map((col) => cleanCell(cells[col]).toLowerCase());
            if (!picked && idCells.some((c) => !NULL_MARKERS.has(c))) {
                // Misaligned row ("ACME LLC,6962850" under "USDOT,Company"): read the whole row. An
                // empty or "n/a" ID cell means no ID: never take a phone number or fleet count instead.
                const { ids } = parseRow(line);
                picked = ids.length ? pickOne(ids) : null;
            }
            out.entries.push({ ident: picked, line });
            continue;
        }
        const { ids, broken } = parseRow(line);
        if (!ids.length) out.entries.push({ ident: null, line });
        for (const ident of ids) out.entries.push({ ident, line });
        for (const cell of broken) out.entries.push({ ident: null, line: cell });
    }
    return out;
}
