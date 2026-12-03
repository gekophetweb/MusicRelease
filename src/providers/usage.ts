import { prisma } from "@/lib/db";
import type { ProviderName } from "@/providers/types";

/** The UTC calendar day of `at`, as YYYY-MM-DD. */
export const utcDay = (at: Date) => at.toISOString().slice(0, 10);

/**
 * Counts one API request to a provider (every attempt, retries included) for today's UTC day, and whether
 * it was refused with 429. Never throws: losing a count must not fail a sync.
 */
export async function recordRequest(provider: ProviderName, status: number, at = new Date()): Promise<void> {
  const limited = status === 429 ? 1 : 0;
  try {
    // One statement, so parallel requests never race on creating the day's row.
    await prisma.$executeRaw`
      INSERT INTO "ProviderUsage" (provider, day, requests, "rateLimited")
      VALUES (${provider}::"Provider", ${utcDay(at)}::date, 1, ${limited})
      ON CONFLICT (provider, day) DO UPDATE
      SET requests = "ProviderUsage".requests + 1, "rateLimited" = "ProviderUsage"."rateLimited" + ${limited}`;
  } catch (err) {
    console.warn(`[usage] could not count a ${provider} request: ${(err as Error).message}`);
  }
}

export interface UsageDay {
  day: string;
  spotify: { requests: number; rateLimited: number };
  tidal: { requests: number; rateLimited: number };
}

/** Requests per provider for the last `days` UTC days, newest first; days without requests show zeros. */
export async function getUsage(days = 7, now = new Date()): Promise<UsageDay[]> {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1)));
  const rows = await prisma.providerUsage.findMany({ where: { day: { gte: from } } });
  return Array.from({ length: days }, (_, i) => {
    const day = utcDay(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i)));
    const pick = (p: ProviderName) => {
      const r = rows.find((x) => x.provider === p && utcDay(x.day) === day);
      return { requests: r?.requests ?? 0, rateLimited: r?.rateLimited ?? 0 };
    };
    return { day, spotify: pick("spotify"), tidal: pick("tidal") };
  });
}
