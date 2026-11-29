# MusicReleases

A self-hosted site that shows the newest albums and singles from the artists you follow on **Spotify** or **TIDAL**, newest first, with albums and singles kept apart. A worker checks for new releases every day and sends a weekly email (through Resend, Mailgun or your own SMTP server).

Everything is configured in a web installer on first start. Only three secrets live in `.env`.

## What runs

| Container | What it does |
|---|---|
| `db` | PostgreSQL (always the newest, `postgres:alpine`) with its own volume, only reachable on the internal Docker network |
| `db-check` | Runs before `db` and stops it from starting an empty database after a new PostgreSQL major version (see [PostgreSQL versions](#postgresql-versions)) |
| `app` | The website, installer and Spotify/TIDAL sign-in (Next.js). Applies database migrations on start |
| `worker` | The daily release sync and the weekly email (same image, `node dist/worker.mjs`) |
| `cloudflared` | Cloudflare Tunnel: publishes `app` on your hostname over HTTPS without opening any port |
| `mailpit` | Dev only (`--profile dev`): catches outgoing mail at http://127.0.0.1:8025 |

## First run

### 1. Create the Cloudflare Tunnel

1. Cloudflare dashboard → **Zero Trust → Networks → Tunnels → Create a tunnel** → type **Cloudflared**, name it `music-releases`.
2. Copy the token from the `cloudflared ... run --token <TOKEN>` command shown. You do not need to install anything; the `cloudflared` container uses it.
3. Under **Public hostname** add `releases.<your-domain>` → service type **HTTP** → URL **`app:3000`** (the compose service name).

### 2. Configure and start

```bash
cp .env.example .env
```

Fill in `POSTGRES_PASSWORD` (letters and digits only, e.g. `openssl rand -hex 32`; characters such as / @ # % and the dollar sign break the database URL), `APP_SECRET` (`openssl rand -base64 48`) and `TUNNEL_TOKEN`, then:

```bash
docker compose up -d --build
```

### 3. Open the installer

Get the setup token from the app log:

```bash
docker compose logs app | grep -A1 "MusicReleases setup"
```

Open `https://releases.<your-domain>` from anywhere; it sends you to the installer. The installer is public until setup is finished, which is why it starts with this token (wrong tokens are rate limited). The steps:

1. **Setup token** from the log.
2. **Site**: the public URL (prefilled) and whether other people may sign up.
3. **Sign-in**: how people sign in — **Google** and/or a **6-digit code by email**. Google needs an OAuth client (see below) with redirect URI `https://releases.<your-domain>/api/auth/callback/google`.
4. **Music services**: Spotify and/or TIDAL client ID and secret. People connect these after signing in. The installer shows the exact redirect URIs to paste into the developer dashboards:
   - Spotify: `https://releases.<your-domain>/api/auth/callback/spotify`
   - TIDAL: `https://releases.<your-domain>/api/auth/callback/tidal`
5. **Mail**: Resend, Mailgun or custom SMTP. "Send test email" must succeed before you can continue. "Set up mail later" is only offered when email codes are off, since codes are sent by mail.
6. **Schedule**: daily sync time, weekly email day/time and timezone (defaults: 06:00 daily, Friday 18:00).
7. **Your account**: sign in with Google or an email code. That account becomes the admin and the installer is locked for good (`/install` returns 404). Then connect Spotify or TIDAL.

All of this can be changed later under **Admin → Settings**.

## Signing in

People sign in to MusicReleases with **Google** or a **code sent to their email**; Spotify and TIDAL are only connected afterwards, to read follows and releases. Admin → Settings refuses changes that would leave no working way to sign in.

**Google** — any Google account. In https://console.cloud.google.com/apis/credentials create an OAuth client of type *Web application* and add the redirect URI above as an authorized redirect URI.

**Email code** — needs working mail. Codes have 6 digits, expire after 10 minutes and allow 5 attempts. With sign-ups closed, addresses that don't belong to an account get no code.

**Upgrading an existing site:** sign-in defaults to email codes, so make sure mail works (Admin → Settings → Mail; settings for the removed Sender provider must be re-entered). Until a sign-in method works, existing users can still sign in with Spotify/TIDAL. Then review Admin → Settings → Sign-in.

**Existing users** (from before sign-in moved to Google/email) sign in with a code to the email their account already has; their followed artists and settings stay. Google works for them after that first code sign-in. Accounts whose email was never verified must reconnect Spotify/TIDAL once after that first sign-in. Accounts without a real email (TIDAL often hides it) can't receive a code: set one for them under **Admin → Users**.

## Suggestions

Signed-in people can send an **idea** or a **problem** from the *Suggestions* link in the header. They appear on **Admin → Suggestions** (an open count shows next to *Admin*), where you mark them done. When mail works, every admin also gets a short email per new suggestion; if mail fails, the suggestion is still saved. Each person can send at most 10 per hour.

## Music service apps

**Spotify** — needs a **Spotify Premium** account: since February 2026 Spotify only runs *Development Mode* apps while the app owner has Premium (if it lapses, sign-in and syncing stop until you resubscribe). https://developer.spotify.com/dashboard → Create app → Web API. Add the redirect URI above. In Development Mode up to **5 users** can connect, each added under **User Management** by their Spotify email; that is fine for personal or family use.

**TIDAL** — sign in to https://developer.tidal.com/dashboard with your TIDAL account → create an app, add the redirect URI above, and enable the `user.read` and `collection.read` scopes.

## Mail providers

- **Resend** (resend.com, the free plan is enough): API key from API Keys (a "Sending access" key is enough). The from address's domain must be verified under Domains; with a "Full access" key the test email also checks that for you.
- **Mailgun**: sending domain, API key and region (EU or US). The domain must be verified in Mailgun.
- **Custom SMTP**: host, port, encryption (STARTTLS 587 / TLS 465 / none) and optional username and password.

## How releases are handled

- Followed artists are read from your Spotify follows or your TIDAL collection.
- **Albums** = albums. **Singles** = singles and EPs. Compilations and "appears on" are left out.
- An artist followed by several people is stored and fetched once per day; unfollowing only removes your link.
- Explicit and clean editions, and the same release on both Spotify and TIDAL, are shown once.
- The weekly email lists releases dated in the past 7 days (day-exact dates only) and is skipped when there are none.

## Updating

Releases are published on the `main` branch. To update a running install:

1. Make a backup first (see [Backups](#backups)).
2. Get the new code:

   ```bash
   git pull origin main
   ```

3. Move the database if PostgreSQL has a new major version (does nothing otherwise, see [PostgreSQL versions](#postgresql-versions)):

   ```bash
   ./scripts/upgrade-db.sh
   ```

   Rebuild the image and restart the containers:

   ```bash
   docker compose up -d --build
   ```

   `app` and `worker` share one image, so this one build updates both. On start, `app` applies any new database migrations before serving the site, and `worker` waits until `app` is healthy. Your settings, accounts and releases stay in the `pgdata` volume.

4. Check that it came up:

   ```bash
   docker compose ps
   ```

   ```bash
   docker compose logs app --tail 50
   ```

5. Optionally remove the old, now unused image layers:

   ```bash
   docker image prune -f
   ```

If `.env.example` gained new variables in the release, copy them into your `.env` before step 3.

### Automatic updates (cron)

[`scripts/update.sh`](scripts/update.sh) does all of the above in one go and is made to run from cron:

- It does nothing when `origin/main` has no new commit and PostgreSQL has no new major version.
- It moves the database to a new PostgreSQL major version with `scripts/upgrade-db.sh` when one arrives.
- Before updating it writes a gzipped database backup to `backups/` and keeps the newest 14.
- It refuses to run when the checkout has local changes or another update is still running.
- It warns in the log about settings in `.env.example` that are missing from `.env`.
- It waits until the app is healthy (migrations done) and exits with an error if it isn't, so cron can mail you.

Run it once by hand to check it works:

```bash
./scripts/update.sh
```

Then add it to the crontab of a user that can run `docker` (`crontab -e`), for example daily at 04:30:

```cron
30 4 * * * /opt/music-releases/scripts/update.sh >> /opt/music-releases/update.log 2>&1
```

Replace `/opt/music-releases` with where you cloned the repository. `./scripts/update.sh --force` backs up and rebuilds even when there is nothing new. Optional environment variables: `UPDATE_BRANCH` (default `main`), `BACKUP_DIR` (default `backups/`), `KEEP_BACKUPS` (default `14`) and `HEALTH_TIMEOUT` in seconds (default `180`).

A failed build leaves the old version running. If the new version starts but is unhealthy, look at `docker compose logs app`; to go back, check out the previous commit, run `docker compose up -d --build`, and if needed restore the backup the script made:

```bash
gunzip -c backups/<file>.sql.gz | docker compose exec -T db psql -U music music
```

## PostgreSQL versions

`db` and `cloudflared` are deliberately not pinned: every `docker compose up` pulls the newest image. Minor PostgreSQL updates just work. A new **major** version (for example 17 → 19) cannot read the old data folder, so:

- `db-check` runs before `db`. When the data is still on an older major version it fails with a message, and `db`, `app` and `worker` do not start. You get an error, not an empty site.
- [`scripts/upgrade-db.sh`](scripts/upgrade-db.sh) moves the data. It stops `app` and `worker`, starts the old cluster with its own PostgreSQL version, dumps it to `backups/music-<date>-pg<old>.sql.gz`, and restores the dump into a new cluster in the same volume. It does nothing when no move is needed. `scripts/update.sh` runs it on every update, so with the cron job this happens on its own.
- The old cluster stays in the `pgdata` volume, untouched, and the dump stays in `backups/` until it is rotated out. To go back, set the `db` and `db-check` image to the old version (for example `postgres:19-alpine`) and run `docker compose up -d`. To go back to PostgreSQL 17, which stored its data differently, check out a commit from before this change instead. You can also restore the dump. The old data only takes disk space.

The first update after this change moves your data from PostgreSQL 17 (the old pinned version) this way. The update script already running on the server is still the old one, so that first cron run may stop with the `db-check` error. The next run, a day later, moves the data and starts everything. To do it right away instead, run `./scripts/update.sh` by hand after the first failure.

## Backups

```bash
docker compose exec db pg_dump -U music music > backup.sql
```

Keep `APP_SECRET` with the backup; settings and tokens are encrypted with it.

## Development

Requirements: Node 22+, Docker.

```bash
npm install
```

```bash
npm run test:db
```

```bash
npm test
```

`npm run test:db` starts a throwaway Postgres on `127.0.0.1:54329` for the tests. For the dev server, point `DATABASE_URL` in `.env` at a database, set `APP_SECRET`, run `npx prisma migrate deploy`, then `npm run dev` (website) and `npm run dev:worker` (scheduler). Note that Spotify only accepts `http://127.0.0.1:<port>` (not `localhost`) as a local redirect URI.

Git flow: `main` holds releases, `develop` integrates; work happens on `feature/*` branches.
