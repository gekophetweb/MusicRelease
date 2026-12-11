import pg from "pg";
import { prisma } from "@/lib/db";
import { getValidAccessToken, ReconnectRequiredError } from "@/lib/tokens";
import { getProvider } from "@/providers";
import { ProviderHttpError } from "@/providers/http";
import type { MusicProvider, NormalizedArtist, ProviderName } from "@/providers/types";
import { classifyRelease, dedupeReleases, normalizeTitle, parseReleaseDate } from "@/releases/normalize";

/** A sync for this user is already running (in this process or the other one). */
export class SyncInProgressError extends Error {
  constructor(userId: string) {
    super(`A sync for user ${userId} is already running`);
    this.name = "SyncInProgressError";
  }
}

export interface SyncDeps {
  providerFor?: (p: ProviderName) => MusicProvider;
  tokenFor?: (userId: string, p: ProviderName) => Promise<string>;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

/** An artist fetched within this window counts as "synced today" and is shared by every follower. */
const FRESH_MS = 20 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** An artist with no stored release dated within this window is "quiet" and checked weekly instead of daily. */
const QUIET_AFTER_MS = 365 * DAY_MS;
const QUIET_INTERVAL_DAYS = 7;
/** A quiet artist whose weekday was missed (rate limit, worker down) is checked on the next run after this. */
const QUIET_OVERDUE_MS = (QUIET_INTERVAL_DAYS + 1) * DAY_MS;
/** Artists fetched at once per provider, unless the provider sets artistConcurrency. */
const ARTIST_CONCURRENCY = 5;
const SYNC_LOCK_ID = 424242;
/** First key of the per-user advisory lock; the second is hashtext(userId). */
const USER_LOCK_NS = 424243;
const PROVIDERS: ProviderName[] = ["spotify", "tidal"];
/** How long to leave a provider alone after a quota error that came without a Retry-After. */
const DEFAULT_BLOCK_S = 60 * 60;
/**
 * The daily run waits for a pause that ends within this time instead of skipping the provider. A 24-hour pause
 * set during one daily run otherwise ends seconds after the next one starts, and the provider loses a whole day.
 */
const MAX_BLOCK_WAIT_MS = 15 * 60 * 1000;

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  });
  await Promise.all(workers);
}

async function upsertArtists(provider: ProviderName, artists: NormalizedArtist[]) {
  const rows = [];
  for (const a of artists) {
    rows.push(
      await prisma.artist.upsert({
        where: { provider_providerId: { provider, providerId: a.providerId } },
        create: { provider, providerId: a.providerId, name: a.name, imageUrl: a.imageUrl ?? null },
        update: { name: a.name, imageUrl: a.imageUrl ?? null },
      }),
    );
  }
  return rows;
}

/** Stable 0..6 slot per artist, so quiet artists are spread over the week instead of all checked on one day. */
function quietSlot(artistId: string): number {
  let h = 2166136261;
  for (let i = 0; i < artistId.length; i++) h = Math.imul(h ^ artistId.charCodeAt(i), 16777619);
  return (h >>> 0) % QUIET_INTERVAL_DAYS;
}

/** IDs of the given artists that have a stored release dated after `since`. */
async function recentlyReleasing(artistIds: string[], since: Date): Promise<Set<string>> {
  if (!artistIds.length) return new Set();
  const rows = await prisma.releaseArtist.findMany({
    where: { artistId: { in: artistIds }, release: { releaseDate: { gte: since } } },
    distinct: ["artistId"],
    select: { artistId: true },
  });
  return new Set(rows.map((r) => r.artistId));
}

/**
 * Synced artists to check in this run. Synced over FRESH_MS ago is due daily if the artist has a release from the
 * last year; otherwise once a week, on the artist's own weekday, or as soon as that check is overdue.
 */
async function dueArtists<T extends { id: string; lastSyncedAt: Date | null }>(artists: T[], now: Date): Promise<T[]> {
  const stale = artists.filter((a) => a.lastSyncedAt && now.getTime() - a.lastSyncedAt.getTime() > FRESH_MS);
  const active = await recentlyReleasing(stale.map((a) => a.id), new Date(now.getTime() - QUIET_AFTER_MS));
  const today = Math.floor(now.getTime() / DAY_MS) % QUIET_INTERVAL_DAYS;
  return stale.filter(
    (a) => active.has(a.id) || quietSlot(a.id) === today || now.getTime() - a.lastSyncedAt!.getTime() > QUIET_OVERDUE_MS,
  );
}

/** How long a suspicious drop in followed artists must persist before it is applied: until the next daily run. */
const FOLLOWS_DROP_CONFIRM_MS = 12 * 60 * 60 * 1000;

/**
 * Makes the user's followed-artist links for one provider match `artistIds`. A list that suddenly comes back
 * empty or less than half as long (a provider glitch once wiped every Spotify follow, and with them the artists
 * and releases) only adds new follows: removals wait until a sync 12+ hours later sees the same drop.
 * Returns a warning when removals were held back.
 */
async function replaceFollows(userId: string, provider: ProviderName, artistIds: string[], now: Date): Promise<string | null> {
  const before = await prisma.userArtist.count({ where: { userId, artist: { provider } } });
  const dropped = before > 0 && (artistIds.length === 0 || (before >= 10 && artistIds.length * 2 < before));
  const where = { userId, providerId: provider };
  let held: string | null = null;
  if (!dropped) {
    await prisma.account.updateMany({ where: { ...where, followsDropSince: { not: null } }, data: { followsDropSince: null } });
  } else {
    const account = await prisma.account.findFirst({ where, select: { followsDropSince: true } });
    const since = account?.followsDropSince;
    if (!since) await prisma.account.updateMany({ where, data: { followsDropSince: now } });
    if (!since || now.getTime() - since.getTime() < FOLLOWS_DROP_CONFIRM_MS) {
      held = `${provider}: followed artists dropped from ${before} to ${artistIds.length}; kept the old follows until a sync 12+ hours later sees the same`;
    } else {
      await prisma.account.updateMany({ where, data: { followsDropSince: null } });
    }
  }
  if (!held) await prisma.userArtist.deleteMany({ where: { userId, artist: { provider }, artistId: { notIn: artistIds } } });
  if (artistIds.length) {
    await prisma.userArtist.createMany({ data: artistIds.map((artistId) => ({ userId, artistId })), skipDuplicates: true });
  }
  return held;
}

/** Fetches one artist's releases, stores the new ones and credits the artist on known ones. Returns how many were created. */
async function syncArtist(
  provider: MusicProvider,
  token: string,
  artist: { id: string; providerId: string; lastSyncedAt: Date | null },
  now: Date,
): Promise<number> {
  const p = provider.name;
  const maxPages = artist.lastSyncedAt ? 1 : provider.firstSyncMaxPages;
  const fetched = await provider.getArtistReleases(token, artist.providerId, maxPages === undefined ? {} : { maxPages });
  const releases = dedupeReleases(p, fetched);
  const keyOf = (title: string, type: string, date: Date) => `${normalizeTitle(title)}|${type}|${date.toISOString().slice(0, 10)}`;

  // Releases we already store: by id, and this artist's by title/type/date (a later "Clean" edition gets a new id).
  const existing = await prisma.release.findMany({
    where: { OR: [{ provider: p, providerId: { in: releases.map((r) => r.providerId) } }, { artists: { some: { artistId: artist.id } } }] },
    select: { id: true, provider: true, providerId: true, title: true, type: true, releaseDate: true },
  });
  const idByProviderId = new Map(existing.filter((r) => r.provider === p).map((r) => [r.providerId, r.id]));
  const idByKey = new Map(existing.map((r) => [keyOf(r.title, r.type, r.releaseDate), r.id]));

  const linkedIds = [...new Set(releases.flatMap((r) => r.artistProviderIds))];
  const known = await prisma.artist.findMany({ where: { provider: p, providerId: { in: linkedIds } }, select: { id: true, providerId: true } });
  const artistIdByProviderId = new Map(known.map((a) => [a.providerId, a.id]));

  let created = 0;
  for (const r of releases) {
    const kind = classifyRelease(p, r.rawType)!;
    const date = parseReleaseDate(r.releaseDate)!;
    const key = keyOf(r.title, kind, date.date);
    let releaseId = idByProviderId.get(r.providerId) ?? idByKey.get(key);
    if (!releaseId) {
      // createMany + skipDuplicates: a parallel sync may store the same release at the same moment.
      const res = await prisma.release.createMany({
        data: [
          {
            provider: p,
            providerId: r.providerId,
            title: r.title,
            type: kind,
            releaseDate: date.date,
            datePrecision: date.precision,
            coverUrl: r.coverUrl ?? null,
            url: r.url,
            totalTracks: r.totalTracks ?? null,
          },
        ],
        skipDuplicates: true,
      });
      created += res.count;
      releaseId = (await prisma.release.findUniqueOrThrow({
        where: { provider_providerId: { provider: p, providerId: r.providerId } },
        select: { id: true },
      })).id;
      idByProviderId.set(r.providerId, releaseId);
      idByKey.set(key, releaseId);
    }
    // Credit this artist (and any other known artist on it), also on releases stored earlier by someone else.
    const artistIds = new Set([artist.id, ...r.artistProviderIds.map((id) => artistIdByProviderId.get(id)).filter((x): x is string => !!x)]);
    await prisma.releaseArtist.createMany({
      data: [...artistIds].map((artistId) => ({ releaseId: releaseId!, artistId })),
      skipDuplicates: true,
    });
  }
  await prisma.artist.update({ where: { id: artist.id }, data: { lastSyncedAt: now } });
  return created;
}

const isAuthError = (err: unknown) => err instanceof ProviderHttpError && err.status === 401;
const isNotFound = (err: unknown) => err instanceof ProviderHttpError && err.status === 404;
/** fetchWithRetry already retried it: the provider is having trouble, not the request. */
const isServerError = (err: unknown) => err instanceof ProviderHttpError && err.status >= 500;
/** fetchWithRetry only lets a 429 through once waiting won't help (quota used up, or a long Retry-After). */
const isRateLimited = (err: unknown) => err instanceof ProviderHttpError && err.status === 429;

/** State shared by every user in one run (a syncAll, or a single syncUser). */
interface RunState {
  /** Providers that hit their rate limit during this run. */
  limited: Set<ProviderName>;
  /** Never-synced artists each provider may still fetch in this run (see MusicProvider.newArtistsPerRun). */
  newLeft: Map<ProviderName, number>;
  /** How long this run may wait for a remembered pause to end: the daily run waits, "Sync now" does not. */
  maxBlockWaitMs: number;
}

const newRunState = (maxBlockWaitMs = 0): RunState => ({ limited: new Set(), newLeft: new Map(), maxBlockWaitMs });

/** Remembers that the provider said stop, so no sync calls it before Retry-After has passed. */
async function recordBlock(p: ProviderName, err: ProviderHttpError, now: Date): Promise<Date> {
  const until = new Date(now.getTime() + (err.retryAfterS ?? DEFAULT_BLOCK_S) * 1000);
  const reason = err.message.slice(0, 500);
  await prisma.providerBlock.upsert({ where: { provider: p }, create: { provider: p, until, reason }, update: { until, reason } });
  return until;
}

async function syncAccount(
  userId: string,
  p: ProviderName,
  deps: Required<SyncDeps>,
  warnings: string[],
  state: RunState,
): Promise<number> {
  const { limited } = state;
  if (limited.has(p)) {
    warnings.push(`${p}: skipped, the rate limit was reached earlier in this sync`);
    return 0;
  }
  const block = await prisma.providerBlock.findUnique({ where: { provider: p } });
  const waitMs = block ? block.until.getTime() - deps.now().getTime() : 0;
  if (waitMs > 0 && waitMs <= state.maxBlockWaitMs) {
    console.log(`[sync] ${p} is paused until ${block!.until.toISOString()}; waiting ${Math.ceil(waitMs / 1000)}s`);
    await deps.sleep(waitMs);
  } else if (waitMs > 0) {
    warnings.push(`${p}: paused until ${block!.until.toISOString()} (rate limit)`);
    return 0;
  }
  /** Stops this provider for the run and remembers the block; logs once. */
  const hitLimit = async (err: ProviderHttpError, where: string) => {
    if (limited.has(p)) return;
    limited.add(p);
    const until = await recordBlock(p, err, deps.now());
    const msg = `${p} rate limit reached at ${where}, paused until ${until.toISOString()}: ${err.message}`;
    warnings.push(msg);
    console.warn(`[sync] ${msg}`);
  };
  const provider = deps.providerFor(p);
  let token = await deps.tokenFor(userId, p);
  let refreshed = false;
  const markReconnect = async (err: unknown): Promise<never> => {
    await prisma.account.updateMany({ where: { userId, providerId: p }, data: { needsReconnect: true } });
    throw new ReconnectRequiredError(userId, p, err);
  };
  /** After a 401, get the token once more (it may have expired mid-sync). False when nothing changed. */
  const refreshToken = async (): Promise<boolean> => {
    if (refreshed) return false;
    refreshed = true;
    const next = await deps.tokenFor(userId, p);
    const changed = next !== token;
    token = next;
    return changed;
  };

  let followed: NormalizedArtist[] | null;
  try {
    followed = await provider.getFollowedArtists(token);
  } catch (err) {
    if (isRateLimited(err)) {
      await hitLimit(err as ProviderHttpError, "followed artists");
      return 0;
    }
    if (isServerError(err)) {
      followed = null;
      const msg = `${p}: could not fetch followed artists, checked the stored ones instead: ${(err as Error).message}`;
      warnings.push(msg);
      console.warn(`[sync] ${msg}`);
    } else {
      if (!isAuthError(err)) throw err;
      if (!(await refreshToken())) return markReconnect(err);
      try {
        followed = await provider.getFollowedArtists(token);
      } catch (err2) {
        if (isAuthError(err2)) return markReconnect(err2);
        throw err2;
      }
    }
  }
  const now = deps.now();
  const storedFollows = () => prisma.artist.findMany({ where: { provider: p, followers: { some: { userId } } } });
  let artists;
  if (!followed) {
    artists = await storedFollows();
  } else {
    artists = await upsertArtists(p, followed);
    const held = await replaceFollows(userId, p, artists.map((a) => a.id), now);
    if (held) {
      // The kept follows still get their releases checked, like any other sync.
      warnings.push(held);
      console.warn(`[sync] ${held}`);
      artists = await storedFollows();
    }
  }

  const due = await dueArtists(artists, now);
  const never = artists.filter((a) => !a.lastSyncedAt);
  const budget = state.newLeft.get(p) ?? provider.newArtistsPerRun ?? Infinity;
  const taken = never.slice(0, budget);
  state.newLeft.set(p, budget - taken.length);
  // Known artists first: they cost a request or two each and carry this week's new releases.
  const stale = [...due, ...taken];
  let created = 0;
  let notTried = 0;
  const authFailed: typeof stale = [];
  const runArtist = async (artist: (typeof stale)[number]) => {
    // Once the provider says stop, every further request only burns more quota: leave the rest for the next sync.
    if (limited.has(p)) {
      notTried++;
      return;
    }
    try {
      const n = await syncArtist(provider, token, artist, now);
      created += n;
    } catch (err) {
      if (isAuthError(err)) authFailed.push(artist);
      else if (isNotFound(err)) {
        // Still followed, but gone from the provider's catalogue (removed, or not available in this country).
        // Not an error: mark it checked so it gets the quiet weekly check and is picked up again if it returns.
        console.log(`[sync] ${p} artist ${artist.providerId} (${artist.name}) not found at the provider; checking weekly`);
        await prisma.artist.update({ where: { id: artist.id }, data: { lastSyncedAt: now } });
      } else if (isRateLimited(err)) {
        notTried++;
        await hitLimit(err as ProviderHttpError, `artist ${artist.providerId} (${artist.name})`);
      } else {
        const msg = `${p} artist ${artist.providerId} (${artist.name}): ${(err as Error).message}`;
        warnings.push(msg);
        console.warn(`[sync] ${msg}`);
      }
    }
  };
  const concurrency = provider.artistConcurrency ?? ARTIST_CONCURRENCY;
  await pool(stale, concurrency, runArtist);
  if (authFailed.length && !limited.has(p)) {
    const retry = authFailed.splice(0);
    if (!(await refreshToken())) return markReconnect(new Error("401 from provider"));
    await pool(retry, concurrency, runArtist);
    if (authFailed.length) return markReconnect(new Error("401 from provider after a fresh token"));
  }
  if (notTried) warnings.push(`${p}: ${notTried} artist${notTried === 1 ? "" : "s"} left for the next sync (rate limit)`);
  const queued = never.length - taken.length;
  if (queued) {
    warnings.push(`${p}: ${queued} new artist${queued === 1 ? "" : "s"} queued for later syncs (at most ${provider.newArtistsPerRun} per sync)`);
  }
  return created;
}

function withDefaults(deps: SyncDeps = {}): Required<SyncDeps> {
  return {
    providerFor: deps.providerFor ?? getProvider,
    tokenFor: deps.tokenFor ?? getValidAccessToken,
    now: deps.now ?? (() => new Date()),
    sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  };
}

/**
 * Syncs every connected service of one user. Throws the first account error after trying all accounts, and
 * SyncInProgressError when a sync for this user is already running (a second "Sync now", or the daily run).
 */
export async function syncUser(userId: string, deps?: SyncDeps): Promise<{ newReleases: number }> {
  return syncUserWith(userId, withDefaults(deps), newRunState());
}

async function syncUserWith(userId: string, d: Required<SyncDeps>, state: RunState): Promise<{ newReleases: number }> {
  // Session-level advisory lock on its own connection: released when the sync ends or the process dies.
  const lock = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await lock.connect();
  try {
    const got = await lock.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1, hashtext($2)) AS ok", [USER_LOCK_NS, userId]);
    if (!got.rows[0].ok) throw new SyncInProgressError(userId);
    try {
      // With the lock held no other sync of this user runs: an unfinished run left over was cut off by a restart.
      await prisma.$executeRaw`
        UPDATE "SyncRun" SET "finishedAt" = "startedAt", error = 'Interrupted before it finished (the app restarted)'
        WHERE "userId" = ${userId} AND "finishedAt" IS NULL`;
      return await runSync(userId, d, state);
    } finally {
      await lock.query("SELECT pg_advisory_unlock($1, hashtext($2))", [USER_LOCK_NS, userId]);
    }
  } finally {
    await lock.end();
  }
}

async function runSync(userId: string, d: Required<SyncDeps>, state: RunState): Promise<{ newReleases: number }> {
  const run = await prisma.syncRun.create({ data: { userId } });
  const accounts = await prisma.account.findMany({
    where: { userId, providerId: { in: PROVIDERS }, needsReconnect: false },
    select: { providerId: true },
  });
  let newReleases = 0;
  const errors: unknown[] = [];
  const warnings: string[] = [];
  for (const { providerId } of accounts) {
    try {
      newReleases += await syncAccount(userId, providerId as ProviderName, d, warnings, state);
    } catch (err) {
      errors.push(err);
    }
  }
  await prisma.syncRun.update({
    where: { id: run.id },
    data: { finishedAt: new Date(), newReleases, error: [...errors.map((e) => (e as Error).message), ...warnings].join("; ").slice(0, 2000) || null },
  });
  if (errors.length) throw errors[0];
  return { newReleases };
}

/** Deletes artists nobody follows any more (their releases cascade). */
async function cleanupOrphans(): Promise<void> {
  // Rows younger than an hour may belong to a sync that is still running (first sync, "Sync now").
  const before = new Date(Date.now() - 60 * 60 * 1000);
  await prisma.artist.deleteMany({ where: { followers: { none: {} }, createdAt: { lt: before } } });
  await prisma.release.deleteMany({ where: { artists: { none: {} }, firstSeenAt: { lt: before } } });
}

export interface SyncAllResult {
  users: number;
  newReleases: number;
  failures: number;
  skipped: boolean;
}

/** Syncs all users. Only one run at a time across app and worker (Postgres advisory lock). */
export async function syncAll(deps?: SyncDeps): Promise<SyncAllResult> {
  const lock = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await lock.connect();
  try {
    const got = await lock.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [SYNC_LOCK_ID]);
    if (!got.rows[0].ok) {
      console.log("[sync] another sync is running; skipping");
      return { users: 0, newReleases: 0, failures: 0, skipped: true };
    }
    try {
      const users = await prisma.account.findMany({
        where: { providerId: { in: PROVIDERS }, needsReconnect: false },
        distinct: ["userId"],
        select: { userId: true },
      });
      let newReleases = 0;
      let failures = 0;
      const d = withDefaults(deps);
      const state = newRunState(MAX_BLOCK_WAIT_MS);
      for (const { userId } of users) {
        try {
          newReleases += (await syncUserWith(userId, d, state)).newReleases;
        } catch (err) {
          if (err instanceof SyncInProgressError) {
            console.log(`[sync] user ${userId} is already syncing; skipping`);
            continue;
          }
          failures++;
          console.warn(`[sync] user ${userId} failed: ${(err as Error).message}`);
        }
      }
      await cleanupOrphans();
      return { users: users.length, newReleases, failures, skipped: false };
    } finally {
      await lock.query("SELECT pg_advisory_unlock($1)", [SYNC_LOCK_ID]);
    }
  } finally {
    await lock.end();
  }
}
