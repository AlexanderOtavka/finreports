# finreports

Interactive, phone-first reports on top of your transaction ledger, with quick recategorizing,
merchant rules, and an append-only log of every categorization decision, ready to export as
training data for a smarter rules engine. It works with [Firefly III](https://www.firefly-iii.org/)
today, behind a backend interface small enough to swap for another ledger.

```
Plaid / SimpleFIN / …  →  Firefly (ledger)  ⇄  backend adapter  ⇄  finreports + PostgreSQL  →  PWA at /reports/
```

Tap a slice of the spending donut to drill into its subcategories, then a subcategory for its
merchants. The monthly report stacks each month's bar by category and drills the same way:
tap a category under the chart to stack the bars by its subcategories over the same months
(groceries against restaurants), then a subcategory for its merchants. Tap a month to open the
donut for just that month, at the same drill path. This month's bar is only so far, so a dashed outline on top of it shows where it is
headed: what is spent so far, plus what the twelve months before spent, on average, after this
day of the month. The rent paid on the 1st is not projected again, and a big week does not
set the pace for the rest of the month. Its ranges are whole months (3M instead of 90 days). The transactions behind the selection scroll below the chart. Tap
one to recategorize it, or to "always categorize" that merchant: a rule, previewed against
past transactions and optionally applied to them.

**Search** (the button next to the ranges and accounts, which opens into a box in its place)
narrows the chart and the transactions together, right in the browser: every word has to
match some field (merchant, date as `2026-09-14`, `9/14`, `Sep 14` or `Monday`, category,
amount, the bank's raw description, account, notes, tags, website), so `trader sep` is
Trader Joe's in September. `"Quoted words"` stay together, and a number is a whole number
(`20` is the 20th or $20, not 2025). `>$20`, `<=5`, `=96.40`, `!=20` (or `≥`, `≤`, `≠`)
compare the amount, in or out alike, so `coffee >5` is the coffees over $5. The donut or the
bars, the ranked rows, the recurring charges and the list are then all of the matches, within
the range, the accounts and the drill path, which a search keeps (it says which), and
which still drill. Where a search leaves the drill level empty, the chart says so and offers
the top level or no search; the path is not changed under you. The monthly report projects
this month from the matches only, and only when they come up in at least 3 of the months
before, so `blue bottle` projects and `trader sep` does not. The search stays at the top with
the other filters as the page scrolls, says how many of the selection's transactions match, and its × clears
it in one tap. It is in the URL (`q=`) and, like the account filter, sticks through report
tabs, ranges, drills and the back button. Matches are highlighted; a word found only in a field
the list does not show (a note, a tag) brings that field up under the row. The list's header adds up what it lists, all
of it or the matches: the net, then money in − money out when there is some of each, so a
search for a card shows its refunds next to its charges.

A transaction opens a sheet that reads first and edits second: the merchant, the amount, the
category as a pill in its chart color, and the date; then the account, the bank's statement,
Plaid's website and place for the merchant (the street and the city, "Broadway, NYC", linked to
the map), the ledger's notes and tags, and a switch to hide it as a gift. The merchant's name
and the category pill are the edit buttons: the name turns into a text field in place, with
the keyboard up and the merchants it looks like below; the pill opens the category's page, its
suggestions first and every category after, narrowed as you type in its search. A search that names no
category offers to add it, under the top-level categories it found ("Pet" in Shopping) or
anywhere else, as a subcategory or a top-level category of its own (spending, income or
transfer); "New category or subcategory" at the foot of the list does the same. The new
category is picked at once, here and in a rule's sheet alike. Its Edit renames or deletes a category instead
of picking it. A rename keeps the category's id, so its rules and transactions stay with it;
what a person or a rule filed there is written to the ledger again under the new name, and the
old name keeps mapping to it (the ledger, or its own rules, may still use it), so it never comes
back as a new category. Deleting one (a top-level one takes its subcategories with it) asks
where what is in it goes: another category, or nowhere (uncategorized). Its transactions move
there, its rules set that one instead (one that only set it, with nowhere to go, is deleted), and
from then on what Plaid or the ledger would have put in it goes there too. The delete is one
decision in the log (`category_delete`); the transactions follow it when projected. Once something changed, "Apply to" offers
this one, every one from the merchant, or every one with the same statement (a rule, with how
many past ones it would change), and the save button says what it does. "Filter to merchant"
narrows the chart and the list to that merchant, in place (a search for it), and "Look up" searches the web for it
(DuckDuckGo), for the merchants nobody recognizes.

The **Rules** tab fills in what imported history lacks. A bank's CSV statement, imported
into the ledger, has only a raw description: no merchant and no category, so neither the
reports nor the merchant rules can place it. The tab lists the transactions missing a merchant,
a category, or both, grouped by description (`TRADER JOE'S #558` and `#561` are one group),
with how many, how much and when, and how many are grouped and how many are left over. Each
group comes with the merchants it looks like: merchants whose transactions have both a
merchant and a category, and whose own (Plaid) descriptions resemble the group's, with a
confidence and the evidence (their descriptions, a few of their transactions). Tap a group for
its proposed rule, in the same sheet a transaction opens: the description → that merchant and
that category, both editable, with what it would change. Saved, it fills in the past transactions and every new one that matches,
and writes the merchant and the category back to the ledger.

Every report counts all accounts until you check only some of them (the button at the right of the
filters), to see one credit card's spending or leave one out. The choice is kept in the URL
(`accounts=…`) and sticks through report tabs, ranges, drill-downs and the back button; only
loading a URL without it shows all accounts again.

A slim top bar (the name, links to other apps, log out) is the top of the page and scrolls away
with it; the tabs and the filters stay at the top of the screen. The filters are one line, on a
phone too: the range as a segmented control (on a phone, the last 30 days and the last year,
with a calendar menu for the report's other ranges and custom dates; wider, every range, and
the calendar for custom dates; closed, the calendar still names what it holds, "90D" or
"Nov 21 – Dec 20"), then the accounts and the search at the right edge, which are icons on a phone and open into the account list and the search box. The tabs (Categories, Monthly, Rules) are an icon over a short name. On a phone they sit
under the top bar in the browser, where Safari's address bar already floats at the bottom,
and float at the bottom of the screen in frosted glass once the app is added to the Home
Screen. From 768px wide (an iPad) they are a rail down the left side, and from 1200px a
sidebar with the name beside its icon.

A category keeps its color in every chart, range and drill level: the eight biggest
top-level categories of all time take the eight palette hues, in order (the smaller ones are
gray and fold into "Other"). Subcategories and merchants are shades of their category's hue.
The biggest one wears the hue itself, and the rest alternate lighter and darker so that
neighboring slices stand apart.

The chart and the list are computed from scratch from the report, range, accounts and drill
path, every time any of them changes: the same view always looks the same, however you got
there.

## Quick start

With [Nix](https://nixos.org/download) and flakes:

```bash
nix flake check               # build, typecheck, unit tests, and a headless-browser smoke test
nix develop -c npm ci         # then see "Development" below
```

Run the image against your own PostgreSQL and Firefly:

```bash
docker run -p 8080:8080 \
  -e DATABASE_URL=postgresql://finreports:…@db:5432/finreports \
  -e FIREFLY_INTERNAL_URL=http://firefly:8080 -e FIREFLY_TOKEN=… \
  -e PUBLIC_ORIGIN=https://firefly.example.com \
  -e OAUTH_CLIENT_ID=… -e OAUTH_CLIENT_SECRET=… -e ALLOWED_EMAILS=you@example.com \
  ghcr.io/alexanderotavka/finreports:latest
```

finreports serves everything under `/reports` and logs in through Firefly's OAuth, so it is
meant to share Firefly's origin behind a reverse proxy that routes `/reports/` to it. Create
a confidential OAuth client in Firefly (Options → Profile → OAuth) with the redirect URL
`<PUBLIC_ORIGIN>/reports/auth/callback`, and a personal access token for the sync.

**[Deploying with Firefly III and a Plaid connector](docs/deploy.md)** is a full recipe:
Firefly, PostgreSQL, the [Plaid connector](https://github.com/AlexanderOtavka/firefly-plaid-connector-2)
and its Bank links dashboard, and finreports on one origin in Kubernetes, with step-by-step
OAuth setup in Firefly and Plaid and what to check when login fails.

## How it works

- **Backend adapters** (`src/server/adapters/`) are the only code that knows which ledger holds
  the transactions. `firefly` uses Firefly III's REST API (never its tables); `sample` serves a
  generated dataset. Writing a new backend means implementing `BackendAdapter`
  (`adapters/types.ts`): list accounts and categories, list transactions changed since a
  cursor, set a transaction's category, and set its merchant (Firefly's payee: the
  destination account of a withdrawal, the source of a deposit).
- **Database** (`migrations/`, plain SQL, applied at startup):
  - Categories, merchants and gifts are a **projection** of two inputs, each with one writer
    (see [docs/event-sourced-categories.md](docs/event-sourced-categories.md)): the imports
    (`txn_import`, written only by sync: what the backend reports) and the decision log
    (`decision_event`, appended by every decision, here or in the backend). The materializer
    (`src/server/projection/`) is the only writer of what is derived from them: `txn_derived`,
    `category` and `category_alias`.
  - `txn`: a view of each import with what was derived from it, one row per split, with the
    category's **provenance**: `plaid` (the importer's guess from Plaid), `backend` (someone
    or something in the ledger chose it), `rule:<id>` or `manual`, null when there is no
    category (also when the ledger's maps to none of ours). Also the
    merchant's website and location (the Plaid connector writes Plaid's into Firefly's
    external URL and latitude/longitude), and the ledger's notes and tags. The merchant has a
    provenance too: the backend's (`backend_merchant`, null when it has none, as for a CSV
    import's "(no name)" payee) or one a rule filled in (`rule:<id>`).
  - `category`: the tree (two levels), seeded from Plaid's primary/detailed taxonomy. Firefly's
    categories are flat, so the tree lives here; top-level names are the names the Plaid
    connector writes, so Firefly's categories map back by name.
  - `rule` + `rule_version`: rules as JSON (`src/shared/rules.ts`), every version kept (and in
    the log, which the projection reads).
  - `decision_event`: append-only (triggers refuse UPDATE, DELETE and TRUNCATE). Every pick,
    rename, gift, rule change, backfill and category change made here, every category or
    merchant change made in the backend (dated when the backend says it was made), and the
    system's own entries (`system:*`: the seeded taxonomy, categories made for names the
    backend invented, migration 014's snapshot of the state before it). The export
    (`/api/decision-events.jsonl`) leaves the system's out.
  - `report_txn`: the transactions with their category's place in the tree and their
    spending, for the server's own queries (the reports compute the same in the browser).
- **Sync loop** (`src/server/sync.ts`): every `SYNC_INTERVAL_SECONDS`, pull changes through
  the adapter into `txn_import`, and log a category or merchant changed in the backend (but not
  the echo of our own write) as a decision. Once that commits, the materializer projects what
  changed, and the reconciler writes locally decided merchants and categories back through the
  adapter: whatever the projection says that the backend does not have
  (`category_writeback_pending`, `merchant_writeback_pending`). Each write is recorded first
  (`writeback`), so that sync knows it when it comes back; a failed one stays pending and is
  retried. A full listing every `FULL_SYNC_INTERVAL_HOURS` notices deletions.
- **Materializer** (`src/server/projection/materialize.ts`): every writer brings the projection
  up to date once it commits, re-projecting only what changed, and a listener does the same for
  what another replica commits (`LISTEN finreports_projection`). `GET /api/status` says how its
  runs went.
- **Web app** (`src/web/`): Vite + React + ECharts, built into `dist/web` and served by the
  same Fastify server under `/reports/`. It loads every transaction once (`/api/transactions`,
  gzipped) and runs the reports itself, so a new report, range, set of accounts or drill path
  recomputes the chart and the list from scratch, with no request. Installable as a PWA. Its look follows the
  transaction sheet's category picker, in the spirit of Linear and Firefly III's newer layout:
  a quiet neutral page, rounded cards with hairline edges, segmented controls and pills.
- **Offline**: a service worker (`src/sw/sw.ts`, built to `/reports/sw.js` with the list of
  the build's files) serves the app's files from a cache, and the page keeps the last data the
  server sent in IndexedDB (`src/web/store.ts`). So the app opens at once from that copy, and
  opens with no network at all, then refreshes from the server in the background, again when
  the network comes back, and when it comes back to the front five minutes or more later. While
  the copy on screen is not the server's latest, the top bar says so: "Updating…", "Offline"
  or "Not updated" with the time of the copy (tap to try again); once the session is over, the
  copy stays on screen and the button at the end of the bar turns into "Log in", with an
  orange dot. Recategorizing needs the server. When a new build has been downloaded (the app
  looks for one on every launch and whenever it comes back to the front), a banner offers to
  reload into it; otherwise the next launch opens it. The copy stays on the device
  when a session times out; the "Log out" button at the end of the top bar ends the session
  and removes it (offline, it removes the copy, and the session ends on its own once idle).

## Categories, rules and provenance

- Tapping a transaction opens its sheet (`src/web/components/RuleSheet.tsx`), the same one a
  rules builder group opens, top to bottom: the merchants it looks like (only when it is
  missing a merchant or a category), the merchant's name (rename it), the category
  (suggestions: what this merchant's other transactions are filed under, Plaid's own guess,
  recently chosen categories; then search, or browse the whole tree), and "Do this for every
  transaction like it". Saving makes what you changed `manual`.
- "Do this for every transaction like it" creates a rule for the same merchant
  (`{"when": {"merchant": {"equals": "<merchant key>"}}, "then": {"categoryId": "…"}}`) or the
  same description (`descriptionKey`, below) that sets the category and, if you renamed it, the
  merchant. The sheet says what the rule does, previews how many past transactions it would
  change and, if asked, applies it to them (`rule_backfill`). The same predicate again edits
  that rule (a new version).
- The merchant key is the backend's cleaned merchant name, or the raw description stripped of
  processor prefixes, store numbers and city (`src/shared/merchant.ts`), so that
  `SQ *SUDS WASH AND FOLD 8832 BROOKLYN NY` and `… 1041 …` are one merchant.
- Rules never change a `manual` category, and leave a `backend` one alone; an explicit
  backfill, which a person asks for, does not (unless the backend's change is newer: the
  newest decision wins). The newest matching rule wins. A rule applies to a transaction as it
  stood when the transaction's rule inputs last changed (it was imported, or its description,
  amount, account, date, type, merchant or backend category changed): saving or editing a rule
  reaches older transactions only by a backfill.
- Rules are data, so richer predicates are added in `src/shared/rules.ts` (schema + evaluator):
  `merchant`, `description`, `descriptionKey`, `account` (`equals`/`contains`), `amount`
  (`min`/`max`), `date` (`from`/`to`, inclusive), and `all`/`any`/`not`. Schema 1 rules set a category
  (`"then": {"categoryId": …}`); schema 2 rules set a category, a merchant, or both
  (`"then": {"merchant": "Trader Joe's", "categoryId": …}`).
- The rules builder's rules are schema 2:
  `{"schema": 2, "when": {"descriptionKey": {"equals": "trader joes"}}, "then": {"merchant": "Trader Joe's", "categoryId": "food-and-drink.groceries"}}`.
  A description key is the cleaned description without the words that carry a number (store
  numbers, references), so the grouping and the rule agree, and it does not depend on the
  merchant, so the rule still matches once it has filled the merchant in.
- Merchants have provenance like categories: the backend's import (`backend`), changed in the
  backend afterwards (`edited`), `manual`, or `rule:<id>`. Rules never change a `manual`
  merchant, nor a transfer's (it has none); after a sync they also leave `edited` ones alone,
  and an explicit backfill does not. A rule that sets a merchant matches the transaction as the
  backend has it, so renaming it does not change what the rule matches.
- Merchants come first: the newest matching rule that sets a merchant sets it, then the newest
  matching rule that sets a category (looking at the merchant just set) sets that, so "Trader
  Joe's → Groceries" also reaches the imported Trader Joe's statements once a rule has named
  them. A merchant set here is written back to the backend (retried like a category); one
  changed in the backend after it is that person's choice (`edited`): the newest wins.
- The Rules tab is one page: what still needs a rule (the rules builder's groups) on top, and
  the rules there are below, newest first (`GET /api/rules`), each with what it matches, what
  it sets, and how many transactions have their merchant or category from it now. One row of
  filters, held under the tabs: All, No merchant, No category, Rules, and a search that works
  like the transactions' (terms, "quoted phrases", highlights) over both lists at once: a
  group's descriptions, accounts and look-alike merchants, a rule's match, what it sets, and
  the descriptions of the transactions it has set. Tapping a rule opens the
  same sheet: change the merchant and the category it sets (`PUT /api/rules/:id`, a new
  version, with a preview and an optional backfill), see the transactions it has set, or delete
  it (what it set stays). Its match stays as it is. A rule made from a group flies down into
  the rules. `GET /api/rules/:id/transactions` lists what a rule has set, for other clients;
  the app works that out from the transactions it already has.
- **Gifts** keep where something was bought out of sight, on the honor system (a shared login
  is the usual case, so there is no per-person access). A gift still counts in every report,
  with its date, amount, account and category, but the lists show "Merchant hidden" and a
  **Gift** marker, the charts fold every gift into one "Gift" merchant, and search never
  matches its merchant, description or details (`src/shared/gift.ts`, `TxnSearch`). Opening it
  shows everything, marked as a gift. Gifts stay out of the rules builder's groups and
  look-alikes.
  - **Gift rules** mark a purchase ahead of time: "Gift rule" on the Rules tab takes a few
    dates and, optionally, what the merchant or description contains
    (`{"schema": 2, "when": {"all": [{"date": {"from": "2026-11-01", "to": "2026-11-15"}}, {"any": [{"merchant": {"contains": "etsy"}}, {"description": {"contains": "etsy"}}]}]}, "then": {"gift": true}}`).
    It marks what is already in and, as they sync, the purchases that come in (never a transfer).
    The Rules tab lists it only as "Gift rule" with its dates and whether it is active; what it
    matches, its name and what it marked are in its sheet. Moving its dates unmarks what it no
    longer matches; deleting it leaves its gifts as gifts.
  - The **Gift** switch in a transaction's sheet marks it, or unmarks it, by hand (`manual`, or `manual:off`):
    the gift rules leave it as it is from then on. A posted transaction keeps the mark of its
    pending one. The log records `gift` and `ungift` events. Nothing about gifts goes to the
    backend.
- Changes are shown at once and saved behind the screen (`src/web/ledger.ts`): the app keeps
  what the server last said and the changes still on their way, and shows the one with the
  other on top. The changes go to the server one at a time, in order (a rule made a moment ago
  gets a temporary id until the server numbers it). One the server refuses is dropped, which
  undoes it on screen, with a message. Once the queue is empty, a quiet refresh swaps what the
  app guessed (which transactions a rule reaches, which groups it fills) for the server's own
  answers.

## The decision log

Every manual recategorization or rename and every rule create/update/delete/backfill appends
one `decision_event` row: timestamp, actor (the Firefly login email), action, a full snapshot
of the transaction as it was (merchant, description, amount, account, date, Plaid categories,
prior category and its provenance), old → new category and provenance, old → new merchant
when someone renamed it (action `rename`, when that was all) or a rule that sets one is
involved, the rule definition and version if any, and the UI context (report, drill path, date
range, or the surface, `rules-builder`). Events written since merchants can be set say
`schemaVersion: 2`. Since `schemaVersion: 3`, a snapshot's `giftSource` (null, `manual`,
`manual:off` or `rule:<id>`) replaces `gift` + `giftProvenance` (a schema 2 `manual` reads as
`manual:off` when `gift` is false), and no category's provenance is null rather than `none`.
Export it as JSON lines:

```bash
curl -b "REPORTSSESSION=…" https://firefly.example.com/reports/api/decision-events.jsonl
curl … '/reports/api/decision-events.jsonl?after=1234'   # only events after id 1234
```

## Adding a report

Reports are code: one file per report in `src/reports/`, run in the browser over every
transaction (`src/reports/run.ts`).

1. Copy `src/reports/monthly-trend.ts` to `src/reports/<your-report>.ts`.
2. Fill in the `ReportDefinition` (`src/reports/types.ts`):
   - `baseFilter(txn)`: whether the report counts a transaction at all.
   - `levels`: one entry per drill level. `key(txn)` is the key a transaction files under at
     this level (a tap on that key narrows to the transactions with it); `rows(txns)` returns
     the level's rows of `key`, `label`, `value` from the transactions in the range, the
     accounts and under the keys tapped above. `sumRows(txns, key, label)` sums the spending
     per key.
   - `chart(data, theme, selectedKey)`: the whole ECharts option, from scratch; nothing of
     the last one stays. Give each series an `id`: a series with the same id as one on screen
     animates to its new values. Give each datum a `key`, so a tap drills (or, on the last
     level, selects). On a column chart, give the category axis entries a `key` instead
     (`{ value: "Sep", key: "2026-09" }`) and a tap anywhere in the column counts. Colors:
     `theme.categoryColor(topId)` for top-level categories (null for the small ones: use
     `theme.other`), `theme.shadeOf(base, index)` for rows inside one, and
     `theme.colorFor(index)` for anything else. Return the same color from `rowColor` so the
     list under the chart matches.
   - Optional: `link(key, ctx)` makes a tap open another report, range and drill path instead
     of drilling. `listRows(data)` lists other rows under the chart (a stacked chart lists its
     series, as its legend).
3. Add it to `REPORTS` in `src/reports/index.ts`.

A report's transactions (`ReportTxn`) are the list's transactions (`TxnDto`: `id, date,
amount` (signed, negative is money out), `merchant, merchantKey, accountId, categoryId`, …)
plus `spend` (money out as a positive number, refunds negative, zero for transfers and
income), `topId, topName, leafId, leafName, kind`. The breadcrumb, the transaction list under
the chart, and the recategorize sheet come with every report; nothing else needs touching.

## Configuration

All by environment. `X_FILE` variants read the value from a file (for mounted secrets, under
e.g. a mounted Kubernetes Secret).

| Variable | Default | |
|---|---|---|
| `PORT`, `HOST` | `8080`, `0.0.0.0` | Everything is under `/reports`; health at `/reports/-/healthz`. |
| `BACKEND` | `firefly` | `firefly` or `sample`. |
| `DATABASE_URL` or `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`/`PGPASSWORD_FILE` | | PostgreSQL; the schema is migrated at startup. |
| `FIREFLY_INTERNAL_URL` | `http://firefly.firefly.svc.cluster.local` | Firefly's API, the OAuth code exchange, and the user lookup. |
| `FIREFLY_TOKEN` / `FIREFLY_TOKEN_FILE` | | Personal access token; required with `BACKEND=firefly`. |
| `FIREFLY_INITIAL_SYNC_DAYS` | `730` | How far back a full sync lists. |
| `PUBLIC_ORIGIN` | | The origin the browser uses, e.g. `https://firefly.example.com`; the OAuth redirect is `<origin>/reports/auth/callback`. Required unless the dev bypass is on. |
| `FIREFLY_PUBLIC_URL` | `PUBLIC_ORIGIN` | Where the browser authorizes (`/oauth/authorize`). |
| `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET` / `_FILE` | | The confidential Firefly OAuth client. Required unless the dev bypass is on. |
| `ALLOWED_EMAILS` | | Comma-separated Firefly login emails allowed in (as owner, unblocked). Required. |
| `ALLOWED_HOSTS` | host of `PUBLIC_ORIGIN` | Other Host headers get 421 (health is exempt). |
| `SESSION_IDLE_MINUTES`, `SESSION_ABSOLUTE_HOURS` | `30`, `8` | Session cookie `REPORTSSESSION`, `Path=/reports; Secure; HttpOnly; SameSite=Lax`. |
| `SYNC_INTERVAL_SECONDS`, `FULL_SYNC_INTERVAL_HOURS`, `SYNC_ENABLED` | `300`, `24`, `true` | |
| `NAV_LINKS` | none | Links to other apps in the top bar, as JSON: `[{"label": "Ledger", "url": "/"}, {"label": "Bank sync", "url": "https://bank-sync.example.com", "newTab": true}]`. A URL is `http(s)://…` or a path on this origin; `newTab` is optional. |
| `GEOCODER_URL`, `GEOCODER_USER_AGENT` | `https://nominatim.openstreetmap.org` (`off` with `BACKEND=sample`), `finreports (self-hosted personal finance reports)` | Where a purchase happened, in words ("Broadway, NYC"), for transactions with a location: a [Nominatim](https://nominatim.org/) server, asked from the server at most once a second, once per spot (coordinates rounded to ~11 m), and kept in the `place` table. Only the coordinates are sent. `off` turns it off; the sheet then links the map. OpenStreetMap's server asks for a User-Agent that identifies the app ([usage policy](https://operations.osmfoundation.org/policies/nominatim/)). |
| `SAMPLE_SEED`, `SAMPLE_END_DATE` | `235`, today | The sample dataset. |
| `DEV_AUTH_BYPASS` | unset | See below. |
| `LOG_LEVEL` | `info` | |

### Dev-only auth bypass

`DEV_AUTH_BYPASS=i-understand-this-disables-login` logs every request in as `dev@localhost`
and accepts `localhost` as a host. It exists for local development and the smoke tests, and
the service refuses to start with it when `BACKEND=firefly`, when `NODE_ENV=production` (the
image sets that), or when it has any other value. The UI shows a "dev" ribbon in the top-left corner while it is on.

## Login and security

Firefly OAuth (authorization code with PKCE, confidential client): only an unblocked
`owner` with an allowed email gets in, the Firefly token is dropped after the user lookup,
sessions are server-side (only a hash of the cookie is stored) with idle and absolute
timeouts, CSRF tokens live in the session and travel in an `X-CSRF-Token` header, requests
for other hosts get 421, and the CSP allows only this origin.

When the session is over (idle or absolute timeout), the app first logs in again in the
background: while Firefly's own session is alive and the client is approved, the OAuth login
is only redirects, so a `fetch` follows them to a new session and the request is retried. Only
when Firefly would ask for something (its login or approval page) does the app show "Log in".

## Development

`nix develop` gives Node 22, PostgreSQL 17 and (on Linux) Chromium.

```bash
nix develop
npm ci

# Unit tests: a throwaway PostgreSQL is started from PATH (or set TEST_DATABASE_URL).
npm test

# Typecheck, lint the CSS, and build
npm run typecheck
npm run lint
npm run build

# Run locally against the sample data, with a throwaway PostgreSQL and no login
scripts/dev-sample.sh   # http://localhost:8099/reports/
# or against a PostgreSQL of your own:
BACKEND=sample DEV_AUTH_BYPASS=i-understand-this-disables-login \
  DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres \
  npm start      # http://localhost:8080/reports/
# or, with hot reload of the UI: npm run dev:server, plus npm run dev (proxies the API)
```

The UX rules every change keeps are in [AGENTS.md](AGENTS.md), each with the check that holds
it to them. Some are Stylelint rules (`scripts/stylelint-ux.mjs`): colors from `:root` tokens,
z-index from its `--z-*` layers, and a fade for whatever moves under reduced motion. The rest
run in the smoke test (`scripts/ux-rules.mjs`), against every menu and date field the app has:
menus lie over the page, close on Escape or a tap outside without that tap doing anything else,
and are calm under reduced motion; a typed date changes the report once; opening and typing a
search doesn't push the page down; and on a phone the top bar and filters fit their budget.

### Headless-browser smoke test

```bash
nix develop -c npm run smoke
```

Builds, starts a throwaway PostgreSQL and the real server (`BACKEND=sample`, dev bypass),
and drives Chromium (playwright-core) at a phone (390×844), a desktop (1280×900) and an
installed-app (393×852) viewport: load on the last 30 days → 90 days → Custom (the URL switches from `range=` to
dates) → 1 year → reload offline (the same chart, from the service worker and the kept copy)
and back online → a new build (the banner, and reload into it) → a session that is over
(the same chart, and "Log in") → scrolled, the navbar gone and the filters at the top → search (`trader`: the chart is only groceries, worth what the list adds up to; kept through a reload, a
report tab and back; then `trader <month>`, `trader >$100`, `> 20 <= 30`, a word only
in the notes, and × for the whole chart again) → tap the Transportation slice → tap the "Taxis and rideshare" slice → open an
Uber Eats order Plaid filed as a ride → pick Restaurants → "Always categorize" → preview count
→ save → the slice shrinks and the list updates → back up the breadcrumb → check the
exported `decision_event` rows and their snapshot → the monthly report → a month → a
merchant → its transaction's website, location and "Look up" → tap the merchant's name: the
chart and the list are only that merchant, with the drill path and range kept → a search with
nothing in the level (it says so) → "Look in All spending" → the merchant across all spending → dark mode → only some accounts
(kept through tabs, ranges, links and the back button) → the Rules tab: the counts, the
Trader Joe's statements' group and its match, its proposed rule, saved (the group is gone,
the count drops), and a group with nothing to copy from → log out (the copy on the device
is gone) and back in. Any console
error, page error, failed request, or HTTP error fails it. Screenshots of every step land in
`smoke-output/<viewport>/` (gitignored): look at them. Besides `phone` and `desktop`, the
`installed` run is an iPhone 15 with the app added to the Home Screen: the whole screen, with
the status bar's and home indicator's safe areas. `SMOKE_VIEWPORTS=phone` limits the run;
`CHROMIUM_PATH` picks the browser. `nix flake check` runs it too, in the build sandbox, and CI
uploads its screenshots as the `smoke-screenshots` artifact.

### The sample dataset

`src/server/sample/generate.ts`: a deterministic year for two adults without a car in
Brooklyn: rent, paychecks, OMNY rides and a monthly unlimited, Citi Bike, the occasional Uber
or Lyft, groceries (Trader Joe's, the corner deli, FreshDirect), restaurants, coffee, delivery,
utilities, phone and internet, streaming, two gyms, a cat, four trips, healthcare, Venmo,
credit card payments as transfers, refunds, pending charges that post after the tip, and raw
bank descriptions. Each day comes from its own seeded PRNG, so moving the end date only adds
or drops days. Plaid's categories are attached with realistic, consistent mistakes (Uber Eats
and Citi Bike as rideshare, the cat clinic as a doctor, the laundromat as shopping, Venmo
dinners as transfers): about one transaction in four, most of them small, frequent ones (deli
runs, bike rides) that one merchant rule fixes. Before that year, 90 days of an old card's
history come from its CSV statements, as a ledger's CSV import leaves them (`generateImported`):
the same merchants, described the way that bank writes them, with no merchant, no category and
nothing from Plaid, and a few shops the household no longer goes to.

## Image and CI

`nix build .#container` builds the OCI image (`nix/container.nix`): the service as uid 1000,
fine with a read-only root filesystem and a writable `/tmp`. Load it with
`docker load < result`.

`.github/workflows/ci.yml` runs `nix flake check` on every PR and push, starts the image
read-only against PostgreSQL, and on `main` publishes
`ghcr.io/alexanderotavka/finreports:sha-<commit>` and `:latest`. Pin the digest it prints
in the run summary.

[Renovate](https://docs.renovatebot.com) (`renovate.json`) updates dependencies on Saturday
mornings (UTC): `flake.lock`, npm packages, and the GitHub Actions. Minor and patch updates
come as one PR, lock file refreshes as another, and each major upgrade as its own. Every one
merges itself once CI passes, and the merge publishes a new image; one CI fails on stays open
for a person. npm updates move `package-lock.json` within the ranges in `package.json`, and
majors bump the range. The Nix build reads
`package-lock.json` directly (`importNpmLock`), so there is no dependency hash to refresh.

## License

[MIT](LICENSE)
