/**
 * Field benchmark 2026-12-09 messy-input set, replayed through the real input parser, the real
 * resolver (census by USDOT / by docket) and the pipeline, against a fake census that answers like
 * data.transportation.gov. Uses only long-standing exports so it can also score older builds.
 */
import { baseRecord, resolveInput } from '../src/enrich.js';
import { inputKey, parseInput } from '../src/input.js';
import { CHARGE_EVENT_NAME, runPipeline } from '../src/pipeline.js';
import { censusRow, fakeClient } from './helpers.js';

// [kind, input, expected USDOT, MC docket]: verbatim from fmcsa_messy_inputs.csv (67 inputs).
export const BENCHMARK_CASES = [
    ["mc", "MC-1319767", "3710978", "1319767"],
    ["mc", "MC1711156", "4369508", "1711156"],
    ["mc", "MC 192625", "296052", "192625"],
    ["mc", "mc-520229", "1355325", "520229"],
    ["mc", "738586", "2119082", "738586"],
    ["mc", "MC-0453646", "1098443", "453646"],
    ["mc", "MC#781041", "2286796", "781041"],
    ["mc", "MC# 690507", "1933922", "690507"],
    ["mc", "MC - 142310", "46811", "142310"],
    ["mc", " MC-1583431 ", "4133728", "1583431"],
    ["mc", "MC-451764", "2230370", "451764"],
    ["mc", "MC572732", "1540868", "572732"],
    ["mc", "MC 719926", "1873366", "719926"],
    ["mc", "mc-431090", "994808", "431090"],
    ["mc", "49179586", "7990979", "49179586"],
    ["mc", "MC-01062566", "3315255", "1062566"],
    ["mc", "MC#1246754", "357738", "1246754"],
    ["mc", "MC# 454902", "1133590", "454902"],
    ["mc", "MC - 71037753", "9047716", "71037753"],
    ["mc", " MC-849277 ", "1679374", "849277"],
    ["dot_format", "USDOT#2858856", "2858856", null],
    ["dot_format", "USDOT 11879", "11879", null],
    ["dot_format", "USDOT: 3910796", "3910796", null],
    ["dot_format", "DOT 1781573", "1781573", null],
    ["dot_format", "DOT#4236003", "4236003", null],
    ["dot_format", "US DOT 4577759", "4577759", null],
    ["dot_format", "USDOT5794761", "5794761", null],
    ["dot_format", " 2876960 ", "2876960", null],
    ["dot_format", "004466890", "4466890", null],
    ["dot_format", "00004300479", "4300479", null],
    ["dot_format", "1870909\t", "1870909", null],
    ["dot_format", "#4137326", "4137326", null],
    ["dot_format", "4398351.0", "4398351", null],
    ["dot_format", "1,451,130", "1451130", null],
    ["dot_format", "usdot # 2998624", "2998624", null],
    ["nonexistent", "3664758", null, null],
    ["nonexistent", "1347993", null, null],
    ["nonexistent", "1135124", null, null],
    ["nonexistent", "1642583", null, null],
    ["nonexistent", "679116", null, null],
    ["nonexistent", "293447", null, null],
    ["nonexistent", "99999999", null, null],
    ["nonexistent", "999999999", null, null],
    ["invalid", "0", null, null],
    ["invalid", "abc", null, null],
    ["invalid", "12345678901", null, null],
    ["invalid", "-5", null, null],
    ["invalid", "N/A", null, null],
    ["invalid", "TBD", null, null],
    ["invalid", "123-456", null, null],
    ["duplicate", "6617917", "6617917", null],
    ["duplicate", "06617917", "6617917", null],
    ["duplicate", " 6617917", "6617917", null],
    ["duplicate", "3874788", "3874788", null],
    ["duplicate", "03874788", "3874788", null],
    ["duplicate", " 3874788", "3874788", null],
    ["duplicate", "1100987", "1100987", null],
    ["duplicate", "01100987", "1100987", null],
    ["duplicate", " 1100987", "1100987", null],
    ["csv_line", "8383120,WESTNOVA FREIGHT LOGISTICS LLC", "8383120", null],
    ["csv_line", "4491898;EDY TRANS LLC", "4491898", null],
    ["csv_line", "6174183\tAS-SAKB LOGISTICS LLC", "6174183", null],
    ["csv_line", "USDOT 158348,CHIPMAN MOVING & STORAGE SPOKANE INC", "158348", null],
    ["csv_line", "\"4567698\",\"JTV ENTERPRISE LLC\"", "4567698", null],
    ["csv_line", "Q OVER XPRESS LLC,6962850", "6962850", null],
    ["csv_line", "4386640", "4386640", null],
    ["csv_line", "USDOT#3659243, MC-1264406", "3659243", null],
];

export const REAL = BENCHMARK_CASES.filter((c) => c[2] !== null);

/** Synthetic census: one row per expected carrier, with its MC docket when the case has one. */
export function benchmarkCensus() {
    const rows = new Map();
    for (const [kind, raw, dot, mc] of REAL) {
        let docket = mc;
        if (kind === 'csv_line' && raw.includes('MC-')) docket = raw.split('MC-').pop().trim();
        if (!rows.has(dot)) {
            rows.set(dot, censusRow({
                dot_number: dot,
                legal_name: `MESSY CARRIER ${dot} LLC`,
                docket1prefix: docket ? 'MC' : undefined,
                docket1: docket ?? undefined,
                docket1_status_code: docket ? 'A' : undefined,
            }));
        }
    }
    return [...rows.values()];
}

const DOCKET_CLAUSE_RE = /docket([123])prefix = '([A-Z]+)' AND docket\1 in \(([^)]*)\)/g;

/** Fake census handler: exact USDOT parameter, or docket1-3 IN-lists. Records every query. */
export function censusHandler(rows, queries = []) {
    return (params) => {
        queries.push(params);
        if (params.dot_number !== undefined) {
            return rows.filter((r) => r.dot_number === String(params.dot_number)).slice(0, 1);
        }
        const wanted = new Set();
        for (const [, slot, prefix, values] of String(params.$where ?? '').matchAll(DOCKET_CLAUSE_RE)) {
            for (const v of values.split(',')) wanted.add(`${slot}|${prefix}|${v.trim().replace(/^'|'$/g, '')}`);
        }
        return rows.filter((r) => [1, 2, 3].some((n) => wanted.has(`${n}|${r[`docket${n}prefix`]}|${r[`docket${n}`]}`)));
    };
}

/** The benchmark's own Actor input: MC formats in mcNumbers, everything else in dotNumbers. */
export function benchmarkInput() {
    return {
        dotNumbers: BENCHMARK_CASES.filter((c) => c[0] !== 'mc').map((c) => c[1]),
        mcNumbers: BENCHMARK_CASES.filter((c) => c[0] === 'mc').map((c) => c[1]),
    };
}

export async function runBenchmark(input = benchmarkInput(), { state = {}, rows = benchmarkCensus() } = {}) {
    const queries = [];
    const client = fakeClient({ census: censusHandler(rows, queries) });
    const dataset = [];
    const charges = [];
    const { items, options } = parseInput(input);
    const totals = await runPipeline({
        items,
        options: { ...options, maxConcurrency: 1 },
        state,
        isPpe: true,
        getRemainingBudget: () => Infinity,
        resolve: (item) => resolveInput(item, { client, options }),
        enrich: async (item, match) => ({
            ...baseRecord(item, { status: 'ok' }),
            dotNumber: String(match.row.dot_number),
            docketNumber: match.docketNumber ?? null,
        }),
        charge: async (event) => {
            charges.push(event);
            return { chargedCount: 1, eventChargeLimitReached: false };
        },
        pushData: async (record) => { dataset.push(record); },
    });
    return { items, dataset, charges, totals, queries };
}

/** Benchmark scoring: the row for this input is the right carrier (or the carrier was delivered once already). */
export function scoreBenchmark({ dataset }) {
    const okDots = new Set(dataset.filter((r) => r.status === 'ok').map((r) => r.dotNumber));
    const outcomes = BENCHMARK_CASES.map(([kind, raw, dot]) => {
        const type = kind === 'mc' ? 'mc' : 'dot';
        const key = inputKey(type, raw, null);
        const row = dataset.find((r) => inputKey(r.inputType, r.inputValue, null) === key);
        let outcome;
        if (dot === null) outcome = row ? row.status : 'no_row';
        else if (row && row.status === 'ok') outcome = row.dotNumber === dot ? 'correct' : `wrong:${row.dotNumber}`;
        else if (!row && okDots.has(dot)) outcome = 'correct(deduped)';
        else outcome = row ? `failed:${row.status}` : 'no_row';
        return { kind, raw, dot, outcome };
    });
    const resolved = outcomes.filter((o) => o.dot !== null && o.outcome.startsWith('correct')).length;
    return { outcomes, resolved, charged: CHARGE_EVENT_NAME };
}
