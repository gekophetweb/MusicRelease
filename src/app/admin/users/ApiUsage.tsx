import { prisma } from "@/lib/db";
import { getUsage } from "@/providers/usage";

/** Requests sent to Spotify and TIDAL per UTC day, plus any rate-limit pause in force. */
export async function ApiUsage({ timeZone }: { timeZone: string }) {
  const [days, blocks] = await Promise.all([getUsage(7), prisma.providerBlock.findMany({ where: { until: { gt: new Date() } } })]);
  const fmt = (d: Date) =>
    d.toLocaleString("en-GB", { timeZone, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const cell = (u: { requests: number; rateLimited: number }) => (
    <>
      {u.requests}
      {u.rateLimited > 0 && <span className="text-danger"> ({u.rateLimited} refused)</span>}
    </>
  );
  return (
    <section aria-labelledby="api-usage" className="space-y-3">
      <h2 id="api-usage" className="font-display text-xl font-semibold">
        Music service requests
      </h2>
      <p className="max-w-prose text-sm text-muted">
        Every request the app sent per day (UTC), retries included. &ldquo;Refused&rdquo; are 429 answers: rate limit or
        quota used up. Sign-in and token refreshes are not counted.
      </p>
      {blocks.map((b) => (
        <p key={b.provider} role="status" className="max-w-prose rounded-md border border-line px-4 py-3 text-sm text-danger">
          {b.provider === "spotify" ? "Spotify" : "TIDAL"} is paused until {fmt(b.until)} (it refused more requests).
        </p>
      ))}
      <table className="w-full max-w-md text-sm">
        <thead>
          <tr className="text-left text-muted">
            <th className="py-1 font-medium">Day</th>
            <th className="py-1 font-medium">Spotify</th>
            <th className="py-1 font-medium">TIDAL</th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {days.map((d) => (
            <tr key={d.day} className="border-t border-line">
              <td className="py-1">{d.day}</td>
              <td className="py-1">{cell(d.spotify)}</td>
              <td className="py-1">{cell(d.tidal)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
