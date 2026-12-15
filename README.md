# Ryoku telemetry

A public, first-party counter for new installations and individually approved
failure summaries. Anyone can read [the published totals](https://ryoku.dev/api/telemetry).
An empty object means no category has reached the publication threshold yet.

## Two separate choices

**Share install counts** is off by default. The same switch appears in
Ryoku Settings under **System → About → Privacy** and in Ryostore under
**Settings → Privacy**. Turning it on starts an empty local log. There is
no inventory upload, first-launch check-in, or count of software already
installed. While sharing is off, the Store does not sync counts.

**Share summary** applies only to the failure on screen, even if install
sharing is enabled. A supported crash can trigger a local notification.
Review it there or in Ryoku Settings under **System → About → Privacy**.
Dismissing it sends nothing. The most recent component and reason stay in
a private local file until replaced, successfully shared or found older
than 24 hours on review.

Review shows the exact JSON. Sharing sends it once, immediately, with no
background retry. For example, a Ryoni segmentation fault would look like

```json
{"item":"failures/ryoni/segfault","event":"26fc8427cc9e04dd257e63c6116db7d1"}
```

The counter can help maintainers see recurring types of failure. There is
no transcript, stack trace, dump, command line, or way to reply to a report.
**Open GitHub issue** opens the project's public issue form instead. It
does not submit the summary or attach anything. Choose what to post under
your GitHub account. Review text and screenshots for secrets before posting.

## What the totals mean

- `apps/ryoni` counts reports of successful new installs. It cannot count
  distinct people or active users. A reinstall after removal can count again.
- `failures/ryoni/segfault` counts separately approved summaries. It cannot
  measure a crash rate because participation and coverage differ.
- Supported paths include eligible official app installs through Ryoku
  Settings and Ryostore, plus whole subshells, rices, Fastfetch styles and
  lockscreens through Ryostore and the desktop Store CLI. Updates, individual
  parts, custom sources, repairs, migrations and old receipts are excluded.
- [Product IDs](products.json) define which reports the API accepts.
  An entry does not imply that an independent package manager, mobile app,
  installer or distribution reports it. Shell supervision can detect its own
  failures. Detection for other programs depends on live systemd events
  available to the current user. No historic journal is scanned.

## How install reporting works

Use **View log** to see pending, sent or rejected reports. The private
JSON log lives at `$XDG_STATE_HOME/ryoku/store/install-counts/log.json`
(usually `~/.local/state/ryoku/store/install-counts/log.json`). The local
times and delivery state are for your inspection. Only the two fields
inside a pending report go into its HTTPS request body, for example

```json
{"item":"subshells/iris","event":"d12289229a4343de85cc38ae77df3534"}
```

The second value is a fresh random retry code per installation. Requests
use a fixed path and user agent. The client sends no account, device ID,
file paths, installation times, version, desktop settings or list of other
items. It refuses redirects. The report log stays on your computer. Never
attach it to a public issue.

- The installers only write locally. Each report waits a random one to six
  hours. The app tries at most one due report when open and every 15 minutes
  thereafter. A closed app waits until the next launch. No extra daemon runs.
- The Store keeps at most 128 entries. It drops entries at seven days on the
  next recording or sync. A transient error retries with the same code.
  Busy storage, outages and offline use can leave some installs uncounted.
- Turning sharing off stops future delivery and deletes the local reporting log,
  preference marker and cached totals. In-flight reports can still arrive. Reports already received have contributed to a combined count and cannot be withdrawn
  individually. Turning it back on starts with an empty log.
- While enabled the app reads the same public totals as everyone else, without
  sending a list of viewed items. It reuses a good response for 12 hours.

## What the service keeps

The dedicated [Worker](worker.mjs) accepts a POST of at most 256 bytes and
validates both fields against a fixed format and official item list. Its
scheduled task refreshes that list from public registries on both release
channels. Browser credentials and extra fields are rejected. The Worker
uses no analytics SDK, sign-in, shared client secret or GitHub write access.

Cloudflare handles the connection and sees network details such as the IP
address. The Worker derives a rate-limit key that changes each minute.
Worker request logging is disabled in the deployment configuration. The
[database](schema.sql) holds public catalogue IDs, a cumulative integer per
item and a separate table of one-way retry digests with the UTC day. There is
no IP column or link between the retry table and item totals. The scheduled
task removes digests after seven to eight days. The hosting provider's
[recovery window](https://developers.cloudflare.com/d1/platform/limits/)
also applies to database backups.

A GET returns counts rounded down to groups of five. Counts under five are
omitted. Rate limits reduce repeated submissions but a public, account-free
counter can still be manipulated. These figures are unsuitable for payouts
or ranking creators.

## Audit and run

- [Consent, log, transport and review](https://github.com/Ryoku-dev/ryostore-app/tree/unstable-dev/internal/installcounts)
- [Review dialog](https://github.com/Ryoku-dev/ryostore-app/blob/unstable-dev/cmd/ryostore-content/telemetry.go)
- [Store CLI](https://github.com/Ryoku-dev/ryoku/blob/unstable-dev/ryoku/apps/ryostore/backend/install_counts.go)
- [Crash detection](https://github.com/Ryoku-dev/ryoku/blob/unstable-dev/ryoku/shell/ipc/crash_offers.go)

Run `node --test worker.test.mjs` with Node 24 or newer. The tests use
in-memory SQLite and simulated requests. Never post test events to the live API.

For an additional Ryoku installer, check `ryostore-content telemetry status`
as the installing user before the operation. Only if it returns `on` and a
verified new install transitions from absent to present should the installer
invoke `ryostore-content telemetry record apps/ryoni` with its own listed ID.
The helper rechecks consent and only queues locally. A missing helper should
never block installation. Keep launch, startup and update paths free of reports.

To host a separate instance, copy `wrangler.example.jsonc` to the ignored
`wrangler.jsonc` in this directory. Choose your own route and service name,
create a dedicated D1 database, set its binding ID and select unused rate
limit namespaces. Change the fixed endpoint in both the Worker and client.
Apply `schema.sql` with Wrangler and deploy from this directory. Verify with
a GET. Use the local tests for simulated installs to keep live totals clean.
