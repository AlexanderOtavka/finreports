# Deploying with Firefly III and a Plaid connector

A recipe for running finreports as one part of a self-hosted finance stack:

- [Firefly III](https://www.firefly-iii.org/), the ledger;
- [firefly-plaid-connector-2](https://github.com/AlexanderOtavka/firefly-plaid-connector-2),
  which pulls bank transactions from [Plaid](https://plaid.com/) into Firefly, and its
  "Bank links" dashboard for linking banks and starting backfills;
- finreports, at `/reports/`.

It describes the deployment the author runs, with the names made generic. It assumes
Kubernetes (a single-node [k3s](https://k3s.io/) is plenty), because the Bank links dashboard
starts each backfill as a Kubernetes Job. finreports itself needs only PostgreSQL and Firefly's
API, so without the connector any container host will do (see [Quick start](../README.md#quick-start)).

Throughout, `https://money.example.com` is the public origin, `owner@example.com` the Firefly
login, and `money` the namespace. Replace all three.

## The shape of it

```mermaid
flowchart LR
  browser([Browser]) -->|HTTPS| ingress[Ingress / TLS]
  ingress --> edge[edge: nginx]
  edge -->|/| firefly[Firefly III]
  edge -->|/plaid/| manager[Bank links dashboard]
  edge -->|/reports/| reports[finreports]
  connector[Plaid connector<br/>polled] -->|API| firefly
  manager -. creates .-> backfill[Backfill Jobs] -->|API| firefly
  reports -->|API| firefly
  connector & manager & backfill --> plaid[(Plaid)]
  firefly --> pg[(PostgreSQL:<br/>firefly, plaid_manager,<br/>finance_reports)]
  manager & connector & backfill --> pg
  reports --> pg
```

One origin serves all three apps, split by path. That matters for login: the dashboard and
finreports both log in with Firefly's OAuth, so with one origin the browser goes to Firefly's
login page on the same host and comes straight back, and a Firefly session usually means no
login prompt at all. Each app keeps its session cookie on its own path (`/plaid`,
`/reports`), so none of them overwrites Firefly's.

The trade-off: a script-injection bug in any one of them could act on the others on this origin.
If that is not acceptable to you, give each app its own hostname and set `PUBLIC_ORIGIN`,
`FIREFLY_PUBLIC_URL` and the OAuth redirect URLs accordingly.

| Piece | Image | Port | Path |
|---|---|---|---|
| Firefly III | `fireflyiii/core` ([Helm chart](https://github.com/firefly-iii/kubernetes)) | 8080 | `/` |
| PostgreSQL 17 | `postgres:17-alpine` | 5432 | |
| Plaid connector (polls Plaid) | `ghcr.io/alexanderotavka/firefly-plaid-connector-2` | | |
| Bank links dashboard | the same image, `syncMode: manage` | 8080 | `/plaid/` |
| finreports | `ghcr.io/alexanderotavka/finreports` | 8080 | `/reports/` |
| edge | `nginx:alpine` | 8080 | all of the above |

The connector image is not public; build it from the fork (`nix build`) and push it to a
registry you control, or pull it with a token that has `read:packages`.

## 1. Accounts and hostname

1. **A hostname with TLS** reachable by the browsers that will use it. A private network
   is the safest: the author's is a [Tailscale](https://tailscale.com/kb/1439/kubernetes-operator-cluster-ingress)
   Ingress, reachable only on the tailnet, with HTTPS from Tailscale. Any Ingress with a real
   certificate works. Every cookie here is `Secure`, so plain HTTP will not log in.
2. **A Plaid account with Production access.** Plaid charges per linked institution per month
   for `transactions`. Development and Sandbox keys work for trying things, not for real
   banks.
3. **US OAuth institutions** (most big banks and card issuers) also need Plaid's
   [US OAuth registration](https://dashboard.plaid.com/settings/compliance/us-oauth-institutions):
   company details and a security questionnaire, which Plaid approves per institution, sometimes
   over weeks. Start it early. The
   [connector's README](https://github.com/AlexanderOtavka/firefly-plaid-connector-2#oauth-registration)
   has notes from going through it as a hobbyist.

## 2. PostgreSQL: one server, three databases

One PostgreSQL holds Firefly's database and one per add-on, each owned by its own role that
is not a superuser, so a leaked finreports password cannot read Plaid tokens:

| Database | Owner | Holds |
|---|---|---|
| `firefly` | `firefly` | the ledger |
| `plaid_manager` | `plaid_manager` | Plaid Items **and their access tokens**, account mappings, sync cursors, backfill runs |
| `finance_reports` | `finance_reports` | the decision log, rules, sync state |

Both add-ons create their own tables at startup; they need only an empty database they own.
Run this once (or, as the author does, as a Job on every deploy, which also resets each
password from its Secret), as the `firefly` superuser, with each password in the environment:

```sql
\getenv plaid_pw PLAID_DB_PASSWORD
\getenv reports_pw FINANCE_REPORTS_DB_PASSWORD

SELECT 'CREATE ROLE plaid_manager LOGIN'
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'plaid_manager')\gexec
ALTER ROLE plaid_manager WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'plaid_pw';
SELECT 'CREATE DATABASE plaid_manager OWNER plaid_manager'
 WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'plaid_manager')\gexec
REVOKE CONNECT, TEMPORARY ON DATABASE plaid_manager FROM PUBLIC;
GRANT CONNECT ON DATABASE plaid_manager TO plaid_manager;

SELECT 'CREATE ROLE finance_reports LOGIN'
 WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'finance_reports')\gexec
ALTER ROLE finance_reports WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'reports_pw';
SELECT 'CREATE DATABASE finance_reports OWNER finance_reports'
 WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'finance_reports')\gexec
REVOKE CONNECT, TEMPORARY ON DATABASE finance_reports FROM PUBLIC;
GRANT CONNECT ON DATABASE finance_reports TO finance_reports;
```

Back up all three with `pg_dump`. `plaid_manager` holds the only copy of the Plaid access
tokens (losing it means relinking every bank), and `finance_reports` holds the decision log,
which exists nowhere else.

## 3. Firefly III

Install the official [Helm chart](https://github.com/firefly-iii/kubernetes) with the
external database and these settings (`config.env` in the chart's values):

```yaml
APP_URL: https://money.example.com
TRUSTED_PROXIES: "**"          # it is behind the edge; it trusts X-Forwarded-Proto/Host
DB_CONNECTION: pgsql
DB_HOST: postgresql
DB_DATABASE: firefly
DB_USERNAME: firefly
SITE_OWNER: owner@example.com
TZ: America/New_York           # yours
```

Give it a stable `APP_KEY` from your own Secret: some chart versions generate a new random one
on every render, which logs everyone out and breaks encrypted data. Turn off the chart's own
Ingress; the edge (step 7) takes its place.

Then, in the browser:

1. Open `https://money.example.com` and register the first user, `owner@example.com`. The first
   user is the `owner`, which is the role both add-ons require. Firefly then closes
   registration (single-user mode); keep it closed.
2. Turn on two-factor authentication (**Options → Profile**). With Firefly's login in front of
   the Plaid dashboard and the reports, it is the login that matters.
3. Create the asset accounts your banks will feed (checking, each credit card, with its role).
   The dashboard maps Plaid accounts onto these.
4. Create a **personal access token**: **Options → Profile → OAuth → Personal Access Tokens →
   Create new token**. The connector, the dashboard, the backfill Jobs and finreports all use
   it to read and write the ledger. Copy it now; Firefly shows it once.

## 4. OAuth clients

Two of the apps log their users in through Firefly. Each is its own OAuth client in Firefly
(Laravel Passport), made under **Options → Profile → OAuth → OAuth Clients → Create new
client**:

| Name | Redirect URL | Confidential ("Keep a secret?") | Used by |
|---|---|---|---|
| Finance reports | `https://money.example.com/reports/auth/callback` | yes | finreports: `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET` |
| Bank links | `https://money.example.com/plaid/login/oauth2/code/firefly` | yes | the dashboard: `manage.oauth.clientId`, `manage.oauth.clientSecret` |

For each:

1. Enter the name and the redirect URL exactly, scheme and path included: Firefly compares
   them character for character, and a mismatch fails after you click "Authorize".
2. Leave **Keep a secret?** checked. Both are confidential clients: they exchange the code
   for a token server-side, with the secret.
3. Save, and copy the **client ID** (a UUID; not a secret, it can live in your manifests) and
   the **secret** (shown once; put it in a Secret, step 5).

How the login works, for both: the browser is sent to Firefly's `/oauth/authorize` at the
public URL (`FIREFLY_PUBLIC_URL`, `https://money.example.com`), which shows Firefly's login and
then a one-time consent page for the client. The app then exchanges the code at Firefly's
**in-cluster** URL (`FIREFLY_INTERNAL_URL`, e.g. `http://firefly.money.svc.cluster.local`),
reads `/api/v1/about/user`, and lets in only an unblocked user with role `owner` whose email
is in its allow list. It keeps nothing of Firefly's token after that one call.

A third client is optional, if you also run the
[Firefly III Data Importer](https://docs.firefly-iii.org/how-to/data-importer/about/) for bank
CSVs older than Plaid's history: redirect URL `https://money.example.com/importer/callback`, and
**Keep a secret? unchecked**. The importer is a public client using PKCE; created
confidential, every login fails with a 400 from `/oauth/token` ("Check the `client_secret`
parameter"), and Passport cannot change a client from confidential to public, so you would
have to delete it and make a new one.

**Plaid's side.** Banks that use OAuth send the browser back to the dashboard after the
bank's own login. In the Plaid dashboard, under
[**Developers → API → Allowed redirect URIs**](https://dashboard.plaid.com/developers/api),
add:

```
https://money.example.com/plaid/oauth-return
```

Without it, OAuth banks fail to link; others are unaffected.

## 5. Secrets

| Secret | Keys | Read by |
|---|---|---|
| `firefly-plaid-credentials` | `plaid-client-id`, `plaid-secret`, `firefly-personal-access-token` | connector, dashboard, backfill Jobs, finreports (only the token) |
| `firefly-plaid-db` | `password` | connector, dashboard, backfill Jobs |
| `firefly-plaid-oauth` | `client-secret` (the Bank links client) | dashboard |
| `finance-reports-db` | `password` | finreports |
| `finance-reports-oauth` | `client-secret` (the Finance reports client) | finreports |
| `postgresql` | the `firefly` superuser's password | PostgreSQL, Firefly, the database setup |

Mount them as files under `/etc/<app>/secrets`, not as environment variables where you can
help it, and **never under `/run/secrets`**: a volume there hides the service-account token
mount, and the dashboard, which needs that token, then fails to start with `StartError`
before any of its code runs. Every finreports setting that holds a secret has a `_FILE`
variant (`FIREFLY_TOKEN_FILE`, `OAUTH_CLIENT_SECRET_FILE`, `PGPASSWORD_FILE`); the connector
takes `clientIdFile`, `secretFile`, `personalAccessTokenFile` and `oauth.clientSecretFile`.
A token mounted from a projected volume (not `subPath`) reaches finreports when you rotate it,
without a restart.

Generate the two database passwords with `openssl rand -hex 32`. Strip trailing newlines
from every secret file; a newline in a password makes it a different password.

## 6. The Plaid connector and the Bank links dashboard

Both run the connector image from one `application.yml` (a ConfigMap). The parts this
deployment depends on:

```yaml
fireflyPlaidConnector2:
  syncMode: polled                 # the dashboard overrides it with manage
  itemStore: database              # Items live in plaid_manager, edited from the dashboard
  database:
    url: jdbc:postgresql://postgresql:5432/plaid_manager
    username: plaid_manager        # password: FIREFLYPLAIDCONNECTOR2_DATABASE_PASSWORD
  manage:
    publicBaseUrl: https://money.example.com
    allowedHosts: money.example.com
    allowedEmails: owner@example.com
    backfillJobTemplate: /etc/firefly-plaid/backfill/job.yaml
    connectorDeployment: firefly-plaid-connector
    oauth:
      internalBaseUrl: http://firefly.money.svc.cluster.local
      clientSecretFile: /etc/firefly-plaid/secrets/oauth-client-secret
  polled:
    syncFrequencyMinutes: 30
  batch:
    maxSyncDays: 730
  firefly:
    url: http://firefly.money.svc.cluster.local
    personalAccessTokenFile: /etc/firefly-plaid/secrets/firefly-personal-access-token
  plaid:
    url: https://production.plaid.com
    clientIdFile: /etc/firefly-plaid/secrets/plaid-client-id
    secretFile: /etc/firefly-plaid/secrets/plaid-secret
  timeZone: America/New_York
```

The connector's own
[`application.yml`](https://github.com/AlexanderOtavka/firefly-plaid-connector-2/blob/main/src/main/resources/application.yml)
documents everything else (categories, transfers, tags).

- **Connector**: a Deployment, 1 replica, `strategy: Recreate` (two pollers would import
  twice), no service-account token, `SPRING_CONFIG_LOCATION=/config/application.yml`,
  `JAVA_TOOL_OPTIONS=-XX:MaxRAMPercentage=40` with a 768 MiB limit.
- **Dashboard**: a second Deployment of the same image, also 1 replica and `Recreate`, with
  `FIREFLYPLAIDCONNECTOR2_SYNCMODE=manage`, `FIREFLYPLAIDCONNECTOR2_ITEMSTORE=database`, and
  `FIREFLYPLAIDCONNECTOR2_MANAGE_OAUTH_CLIENTID=<the Bank links client ID>`; a Service on
  port 80 to its 8080; health at `/plaid/-/healthz`. It serves under `/plaid` itself, so the
  edge must not strip the prefix.
- **The dashboard's ServiceAccount** and a Role in the namespace, nothing more:
  `jobs` (create, get, list, watch, delete), `pods` (get, list, watch), `pods/log` (get), and
  `get` on the `firefly-plaid-connector` Deployment (to show whether polling is up).
- **The backfill Job template**, a ConfigMap mounted at the `backfillJobTemplate` path: a Job
  with `backoffLimit: 0`, `restartPolicy: Never`, the same config and credentials as the
  connector and `FIREFLYPLAIDCONNECTOR2_SYNCMODE=batch`. The dashboard fills in the image (its
  own), the timeout, and which Item and accounts to backfill. The Job reads the Item's access
  token from the database; tokens never go into a Secret.

Plaid access tokens exist only in `plaid_manager`; the dashboard never shows, logs or returns
one.

## 7. finreports

A Deployment, 1 replica, `strategy: Recreate` (it syncs from Firefly and applies rules in
process, and two pods would race), and a Service on port 80 to its 8080:

```yaml
image: ghcr.io/alexanderotavka/finreports:latest
env:
  - { name: NODE_ENV, value: production }
  - { name: PUBLIC_ORIGIN, value: https://money.example.com }        # origin only, no path
  - { name: BACKEND, value: firefly }
  - { name: FIREFLY_INTERNAL_URL, value: http://firefly.money.svc.cluster.local }
  - { name: FIREFLY_PUBLIC_URL, value: https://money.example.com }
  - { name: FIREFLY_TOKEN_FILE, value: /etc/finance-reports/secrets/firefly-token }
  - { name: OAUTH_CLIENT_ID, value: "<the Finance reports client ID>" }
  - { name: OAUTH_CLIENT_SECRET_FILE, value: /etc/finance-reports/secrets/oauth-client-secret }
  - { name: ALLOWED_EMAILS, value: owner@example.com }               # same as manage.allowedEmails
  - { name: PGHOST, value: postgresql }
  - { name: PGDATABASE, value: finance_reports }
  - { name: PGUSER, value: finance_reports }
  - { name: PGPASSWORD_FILE, value: /etc/finance-reports/secrets/db-password }
  - name: NAV_LINKS
    value: '[{"label": "Firefly III", "url": "/"}, {"label": "Bank links", "url": "/plaid/"}]'
  - { name: NODE_OPTIONS, value: --max-old-space-size=256 }          # with a 384 MiB limit
```

It runs as uid 1000 with a read-only root filesystem, given an `emptyDir` at `/tmp`, and needs
no service-account token or capabilities. Both probes are `GET /reports/-/healthz`. Every
other setting is in [Configuration](../README.md#configuration).

The first start migrates its database and then lists `FIREFLY_INITIAL_SYNC_DAYS` (730) days
of transactions from Firefly, which takes a minute or two for a few thousand.

## 8. The edge

An nginx in front of everything, so all three share the origin. The parts that matter:

```nginx
# Resolve the add-ons per request, so one that is down or missing cannot keep nginx (and
# with it Firefly) from starting. The resolver needs FQDNs.
resolver kube-dns.kube-system.svc.cluster.local valid=30s ipv6=off;

server {
  listen 8080;
  absolute_redirect off;              # relative Location headers: the pod's port isn't public

  location = /plaid   { return 301 /plaid/; }
  location /plaid/ {                  # the prefix is kept: the dashboard serves under /plaid
    set $plaid http://firefly-plaid-manager.money.svc.cluster.local:80;
    proxy_pass $plaid;
    include forwarded.conf;
    proxy_buffering off;              # backfill logs stream
    proxy_read_timeout 1800s;
  }

  location = /reports { return 301 /reports/; }
  location /reports/ {                # the prefix is kept: finreports serves under /reports
    set $reports http://finance-reports.money.svc.cluster.local:80;
    proxy_pass $reports;
    include forwarded.conf;
  }

  location / {
    proxy_pass http://firefly.money.svc.cluster.local:80;
    include forwarded.conf;
    client_max_body_size 64m;         # Firefly attachments
  }
}
```

with `forwarded.conf`:

```nginx
proxy_set_header Host $host;
proxy_set_header X-Forwarded-Proto https;
proxy_set_header X-Forwarded-Host $host;
proxy_set_header X-Forwarded-Port 443;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

`Host` must arrive unchanged: finreports answers 421 to any host but `PUBLIC_ORIGIN`'s
(`ALLOWED_HOSTS` adds more), and the dashboard refuses hosts outside `allowedHosts`. Point the
Ingress at the edge's Service.

Firefly has no menu setting for links to other apps. The author's edge adds "Bank links" and
"Reports" to Firefly's sidebar with `sub_filter` on Firefly's HTML (send
`Accept-Encoding ""` upstream so the body is not compressed, and gzip at the edge instead).
It is optional and breaks quietly when a Firefly upgrade changes the markup; finreports'
`NAV_LINKS` covers the other direction.

## 9. First run

1. Open `https://money.example.com/plaid/`. Firefly asks you to log in (if you aren't) and to
   authorize "Bank links"; you land on the dashboard.
2. **Link** a bank. New links ask Plaid for 730 days of history. This can't be raised later
   without relinking, so don't link through anything that asks for less (Plaid Quickstart
   asks for 90 by default).
3. Map its accounts to the Firefly accounts from step 3, and wait for the Item to become
   active (Plaid's historical pull: minutes to hours). Polling starts on its own.
4. Start a **backfill** for the history before polling began; a dry run first shows what it
   would do. Re-running one never duplicates: it matches what is already imported.
5. Open `https://money.example.com/reports/`, authorize "Finance reports" once, and the
   charts fill in from the next sync (every 5 minutes; a full one daily).

## When login fails

| Symptom | Cause |
|---|---|
| Firefly says the redirect URI is invalid, or the client is unknown | The redirect URL in Firefly differs from `<PUBLIC_ORIGIN>/reports/auth/callback` (or `/plaid/login/oauth2/code/firefly`), often `http` vs `https` or a missing path; or the client ID is wrong. |
| A 400 or 401 right after "Authorize" | The client secret doesn't match the client ID, or has a trailing newline. For the Data Importer: the client was created confidential. |
| After logging in, the app says you are not allowed | The Firefly login's email is not in `ALLOWED_EMAILS` / `manage.allowedEmails`, or the user is not `owner`, or is blocked. |
| 421 Misdirected Request from finreports | The `Host` header isn't `PUBLIC_ORIGIN`'s host: the proxy rewrote it, or the app is reached by another name (add it to `ALLOWED_HOSTS`). |
| Logged in, but every action logs you out again | Plain HTTP: the session cookie is `Secure`. |
| An OAuth bank fails at the end of Plaid Link | `https://money.example.com/plaid/oauth-return` is not in Plaid's allowed redirect URIs, or the institution's US OAuth registration isn't approved yet. |
| The dashboard pod dies with `StartError` | A Secret is mounted under `/run/secrets`; move it to `/etc/firefly-plaid/secrets`. |
| finreports starts, but the logs show 401s from Firefly | The personal access token is wrong or revoked; it is separate from the OAuth clients. |

## Keeping it current

The author's deployment runs the `latest` tag of both add-on images with
`imagePullPolicy: Always`, and a timer on the host restarts each Deployment when the tag moves
to a new digest. Pin a digest instead to roll back. Firefly's own image is pinned by version and
digest and upgraded on purpose, reading its release notes first.
