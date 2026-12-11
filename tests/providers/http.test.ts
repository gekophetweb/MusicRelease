import { http, HttpResponse } from "msw";
import { createPacer, fetchWithRetry, ProviderHttpError } from "@/providers/http";
import { setupMsw } from "../helpers/msw";

const server = setupMsw();
const URL = "https://api.example.test/thing";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("retries after Retry-After on 429 then succeeds", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  let calls = 0;
  server.use(
    http.get(URL, () => {
      calls++;
      return calls === 1 ? new HttpResponse(null, { status: 429, headers: { "Retry-After": "2" } }) : HttpResponse.json({ ok: 1 });
    }),
  );
  const p = fetchWithRetry(URL, {});
  await vi.advanceTimersByTimeAsync(1999);
  expect(calls).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  const res = await p;
  expect(res.status).toBe(200);
  expect(calls).toBe(2);
});

test("throws ProviderHttpError after maxRetries 5xx", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  let calls = 0;
  server.use(
    http.get(URL, () => {
      calls++;
      return new HttpResponse(null, { status: 503 });
    }),
  );
  const p = fetchWithRetry(URL, {}).catch((e) => e);
  await vi.advanceTimersByTimeAsync(10_000);
  const err = await p;
  expect(err).toBeInstanceOf(ProviderHttpError);
  expect(err.status).toBe(503);
  expect(err.url).toBe(URL);
  expect(calls).toBe(4);
});

test("does not retry 401", async () => {
  let calls = 0;
  server.use(
    http.get(URL, () => {
      calls++;
      return new HttpResponse(null, { status: 401 });
    }),
  );
  const err = await fetchWithRetry(URL, {}).catch((e) => e);
  expect(err).toBeInstanceOf(ProviderHttpError);
  expect(err.status).toBe(401);
  expect(calls).toBe(1);
});

test("does not retry other 4xx", async () => {
  let calls = 0;
  server.use(
    http.get(URL, () => {
      calls++;
      return new HttpResponse(null, { status: 404 });
    }),
  );
  await expect(fetchWithRetry(URL, {})).rejects.toMatchObject({ status: 404 });
  expect(calls).toBe(1);
});

test("gives up at once on a Retry-After over 60 seconds", async () => {
  let calls = 0;
  server.use(
    http.get(URL, () => {
      calls++;
      return new HttpResponse(null, { status: 429, headers: { "Retry-After": "86400" } });
    }),
  );
  await expect(fetchWithRetry(URL, {})).rejects.toMatchObject({ name: "ProviderHttpError", status: 429, retryAfterS: 86400 });
  expect(calls).toBe(1);
});

test("gives up at once when the quota is used up", async () => {
  let calls = 0;
  server.use(
    http.get(URL, () => {
      calls++;
      return HttpResponse.json(
        { error: { status: 429, message: "Too many requests", reason: "QUOTA_EXCEEDED" } },
        { status: 429, headers: { "Retry-After": "1" } },
      );
    }),
  );
  await expect(fetchWithRetry(URL, {})).rejects.toMatchObject({ status: 429, retryAfterS: 1, message: expect.stringMatching(/QUOTA_EXCEEDED/) });
  expect(calls).toBe(1);
});

test("reports every answered attempt, retries included", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  let calls = 0;
  server.use(
    http.get(URL, () => {
      calls++;
      return calls === 1 ? new HttpResponse(null, { status: 429, headers: { "Retry-After": "1" } }) : HttpResponse.json({});
    }),
  );
  const seen: number[] = [];
  const p = fetchWithRetry(URL, {}, { onResponse: async (s) => void seen.push(s) });
  await vi.advanceTimersByTimeAsync(1000);
  await p;
  expect(seen).toEqual([429, 200]);
});

test("logs every 429 with the URL and the provider's rate-limit headers", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let calls = 0;
  server.use(
    http.get(URL, () => {
      calls++;
      return calls === 1
        ? new HttpResponse(null, { status: 429, headers: { "Retry-After": "1", "X-RateLimit-Remaining": "0", "X-Other": "x" } })
        : HttpResponse.json({});
    }),
  );
  const p = fetchWithRetry(URL, {});
  await vi.advanceTimersByTimeAsync(1000);
  await p;
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0]).toBe(`[http] 429 from ${URL} (attempt 1): retry-after=1 x-ratelimit-remaining=0`);
});

test("waits beforeAttempt before every attempt, retries included", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  let calls = 0;
  server.use(
    http.get(URL, () => {
      calls++;
      return calls === 1 ? new HttpResponse(null, { status: 503 }) : HttpResponse.json({});
    }),
  );
  let waits = 0;
  const p = fetchWithRetry(URL, {}, { beforeAttempt: async () => void waits++ });
  await vi.advanceTimersByTimeAsync(500);
  await p;
  expect(waits).toBe(2);
});

test("a pacer lets the first call through at once and spaces the next ones in order", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
  const pacer = createPacer(750);
  const done: number[] = [];
  const start = Date.now();
  const all = Promise.all([0, 1, 2].map((i) => pacer.wait().then(() => done.push(i) && Date.now() - start)));
  await vi.advanceTimersByTimeAsync(0);
  expect(done).toEqual([0]);
  await vi.advanceTimersByTimeAsync(749);
  expect(done).toEqual([0]);
  await vi.advanceTimersByTimeAsync(1);
  expect(done).toEqual([0, 1]);
  await vi.advanceTimersByTimeAsync(750);
  expect(await all).toEqual([0, 750, 1500]);
});
