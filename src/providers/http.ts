export class ProviderHttpError extends Error {
  readonly status: number;
  readonly url: string;
  /** On a 429: how many seconds the provider asked us to wait (its Retry-After), when it said. */
  readonly retryAfterS?: number;

  constructor(status: number, url: string, detail?: string, retryAfterS?: number) {
    super(`HTTP ${status} from ${url}${detail ? `: ${detail}` : ""}`);
    this.name = "ProviderHttpError";
    this.status = status;
    this.url = url;
    this.retryAfterS = retryAfterS;
  }
}

const MAX_RETRY_AFTER_S = 60;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The Retry-After header in seconds, or undefined when it is missing or unreadable. */
function retryAfterHeader(res: Response): number | undefined {
  const header = res.headers.get("retry-after");
  const seconds = header ? Number(header) : NaN;
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

/** The rate-limit headers of a response (Retry-After, X-RateLimit-*, RateLimit-*), as one log-friendly string. */
function rateLimitHeaders(res: Response): string {
  const parts: string[] = [];
  res.headers.forEach((value, name) => {
    if (name === "retry-after" || name.startsWith("x-ratelimit") || name.startsWith("ratelimit")) parts.push(`${name}=${value}`);
  });
  return parts.length ? parts.join(" ") : "no rate-limit headers";
}

/**
 * Spaces calls at least `intervalMs` apart, in the order they ask, across everything that shares the pacer.
 * For a provider that refuses requests arriving faster than a steady rate, however few run at once.
 */
export function createPacer(intervalMs: number): { wait: () => Promise<void>; setInterval: (ms: number) => void } {
  let interval = intervalMs;
  let nextSlot = 0;
  return {
    async wait() {
      const now = Date.now();
      const slot = Math.max(now, nextSlot);
      nextSlot = slot + interval;
      if (slot > now) await sleep(slot - now);
    },
    setInterval(ms: number) {
      interval = ms;
      nextSlot = 0;
    },
  };
}

/**
 * fetch with retries: 429 waits Retry-After (default 1 s); 5xx and network errors back off 0.5 s, 1 s, 2 s.
 * A 429 that asks for more than 60 s, or says the quota is used up, throws at once: retrying only burns more
 * quota. Other non-2xx responses throw ProviderHttpError immediately. Every 429 is logged with the URL and the
 * provider's rate-limit headers, so refusals counted in ProviderUsage can be traced to a call.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  opts: {
    maxRetries?: number;
    onResponse?: (status: number) => Promise<void>;
    /** Awaited before every attempt, retries included (e.g. a pacer's wait). */
    beforeAttempt?: () => Promise<void>;
  } = {},
): Promise<Response> {
  const maxRetries = opts.maxRetries ?? 3;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      await opts.beforeAttempt?.();
      res = await fetch(url, init);
    } catch (err) {
      if (attempt >= maxRetries) throw err;
      await sleep(500 * 2 ** attempt);
      continue;
    }
    // Every answered attempt counts against the provider's quota, retries included.
    await opts.onResponse?.(res.status);
    if (res.ok) return res;
    if (res.status === 429) console.warn(`[http] 429 from ${url} (attempt ${attempt + 1}): ${rateLimitHeaders(res)}`);
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= maxRetries) {
      const detail = await res.text().catch(() => "");
      throw new ProviderHttpError(res.status, url, detail.slice(0, 200), res.status === 429 ? retryAfterHeader(res) : undefined);
    }
    if (res.status === 429) {
      const header = retryAfterHeader(res);
      const wait = header ?? 1;
      const detail = await res.text().catch(() => "");
      if (wait > MAX_RETRY_AFTER_S || detail.includes("QUOTA_EXCEEDED")) {
        throw new ProviderHttpError(429, url, detail.slice(0, 200), header);
      }
      await sleep(wait * 1000);
    } else {
      await sleep(500 * 2 ** attempt);
    }
  }
}
