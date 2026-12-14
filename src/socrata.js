/**
 * Hardened Socrata client, locked to https://data.transportation.gov and eight known datasets.
 * The app token is only ever placed in a request header: it is never logged or put in errors.
 *
 * HTTP 429 (T-067): a Retry-After up to 15 s is waited out; a longer one, or a 429 that outlasts the retries,
 * pauses that dataset for the rest of the run segment: for Retry-After (up to an hour), else 30 s doubling per
 * consecutive 429 up to 15 min. A paused dataset is not queried; once the pause ends one request probes it.
 */

export const SOCRATA_HOST = 'data.transportation.gov';

export const DATASETS = Object.freeze({
    census: 'az4n-8mr2',
    insurance: 'c5y8-a4uz',
    revocations: 'wb4f-neki',
    crashes: 'aayw-vxb3',
    outOfService: 'p2mt-9ige',
    authority: 'inys-ebih',
    authorityHistory: 'yu5v-wbh6',
    // FMCSA SMS census (active carriers, monthly): the census fallback for USDOT lookups (T-067).
    smsCensus: 'kjg3-diqy',
});

export const MAX_INLINE_RETRY_AFTER_MS = 15_000;
const PAUSE_BASE_MS = 30_000;
const PAUSE_MAX_MS = 900_000;
const MAX_RETRY_AFTER_MS = 3_600_000;

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
// Header-safe characters only, so a malformed value can never surface inside a fetch() error.
const TOKEN_RE = /^[A-Za-z0-9_-]{1,128}$/;

export class UpstreamError extends Error {
    constructor(message, { status = null, retryable = false, retryAfter = null } = {}) {
        super(message);
        this.name = 'UpstreamError';
        this.status = status;
        this.retryable = retryable;
        this.retryAfter = retryAfter;
    }
}

export function buildUrl(datasetKey, params) {
    if (!Object.hasOwn(DATASETS, datasetKey)) throw new Error(`Unknown dataset "${datasetKey}"`);
    const url = new URL(`https://${SOCRATA_HOST}/resource/${DATASETS[datasetKey]}.json`);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, String(value));
    return url;
}

async function readBounded(response, maxBytes) {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
        response.body?.cancel().catch(() => {});
        throw new UpstreamError('FMCSA response exceeded the size limit.');
    }
    if (!response.body) return '';
    const chunks = [];
    let total = 0;
    // Throwing inside for-await cancels the stream.
    for await (const chunk of response.body) {
        total += chunk.byteLength;
        if (total > maxBytes) throw new UpstreamError('FMCSA response exceeded the size limit.');
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
}

/** Milliseconds from a Retry-After header (delta-seconds or HTTP-date); null when absent or invalid. */
export function parseRetryAfterMs(header, now = Date.now()) {
    const text = String(header ?? '').trim();
    if (!text) return null;
    if (/^[0-9]+$/.test(text)) return Number(text) * 1000;
    if (!/GMT$/i.test(text)) return null;
    const when = Date.parse(text);
    return Number.isFinite(when) ? Math.max(0, when - now) : null;
}

export function backoffDelayMs(attempt, retryAfterHeader, random = Math.random, now = Date.now()) {
    const ceiling = Math.min(8000, 500 * 2 ** (attempt - 1));
    // "Equal jitter": at least half the ceiling, so a retry is never immediate.
    let delay = ceiling / 2 + random() * (ceiling / 2);
    const retryAfter = parseRetryAfterMs(retryAfterHeader, now);
    if (retryAfter !== null && retryAfter > 0) {
        delay = Math.max(delay, Math.min(MAX_INLINE_RETRY_AFTER_MS, retryAfter));
    }
    return Math.round(delay);
}

export function createSocrataClient({
    appToken,
    fetchImpl = globalThis.fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    random = Math.random,
    timeoutMs = 30_000,
    maxBytes = 5_000_000,
    maxAttempts = 4,
    minIntervalMs,
    logger = { warning: () => {} },
    now = Date.now,
} = {}) {
    let token = typeof appToken === 'string' ? appToken.trim() : '';
    if (token && !TOKEN_RE.test(token)) {
        logger.warning('The Socrata app token has an unexpected format and was ignored.');
        token = '';
    }

    // Dataset key -> { until, streak } after HTTP 429 (see the header comment).
    const pauses = new Map();
    const pauseLeft = (datasetKey, probeMs) => {
        const entry = pauses.get(datasetKey);
        if (!entry) return 0;
        const left = entry.until - now();
        if (left > 0) return left;
        entry.until = now() + probeMs; // this request is the probe; hold the others back meanwhile
        return 0;
    };
    const pause = (datasetKey, retryAfterMs) => {
        const entry = pauses.get(datasetKey) ?? { until: 0, streak: 0 };
        entry.streak += 1;
        const ms = retryAfterMs !== null
            ? Math.min(MAX_RETRY_AFTER_MS, Math.max(1000, retryAfterMs))
            : Math.min(PAUSE_MAX_MS, PAUSE_BASE_MS * 2 ** (entry.streak - 1));
        entry.until = now() + ms;
        pauses.set(datasetKey, entry);
        return ms;
    };
    const throttled = (datasetKey, ms) => {
        const seconds = Math.max(1, Math.ceil(ms / 1000));
        return new UpstreamError(
            `FMCSA is rate-limiting requests to ${DATASETS[datasetKey]} (HTTP 429); it is paused for about ${seconds} s.`,
            { status: 429, retryable: false, retryAfter: String(seconds) },
        );
    };

    let nextSlot = 0;
    // Global pacing. Unauthenticated requests share a throttled pool, so they go slower.
    const pace = async () => {
        const interval = minIntervalMs ?? (token ? 20 : 300);
        const now = Date.now();
        const wait = Math.max(0, nextSlot - now);
        nextSlot = Math.max(now, nextSlot) + interval;
        if (wait > 0) await sleep(wait);
    };

    async function attemptOnce(url, requestTimeoutMs) {
        const headers = { Accept: 'application/json', 'User-Agent': 'VelaGridLabs-FMCSA-Enricher/1.0' };
        const sentToken = token;
        if (sentToken) headers['X-App-Token'] = sentToken;

        let response;
        try {
            response = await fetchImpl(url, {
                method: 'GET',
                headers,
                redirect: 'error',
                signal: AbortSignal.timeout(requestTimeoutMs),
            });
            if (response.status === 200) {
                const body = await readBounded(response, maxBytes);
                let parsed;
                try {
                    parsed = JSON.parse(body);
                } catch {
                    throw new UpstreamError('FMCSA returned invalid JSON.', { retryable: true });
                }
                if (!Array.isArray(parsed)) throw new UpstreamError('FMCSA returned an unexpected response format.');
                return { rows: parsed };
            }
        } catch (err) {
            if (err instanceof UpstreamError) throw err;
            const kind = err?.name === 'TimeoutError' ? 'timed out' : 'failed (network error)';
            throw new UpstreamError(`FMCSA request ${kind}.`, { retryable: true });
        }

        response.body?.cancel().catch(() => {});
        if (response.status === 403 && sentToken) return { rejectedToken: true };
        throw new UpstreamError(`FMCSA data service returned HTTP ${response.status}.`, {
            status: response.status,
            retryable: RETRYABLE_STATUS.has(response.status),
            retryAfter: response.headers.get('retry-after'),
        });
    }

    /** `limits` can only tighten the client's timeout and attempts, for data the record can do without. */
    async function query(datasetKey, params, limits = {}) {
        const requestTimeoutMs = Math.min(timeoutMs, limits.timeoutMs ?? timeoutMs);
        const attempts = Math.min(maxAttempts, limits.maxAttempts ?? maxAttempts);
        const url = buildUrl(datasetKey, params);
        const paused = pauseLeft(datasetKey, requestTimeoutMs * attempts);
        if (paused > 0) throw throttled(datasetKey, paused);
        for (let attempt = 1; ; attempt += 1) {
            await pace();
            try {
                const result = await attemptOnce(url, requestTimeoutMs);
                if (result.rejectedToken) {
                    if (token) logger.warning('Socrata rejected the app token; continuing unauthenticated.');
                    token = '';
                    attempt -= 1;
                    continue;
                }
                pauses.delete(datasetKey);
                return result.rows;
            } catch (err) {
                if (err instanceof UpstreamError && err.status === 429) {
                    const retryAfterMs = parseRetryAfterMs(err.retryAfter, now());
                    if (attempt >= attempts || (retryAfterMs !== null && retryAfterMs > MAX_INLINE_RETRY_AFTER_MS)) {
                        const ms = pause(datasetKey, retryAfterMs);
                        logger.warning(`FMCSA ${DATASETS[datasetKey]} answered HTTP 429; not querying it for ${Math.ceil(ms / 1000)} s.`);
                        throw throttled(datasetKey, ms);
                    }
                } else if (!(err instanceof UpstreamError) || !err.retryable || attempt >= attempts) throw err;
                await sleep(backoffDelayMs(attempt, err.retryAfter, random, now()));
            }
        }
    }

    return { query };
}
