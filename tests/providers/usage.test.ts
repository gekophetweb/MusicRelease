import { prisma } from "@/lib/db";
import { getUsage, recordRequest } from "@/providers/usage";
import { resetDb } from "../helpers/db";

beforeEach(resetDb);

const at = new Date("2026-12-03T05:00:00Z");

test("counts requests and 429s per provider per UTC day", async () => {
  await recordRequest("spotify", 200, at);
  await recordRequest("spotify", 429, at);
  await recordRequest("tidal", 200, at);
  await recordRequest("spotify", 200, new Date("2026-12-02T23:59:59Z"));
  const rows = await prisma.providerUsage.findMany({ orderBy: [{ day: "asc" }, { provider: "asc" }] });
  expect(rows.map((r) => [r.provider, r.day.toISOString().slice(0, 10), r.requests, r.rateLimited])).toEqual([
    ["spotify", "2026-12-02", 1, 0],
    ["spotify", "2026-12-03", 2, 1],
    ["tidal", "2026-12-03", 1, 0],
  ]);
});

test("parallel requests are all counted", async () => {
  await Promise.all(Array.from({ length: 20 }, () => recordRequest("spotify", 200, at)));
  expect((await prisma.providerUsage.findFirstOrThrow()).requests).toBe(20);
});

test("getUsage lists the last days newest first, with zeros for quiet days", async () => {
  await recordRequest("spotify", 429, at);
  await recordRequest("tidal", 200, new Date("2026-12-01T10:00:00Z"));
  expect(await getUsage(3, at)).toEqual([
    { day: "2026-12-03", spotify: { requests: 1, rateLimited: 1 }, tidal: { requests: 0, rateLimited: 0 } },
    { day: "2026-12-02", spotify: { requests: 0, rateLimited: 0 }, tidal: { requests: 0, rateLimited: 0 } },
    { day: "2026-12-01", spotify: { requests: 0, rateLimited: 0 }, tidal: { requests: 1, rateLimited: 0 } },
  ]);
});
