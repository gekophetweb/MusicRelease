import { prisma } from "@/lib/db";
import { ReconnectRequiredError } from "@/lib/tokens";
import { ProviderHttpError } from "@/providers/http";
import type { MusicProvider, NormalizedArtist, NormalizedRelease } from "@/providers/types";
import { SyncInProgressError, syncAll, syncUser, type SyncDeps } from "@/releases/sync";
import { resetDb } from "../helpers/db";
import { createAccount, createUser } from "../helpers/factories";

beforeEach(resetDb);

const rel = (id: string, over: Partial<NormalizedRelease> = {}): NormalizedRelease => ({
  providerId: id,
  title: `Title ${id}`,
  rawType: "single",
  releaseDate: "2026-11-07",
  url: `https://open.spotify.com/album/${id}`,
  artistProviderIds: [],
  ...over,
});

/** A provider whose followed artists and catalogue are set per test. */
function fakeProvider(opts: {
  follows: Record<string, NormalizedArtist[]>; // by token
  catalogue: Record<string, NormalizedRelease[]>; // by artist id
  failFor?: (token: string, artistId: string) => Error | undefined;
}) {
  const calls = { followed: [] as string[], releases: [] as string[] };
  const provider: MusicProvider = {
    name: "spotify",
    async getFollowedArtists(token) {
      calls.followed.push(token);
      return opts.follows[token] ?? [];
    },
    async getArtistReleases(token, artistId) {
      calls.releases.push(`${token}:${artistId}`);
      const err = opts.failFor?.(token, artistId);
      if (err) throw err;
      return (opts.catalogue[artistId] ?? []).map((r) => ({ ...r, artistProviderIds: r.artistProviderIds.length ? r.artistProviderIds : [artistId] }));
    },
  };
  return { provider, calls };
}

const A = { providerId: "A", name: "Artist A" };
const B = { providerId: "B", name: "Artist B" };

function deps(provider: MusicProvider, extra: Partial<SyncDeps> = {}): SyncDeps {
  return { providerFor: () => provider, tokenFor: async (userId) => `tok-${userId}`, ...extra };
}

async function userWithSpotify(id: string) {
  const u = await createUser({ id });
  await createAccount(u.id, "spotify");
  return u;
}

test("first sync stores releases and links artists; compilations are skipped", async () => {
  await userWithSpotify("u1");
  const { provider } = fakeProvider({
    follows: { "tok-u1": [A, B] },
    catalogue: { A: [rel("r1"), rel("r2", { rawType: "album" })], B: [rel("r3", { rawType: "compilation" })] },
  });
  const res = await syncUser("u1", deps(provider));
  const run = await prisma.syncRun.findFirstOrThrow({ where: { userId: "u1" } });
  expect({ ...res, error: run.error }).toEqual({ newReleases: 2, error: null });
  expect(await prisma.release.count()).toBe(2);
  expect(await prisma.userArtist.count({ where: { userId: "u1" } })).toBe(2);
  const r2 = await prisma.release.findFirstOrThrow({ where: { providerId: "r2" }, include: { artists: { include: { artist: true } } } });
  expect(r2.type).toBe("album");
  expect(r2.datePrecision).toBe("day");
  expect(r2.artists.map((x) => x.artist.providerId)).toEqual(["A"]);
});

test("second sync is idempotent", async () => {
  await userWithSpotify("u1");
  const { provider } = fakeProvider({ follows: { "tok-u1": [A] }, catalogue: { A: [rel("r1")] } });
  await syncUser("u1", deps(provider));
  await prisma.artist.updateMany({ data: { lastSyncedAt: null } });
  expect(await syncUser("u1", deps(provider))).toEqual({ newReleases: 0 });
  expect(await prisma.release.count()).toBe(1);
});

test("an edition stored earlier is not added again under a new id", async () => {
  await userWithSpotify("u1");
  const first = fakeProvider({ follows: { "tok-u1": [A] }, catalogue: { A: [rel("r1", { title: "Night Drive" })] } });
  await syncUser("u1", deps(first.provider));
  await prisma.artist.updateMany({ data: { lastSyncedAt: null } });
  const second = fakeProvider({ follows: { "tok-u1": [A] }, catalogue: { A: [rel("r1-clean", { title: "Night Drive (Clean)" })] } });
  expect(await syncUser("u1", deps(second.provider))).toEqual({ newReleases: 0 });
  expect(await prisma.release.count()).toBe(1);
});

test("unfollowed artist is removed from the user", async () => {
  await userWithSpotify("u1");
  const one = fakeProvider({ follows: { "tok-u1": [A, B] }, catalogue: {} });
  await syncUser("u1", deps(one.provider));
  const two = fakeProvider({ follows: { "tok-u1": [A] }, catalogue: {} });
  await syncUser("u1", deps(two.provider));
  const links = await prisma.userArtist.findMany({ where: { userId: "u1" }, include: { artist: true } });
  expect(links.map((l) => l.artist.providerId)).toEqual(["A"]);
});

test("artist followed by two users is fetched once per day", async () => {
  await userWithSpotify("u1");
  await userWithSpotify("u2");
  const { provider, calls } = fakeProvider({ follows: { "tok-u1": [A], "tok-u2": [A] }, catalogue: { A: [rel("r1")] } });
  await syncUser("u1", deps(provider));
  await syncUser("u2", deps(provider));
  expect(await prisma.artist.count()).toBe(1);
  expect(await prisma.userArtist.count()).toBe(2);
  expect(calls.releases).toEqual(["tok-u1:A"]);
});

test("unfollow by one user keeps the artist for the other; cleanup removes it when nobody follows", async () => {
  await userWithSpotify("u1");
  await userWithSpotify("u2");
  // Unfollowing everything is only applied once a second sync 12+ hours later sees it too (the drop guard).
  const t0 = new Date("2026-12-10T05:00:00Z");
  const at = (h: number) => ({ now: () => new Date(t0.getTime() + h * 3600_000) });
  const both = fakeProvider({ follows: { "tok-u1": [A], "tok-u2": [A] }, catalogue: { A: [rel("r1")] } });
  await syncAll(deps(both.provider, at(0)));
  const u1Left = fakeProvider({ follows: { "tok-u1": [], "tok-u2": [A] }, catalogue: { A: [rel("r1")] } });
  await syncAll(deps(u1Left.provider, at(24)));
  await syncAll(deps(u1Left.provider, at(48)));
  expect(await prisma.userArtist.count({ where: { userId: "u1" } })).toBe(0);
  expect(await prisma.artist.count()).toBe(1);
  expect(await prisma.release.count()).toBe(1);
  // cleanup only removes rows older than an hour, so age them first
  await prisma.artist.updateMany({ data: { createdAt: new Date(Date.now() - 2 * 3600_000) } });
  await prisma.release.updateMany({ data: { firstSeenAt: new Date(Date.now() - 2 * 3600_000) } });
  const nobody = fakeProvider({ follows: {}, catalogue: {} });
  await syncAll(deps(nobody.provider, at(72)));
  await syncAll(deps(nobody.provider, at(96)));
  expect(await prisma.artist.count()).toBe(0);
  expect(await prisma.release.count()).toBe(0);
});

test("failed token for the first user falls back to the next user the same day", async () => {
  await userWithSpotify("u1");
  await userWithSpotify("u2");
  const { provider, calls } = fakeProvider({
    follows: { "tok-u1": [A], "tok-u2": [A] },
    catalogue: { A: [rel("r1")] },
    failFor: (token) => (token === "tok-u1" ? new ProviderHttpError(401, "https://api.spotify.com") : undefined),
  });
  await expect(syncUser("u1", deps(provider))).rejects.toBeInstanceOf(ReconnectRequiredError);
  expect((await prisma.account.findFirstOrThrow({ where: { userId: "u1" } })).needsReconnect).toBe(true);
  await syncUser("u2", deps(provider));
  expect(calls.releases).toEqual(["tok-u1:A", "tok-u2:A"]);
  expect(await prisma.release.count()).toBe(1);
});

test("a temporary error for one artist does not stop the others", async () => {
  await userWithSpotify("u1");
  const { provider } = fakeProvider({
    follows: { "tok-u1": [A, B] },
    catalogue: { B: [rel("rb")] },
    failFor: (_t, artistId) => (artistId === "A" ? new ProviderHttpError(503, "https://api.spotify.com") : undefined),
  });
  expect(await syncUser("u1", deps(provider))).toEqual({ newReleases: 1 });
  expect((await prisma.artist.findFirstOrThrow({ where: { providerId: "A" } })).lastSyncedAt).toBeNull();
});

test("an artist the provider no longer has (404) is skipped without an error and then checked like a quiet one", async () => {
  await userWithSpotify("u1");
  const { provider } = fakeProvider({
    follows: { "tok-u1": [A, B] },
    catalogue: { B: [rel("rb")] },
    failFor: (_t, artistId) => (artistId === "A" ? new ProviderHttpError(404, "https://api.spotify.com") : undefined),
  });
  const now = new Date("2026-12-05T05:00:00Z");
  expect(await syncUser("u1", deps(provider, { now: () => now }))).toEqual({ newReleases: 1 });
  expect((await prisma.artist.findFirstOrThrow({ where: { providerId: "A" } })).lastSyncedAt).toEqual(now);
  expect((await prisma.syncRun.findFirstOrThrow({ where: { userId: "u1" } })).error).toBeNull();
});

test("reconnect error does not stop other users", async () => {
  await userWithSpotify("u1");
  await userWithSpotify("u2");
  const { provider } = fakeProvider({ follows: { "tok-u2": [A] }, catalogue: { A: [rel("r1")] } });
  const res = await syncAll(
    deps(provider, {
      tokenFor: async (userId) => {
        if (userId === "u1") throw new ReconnectRequiredError("u1", "spotify");
        return `tok-${userId}`;
      },
    }),
  );
  expect(res).toEqual({ users: 2, newReleases: 1, failures: 1, skipped: false });
  expect(await prisma.release.count()).toBe(1);
  const runs = await prisma.syncRun.findMany({ where: { userId: "u1" } });
  expect(runs[0].error).toMatch(/reconnect/i);
});

test("accounts that need reconnecting are not synced", async () => {
  const u = await createUser({ id: "u1" });
  await createAccount(u.id, "spotify", { needsReconnect: true });
  const { provider, calls } = fakeProvider({ follows: {}, catalogue: {} });
  expect(await syncAll(deps(provider))).toMatchObject({ users: 0 });
  expect(calls.followed).toEqual([]);
});

test("concurrent syncAll runs once", async () => {
  await userWithSpotify("u1");
  await userWithSpotify("u2");
  const { provider, calls } = fakeProvider({ follows: { "tok-u1": [A], "tok-u2": [B] }, catalogue: {} });
  const [a, b] = await Promise.all([syncAll(deps(provider)), syncAll(deps(provider))]);
  expect([a.skipped, b.skipped].sort()).toEqual([false, true]);
  expect(calls.followed.sort()).toEqual(["tok-u1", "tok-u2"]);
});

// ---- review fixes ----

test("new-release count is right when a slower artist creates nothing (no lost update)", async () => {
  await userWithSpotify("u1");
  const { provider } = fakeProvider({
    follows: { "tok-u1": [A, B] },
    catalogue: { A: [rel("r1"), rel("r2", { rawType: "album" })], B: [] },
  });
  const slowB: MusicProvider = {
    ...provider,
    async getArtistReleases(token, artistId, opts) {
      if (artistId === "B") await new Promise((r) => setTimeout(r, 300));
      return provider.getArtistReleases(token, artistId, opts);
    },
  };
  expect(await syncUser("u1", deps(slowB))).toEqual({ newReleases: 2 });
});

test("a collaboration stored earlier is credited to an artist synced later", async () => {
  await userWithSpotify("u1");
  await userWithSpotify("u2");
  const collab = rel("rc", { title: "Together", artistProviderIds: ["A", "B"] });
  const { provider } = fakeProvider({ follows: { "tok-u1": [A], "tok-u2": [B] }, catalogue: { A: [collab], B: [collab] } });
  await syncUser("u1", deps(provider));
  await syncUser("u2", deps(provider));
  const links = await prisma.releaseArtist.findMany({ include: { artist: true } });
  expect(links.map((l) => l.artist.providerId).sort()).toEqual(["A", "B"]);
});

test("a collaboration between two followed artists synced in parallel is stored once without errors", async () => {
  await userWithSpotify("u1");
  const collab = rel("rc", { title: "Together", artistProviderIds: ["A", "B"] });
  const { provider } = fakeProvider({ follows: { "tok-u1": [A, B] }, catalogue: { A: [collab, rel("ra")], B: [collab, rel("rb")] } });
  await syncUser("u1", deps(provider));
  const run = await prisma.syncRun.findFirstOrThrow({ where: { userId: "u1" } });
  expect(run.error).toBeNull();
  expect(await prisma.release.count()).toBe(3);
  expect(await prisma.releaseArtist.count({ where: { release: { providerId: "rc" } } })).toBe(2);
});

test("cleanup leaves artists and releases created moments ago alone", async () => {
  await prisma.artist.create({ data: { provider: "spotify", providerId: "fresh", name: "Fresh" } });
  const { provider } = fakeProvider({ follows: {}, catalogue: {} });
  await syncAll(deps(provider));
  expect(await prisma.artist.count()).toBe(1);
});

test("a provider 401 mid-sync gets one fresh token before the account is marked", async () => {
  await userWithSpotify("u1");
  let n = 0;
  const { provider, calls } = fakeProvider({
    follows: { "tok-u1-1": [A], "tok-u1-2": [A] },
    catalogue: { A: [rel("r1")] },
    failFor: (token) => (token === "tok-u1-1" ? new ProviderHttpError(401, "https://api.spotify.com") : undefined),
  });
  const res = await syncUser("u1", deps(provider, { tokenFor: async () => `tok-u1-${++n}` }));
  expect(res).toEqual({ newReleases: 1 });
  expect(calls.releases).toEqual(["tok-u1-1:A", "tok-u1-2:A"]);
  expect((await prisma.account.findFirstOrThrow({ where: { userId: "u1" } })).needsReconnect).toBe(false);
});

// ---- rate limits, one sync per user, interrupted runs, first fetch size ----

const artists = (n: number) => Array.from({ length: n }, (_, i) => ({ providerId: `X${i}`, name: `Artist ${i}` }));
const quota = () => new ProviderHttpError(429, "https://api.spotify.com", '{"error":{"reason":"QUOTA_EXCEEDED"}}');

test("a rate limit stops the rest of the provider's artists and is noted on the run", async () => {
  await userWithSpotify("u1");
  const { provider, calls } = fakeProvider({ follows: { "tok-u1": artists(12) }, catalogue: {}, failFor: () => quota() });
  expect(await syncUser("u1", deps(provider))).toEqual({ newReleases: 0 });
  // Only the requests already in flight (one per worker) went out.
  expect(calls.releases.length).toBe(5);
  const run = await prisma.syncRun.findFirstOrThrow({ where: { userId: "u1" } });
  expect(run.error).toMatch(/rate limit reached/);
  expect(run.error).toMatch(/12 artists left for the next sync/);
  expect(await prisma.artist.count({ where: { lastSyncedAt: null } })).toBe(12);
});

test("after a rate limit, syncAll skips that provider for the remaining users", async () => {
  await userWithSpotify("u1");
  await userWithSpotify("u2");
  const { provider, calls } = fakeProvider({
    follows: { "tok-u1": [A], "tok-u2": [B] },
    catalogue: { B: [rel("rb")] },
    failFor: (_t, id) => (id === "A" ? quota() : undefined),
  });
  expect(await syncAll(deps(provider))).toMatchObject({ users: 2, failures: 0 });
  expect(calls.releases).toEqual(["tok-u1:A"]);
  expect(calls.followed).toEqual(["tok-u1"]);
  const run = await prisma.syncRun.findFirstOrThrow({ where: { userId: "u2" } });
  expect(run.error).toMatch(/skipped, the rate limit was reached/);
});

test("a second sync for the same user is refused while one is running", async () => {
  await userWithSpotify("u1");
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { provider } = fakeProvider({ follows: { "tok-u1": [A] }, catalogue: { A: [rel("r1")] } });
  const slow: MusicProvider = { ...provider, getArtistReleases: async (...a) => (await gate, provider.getArtistReleases(...a)) };
  const first = syncUser("u1", deps(slow));
  // Wait until the first sync is fetching, so it holds the lock.
  while ((await prisma.syncRun.count()) === 0) await new Promise((r) => setTimeout(r, 10));
  await expect(syncUser("u1", deps(slow))).rejects.toBeInstanceOf(SyncInProgressError);
  // Another user is not blocked.
  await userWithSpotify("u2");
  await expect(syncUser("u2", deps(provider))).resolves.toEqual({ newReleases: 0 });
  release();
  expect(await first).toEqual({ newReleases: 1 });
  expect(await syncUser("u1", deps(provider))).toEqual({ newReleases: 0 });
});

test("syncAll skips a user whose own sync is running without counting a failure", async () => {
  await userWithSpotify("u1");
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { provider } = fakeProvider({ follows: { "tok-u1": [A] }, catalogue: {} });
  const slow: MusicProvider = { ...provider, getArtistReleases: async (...a) => (await gate, provider.getArtistReleases(...a)) };
  const manual = syncUser("u1", deps(slow));
  while ((await prisma.syncRun.count()) === 0) await new Promise((r) => setTimeout(r, 10));
  expect(await syncAll(deps(provider))).toMatchObject({ users: 1, failures: 0 });
  release();
  await manual;
});

test("an unfinished run left by a restart is closed as interrupted on the next sync", async () => {
  await userWithSpotify("u1");
  const startedAt = new Date("2026-12-01T15:28:00Z");
  const stale = await prisma.syncRun.create({ data: { userId: "u1", startedAt } });
  const { provider } = fakeProvider({ follows: { "tok-u1": [] }, catalogue: {} });
  await syncUser("u1", deps(provider));
  const closed = await prisma.syncRun.findUniqueOrThrow({ where: { id: stale.id } });
  expect(closed.finishedAt).toEqual(startedAt);
  expect(closed.error).toMatch(/Interrupted/);
  expect(await prisma.syncRun.count({ where: { finishedAt: null } })).toBe(0);
});

test("a new artist is fetched with the provider's first-sync page limit, a known one with one page", async () => {
  await userWithSpotify("u1");
  const seen: (number | undefined)[] = [];
  const provider: MusicProvider = {
    name: "spotify",
    firstSyncMaxPages: 3,
    getFollowedArtists: async () => [A],
    getArtistReleases: async (_t, _id, opts) => (seen.push(opts?.maxPages), []),
  };
  await syncUser("u1", deps(provider));
  await prisma.artist.updateMany({ data: { lastSyncedAt: new Date("2026-01-01") } });
  await syncUser("u1", deps(provider));
  expect(seen).toEqual([3, 1]);
});

// ---- remembered blocks and new artists per run ----

test("a quota error is remembered until Retry-After; syncs before then leave the provider alone", async () => {
  await userWithSpotify("u1");
  let now = new Date("2026-12-02T05:00:00Z");
  let blocked = true;
  const { provider, calls } = fakeProvider({
    follows: { "tok-u1": [A] },
    catalogue: { A: [rel("r1")] },
    failFor: () => (blocked ? new ProviderHttpError(429, "https://api.spotify.com", "QUOTA_EXCEEDED", 27523) : undefined),
  });
  const d = () => deps(provider, { now: () => now });
  await syncUser("u1", d());
  const block = await prisma.providerBlock.findUniqueOrThrow({ where: { provider: "spotify" } });
  expect(block.until).toEqual(new Date(now.getTime() + 27523 * 1000));

  // Still blocked: Spotify is not called at all.
  now = new Date("2026-12-02T12:00:00Z");
  blocked = false;
  const before = calls.followed.length + calls.releases.length;
  expect(await syncUser("u1", d())).toEqual({ newReleases: 0 });
  expect(calls.followed.length + calls.releases.length).toBe(before);
  const run = await prisma.syncRun.findFirstOrThrow({ where: { userId: "u1" }, orderBy: { startedAt: "desc" } });
  expect(run.error).toMatch(/spotify: paused until 2026-12-02T12:38:43\.000Z/);

  // Past the block: syncing resumes.
  now = new Date("2026-12-02T13:00:00Z");
  expect(await syncUser("u1", d())).toEqual({ newReleases: 1 });
});

test("the daily run waits for a pause that ends within minutes instead of skipping the provider for a day", async () => {
  await userWithSpotify("u1");
  let now = new Date("2026-12-04T05:00:00Z");
  await prisma.providerBlock.create({ data: { provider: "spotify", until: new Date("2026-12-04T05:00:12.234Z"), reason: "429" } });
  const { provider, calls } = fakeProvider({ follows: { "tok-u1": [A] }, catalogue: { A: [rel("r1")] } });
  const waits: number[] = [];
  const sleep = async (ms: number) => {
    waits.push(ms);
    now = new Date(now.getTime() + ms);
  };
  const res = await syncAll(deps(provider, { now: () => now, sleep }));
  expect(waits).toEqual([12234]);
  expect(res.newReleases).toBe(1);
  expect(calls.followed).toEqual(["tok-u1"]);
});

test("the daily run still skips a pause that ends later than the wait limit", async () => {
  await userWithSpotify("u1");
  const now = new Date("2026-12-04T05:00:00Z");
  await prisma.providerBlock.create({ data: { provider: "spotify", until: new Date("2026-12-04T05:16:00Z"), reason: "429" } });
  const { provider, calls } = fakeProvider({ follows: { "tok-u1": [A] }, catalogue: { A: [rel("r1")] } });
  const waits: number[] = [];
  await syncAll(deps(provider, { now: () => now, sleep: async (ms) => void waits.push(ms) }));
  expect(waits).toEqual([]);
  expect(calls.followed).toEqual([]);
});

test("a sync of one user (Sync now) never waits for a pause", async () => {
  await userWithSpotify("u1");
  const now = new Date("2026-12-04T05:00:00Z");
  await prisma.providerBlock.create({ data: { provider: "spotify", until: new Date("2026-12-04T05:00:12Z"), reason: "429" } });
  const { provider, calls } = fakeProvider({ follows: { "tok-u1": [A] }, catalogue: { A: [rel("r1")] } });
  const waits: number[] = [];
  expect(await syncUser("u1", deps(provider, { now: () => now, sleep: async (ms) => void waits.push(ms) }))).toEqual({ newReleases: 0 });
  expect(waits).toEqual([]);
  expect(calls.followed).toEqual([]);
});

test("a quota error on the followed-artists call is remembered too and does not fail the user", async () => {
  await userWithSpotify("u1");
  const now = new Date("2026-12-02T05:00:00Z");
  const { provider } = fakeProvider({ follows: {}, catalogue: {} });
  const limitedProvider: MusicProvider = {
    ...provider,
    getFollowedArtists: async () => {
      throw new ProviderHttpError(429, "https://api.spotify.com", "QUOTA_EXCEEDED");
    },
  };
  expect(await syncUser("u1", deps(limitedProvider, { now: () => now }))).toEqual({ newReleases: 0 });
  // No Retry-After: one hour.
  expect((await prisma.providerBlock.findUniqueOrThrow({ where: { provider: "spotify" } })).until).toEqual(new Date("2026-12-02T06:00:00Z"));
});

const many = (n: number, prefix = "M") =>
  Array.from({ length: n }, (_, i) => ({ providerId: `${prefix}${i}`, name: `Artist ${prefix}${i}` }));

test("an empty followed-artists list does not unfollow a big library; the stored follows are synced instead", async () => {
  await userWithSpotify("u1");
  const library = many(20);
  await syncUser("u1", deps(fakeProvider({ follows: { "tok-u1": library }, catalogue: {} }).provider));
  await prisma.artist.updateMany({ data: { lastSyncedAt: new Date("2026-01-01T00:00:00Z"), createdAt: new Date(Date.now() - 2 * 3600_000) } });

  const { provider, calls } = fakeProvider({ follows: { "tok-u1": [] }, catalogue: {} });
  await syncAll(deps(provider));

  expect(await prisma.userArtist.count({ where: { userId: "u1" } })).toBe(20);
  expect(await prisma.artist.count()).toBe(20);
  expect(calls.releases).toHaveLength(20);
  const run = await prisma.syncRun.findFirstOrThrow({ where: { userId: "u1" }, orderBy: { startedAt: "desc" } });
  expect(run.error).toMatch(/followed artists dropped from 20 to 0/);
});

test("a followed-artists list under half the stored follows is not applied", async () => {
  await userWithSpotify("u1");
  await syncUser("u1", deps(fakeProvider({ follows: { "tok-u1": many(20) }, catalogue: {} }).provider));
  await syncUser("u1", deps(fakeProvider({ follows: { "tok-u1": many(9) }, catalogue: {} }).provider));
  expect(await prisma.userArtist.count({ where: { userId: "u1" } })).toBe(20);
});

test("a normal unfollow in a big library is still applied", async () => {
  await userWithSpotify("u1");
  await syncUser("u1", deps(fakeProvider({ follows: { "tok-u1": many(20) }, catalogue: {} }).provider));
  await syncUser("u1", deps(fakeProvider({ follows: { "tok-u1": many(12) }, catalogue: {} }).provider));
  expect(await prisma.userArtist.count({ where: { userId: "u1" } })).toBe(12);
});

test("a server error on the followed-artists call syncs the stored follows instead of failing the user", async () => {
  await userWithSpotify("u1");
  await syncUser("u1", deps(fakeProvider({ follows: { "tok-u1": [A, B] }, catalogue: {} }).provider));
  await prisma.artist.updateMany({ data: { lastSyncedAt: new Date("2026-01-01T00:00:00Z") } });

  const { provider, calls } = fakeProvider({ follows: {}, catalogue: { A: [rel("r1")] } });
  const failing: MusicProvider = {
    ...provider,
    getFollowedArtists: async () => {
      throw new ProviderHttpError(502, "https://api.spotify.com/v1/me/following");
    },
  };
  expect(await syncUser("u1", deps(failing))).toEqual({ newReleases: 1 });
  expect(calls.releases.sort()).toEqual(["tok-u1:A", "tok-u1:B"]);
  expect(await prisma.userArtist.count({ where: { userId: "u1" } })).toBe(2);
  const run = await prisma.syncRun.findFirstOrThrow({ where: { userId: "u1" }, orderBy: { startedAt: "desc" } });
  expect(run.error).toMatch(/could not fetch followed artists.*502/);
});

test("only newArtistsPerRun never-synced artists are fetched per run, shared across users; known ones always", async () => {
  await userWithSpotify("u1");
  await userWithSpotify("u2");
  const known = { providerId: "K", name: "Known" };
  const { provider, calls } = fakeProvider({
    follows: { "tok-u1": [known, ...artists(3)], "tok-u2": artists(6).slice(3) },
    catalogue: {},
  });
  await prisma.artist.create({ data: { provider: "spotify", providerId: "K", name: "Known", lastSyncedAt: new Date("2026-01-01") } });
  const capped: MusicProvider = { ...provider, newArtistsPerRun: 2 };
  await syncAll(deps(capped));
  expect(calls.releases).toEqual(["tok-u1:K", "tok-u1:X0", "tok-u1:X1"]);
  const runs = await prisma.syncRun.findMany({ orderBy: { startedAt: "asc" } });
  expect(runs.map((r) => r.error)).toEqual([
    "spotify: 1 new artist queued for later syncs (at most 2 per sync)",
    "spotify: 3 new artists queued for later syncs (at most 2 per sync)",
  ]);
  // The next run picks up where this one stopped.
  await syncAll(deps(capped));
  expect(calls.releases.slice(3)).toEqual(["tok-u1:X2", "tok-u2:X3"]);
});

/** Syncs 10 new artists and returns the most release fetches that were in flight at once. */
async function peakArtistFetches(extra: Partial<MusicProvider>): Promise<number> {
  await userWithSpotify("u1");
  const { provider } = fakeProvider({ follows: { "tok-u1": artists(10) }, catalogue: {} });
  let inFlight = 0;
  let peak = 0;
  const tracked: MusicProvider = {
    ...provider,
    ...extra,
    async getArtistReleases(token, artistId, opts) {
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return provider.getArtistReleases(token, artistId, opts);
    },
  };
  await syncUser("u1", deps(tracked));
  return peak;
}

test("artists are fetched 5 at a time by default", async () => {
  expect(await peakArtistFetches({})).toBe(5);
});

test("a provider's artistConcurrency limits the artists fetched at once", async () => {
  expect(await peakArtistFetches({ artistConcurrency: 2 })).toBe(2);
});

// ---- quiet artists ----

/** A synced artist with one stored release dated `releaseDate` (none when null). */
async function syncedArtist(providerId: string, lastSyncedAt: Date, releaseDate: string | null) {
  const artist = await prisma.artist.create({ data: { provider: "spotify", providerId, name: providerId, lastSyncedAt } });
  if (releaseDate) {
    await prisma.release.create({
      data: {
        provider: "spotify",
        providerId: `rel-${providerId}`,
        title: `Release ${providerId}`,
        type: "album",
        releaseDate: new Date(releaseDate),
        datePrecision: "day",
        url: `https://open.spotify.com/album/rel-${providerId}`,
        artists: { create: { artistId: artist.id } },
      },
    });
  }
}

test("an artist with a release from the last year is checked daily, a quiet one once a week", async () => {
  await userWithSpotify("u1");
  const active = { providerId: "ACT", name: "ACT" };
  const old = { providerId: "OLD", name: "OLD" };
  const none = { providerId: "NONE", name: "NONE" };
  const { provider, calls } = fakeProvider({ follows: { "tok-u1": [active, old, none] }, catalogue: {} });
  const start = new Date("2026-12-02T05:00:00Z");
  await syncedArtist("ACT", start, "2026-03-01");
  await syncedArtist("OLD", start, "2024-05-01");
  await syncedArtist("NONE", start, null);

  // Seven daily runs: the active artist every day, each quiet one on exactly one (its own) day.
  for (let day = 1; day <= 7; day++) {
    const now = new Date(start.getTime() + day * 24 * 60 * 60 * 1000);
    await syncUser("u1", deps(provider, { now: () => now }));
  }
  const count = (id: string) => calls.releases.filter((c) => c === `tok-u1:${id}`).length;
  expect([count("ACT"), count("OLD"), count("NONE")]).toEqual([7, 1, 1]);
});

test("a quiet artist whose weekly check was missed is checked on the next run", async () => {
  await userWithSpotify("u1");
  const { provider, calls } = fakeProvider({ follows: { "tok-u1": [{ providerId: "OLD", name: "OLD" }] }, catalogue: {} });
  const now = new Date("2026-12-02T05:00:00Z");
  await syncedArtist("OLD", new Date(now.getTime() - 9 * 24 * 60 * 60 * 1000), "2024-05-01");
  await syncUser("u1", deps(provider, { now: () => now }));
  expect(calls.releases).toEqual(["tok-u1:OLD"]);
});

const HOUR = 3600_000;
const followedIds = async (userId: string) =>
  (await prisma.userArtist.findMany({ where: { userId }, include: { artist: true } })).map((l) => l.artist.providerId).sort();

test("an empty followed-artists list keeps the user's follows, artists and releases, and is noted on the run", async () => {
  await userWithSpotify("u1");
  const t0 = new Date("2026-12-10T05:00:00Z");
  await syncUser("u1", deps(fakeProvider({ follows: { "tok-u1": [A, B] }, catalogue: { A: [rel("r1")] } }).provider, { now: () => t0 }));
  await prisma.artist.updateMany({ data: { createdAt: new Date(Date.now() - 2 * HOUR) } });
  await prisma.release.updateMany({ data: { firstSeenAt: new Date(Date.now() - 2 * HOUR) } });
  const t1 = new Date(t0.getTime() + 24 * HOUR);
  await syncUser("u1", deps(fakeProvider({ follows: { "tok-u1": [] }, catalogue: {} }).provider, { now: () => t1 }));
  expect(await followedIds("u1")).toEqual(["A", "B"]);
  expect(await prisma.artist.count()).toBe(2);
  expect(await prisma.release.count()).toBe(1);
  const run = await prisma.syncRun.findFirstOrThrow({ where: { userId: "u1" }, orderBy: { startedAt: "desc" } });
  expect(run.error).toMatch(/spotify: followed artists dropped from 2 to 0/);
});

test("a followed list less than half as long keeps the old follows and still adds new ones", async () => {
  await userWithSpotify("u1");
  const t0 = new Date("2026-12-10T05:00:00Z");
  await syncUser("u1", deps(fakeProvider({ follows: { "tok-u1": artists(12) }, catalogue: {} }).provider, { now: () => t0 }));
  const C = { providerId: "C", name: "Artist C" };
  const short = [...artists(12).slice(0, 4), C];
  await syncUser("u1", deps(fakeProvider({ follows: { "tok-u1": short }, catalogue: {} }).provider, { now: () => new Date(t0.getTime() + HOUR) }));
  expect(await followedIds("u1")).toEqual([...artists(12).map((a) => a.providerId), "C"].sort());
});

test("a drop seen again on a sync 12 or more hours later is applied", async () => {
  await userWithSpotify("u1");
  const t0 = new Date("2026-12-10T05:00:00Z");
  const at = (h: number) => ({ now: () => new Date(t0.getTime() + h * HOUR) });
  await syncUser("u1", deps(fakeProvider({ follows: { "tok-u1": [A, B] }, catalogue: {} }).provider, at(0)));
  const empty = fakeProvider({ follows: { "tok-u1": [] }, catalogue: {} }).provider;
  await syncUser("u1", deps(empty, at(24)));
  await syncUser("u1", deps(empty, at(30))); // too soon: still held
  expect(await followedIds("u1")).toEqual(["A", "B"]);
  await syncUser("u1", deps(empty, at(36)));
  expect(await followedIds("u1")).toEqual([]);
});

test("a normal followed list in between restarts the wait for a drop", async () => {
  await userWithSpotify("u1");
  const t0 = new Date("2026-12-10T05:00:00Z");
  const at = (h: number) => ({ now: () => new Date(t0.getTime() + h * HOUR) });
  const full = fakeProvider({ follows: { "tok-u1": [A, B] }, catalogue: {} }).provider;
  const empty = fakeProvider({ follows: { "tok-u1": [] }, catalogue: {} }).provider;
  await syncUser("u1", deps(full, at(0)));
  await syncUser("u1", deps(empty, at(24)));
  await syncUser("u1", deps(full, at(30)));
  await syncUser("u1", deps(empty, at(48))); // a new drop, first seen now
  expect(await followedIds("u1")).toEqual(["A", "B"]);
});
