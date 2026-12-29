# Vendora

B2B quoting for Shopify Plus. Staff build quotes for a company location, with versions and approval rules, and Vendora turns an approved quote into a Shopify draft order and sends the invoice. Buyers see their quotes in their customer account or through a signed link.

Built on the Shopify React Router app template: React Router 7, Prisma on PostgreSQL, pg-boss for background jobs, Polaris web components, Sentry.

**Contents:** [Status](#status) · [What it does](#what-it-does) · [How a quote works](#how-a-quote-works) · [Requirements](#requirements) · [Run your own copy](#run-your-own-copy) · [Setup](#setup) · [Try it: a test round](#try-it-a-test-round) · [Environment](#environment) · [Commands](#commands) · [How it works](#how-it-works) · [Project layout](#project-layout) · [CI](#ci) · [Deploy](#deploy) · [Troubleshooting](#troubleshooting) · [More documentation](#more-documentation) · [License](#license)

## Status

As of December 2026:

- The planned features are built and covered by automated tests, and the main flows were tested by hand on a development store.
- It is not on the Shopify App Store, and the hosted production app is paused. To try Vendora, [run your own copy](#run-your-own-copy).
- The interface is in English only. Vendora is free.
- `staging` has the newest work; `main` gets it through pull requests.

## What it does

**For staff, in the Shopify admin**
- **Quotes** for a company location at its catalog prices, with your own prices, line and quote discounts, custom items (freight, fees), quantity price breaks, and optional or alternative lines the buyer chooses from.
- **Versions:** a submitted version is locked. Revising makes a new one, and each keeps its own PDF.
- **Approval rules** by discount, total and margin, with an optional second sign-off by an owner.
- **Import** of up to 10,000 lines from a CSV file, or pasted from a spreadsheet.
- **Follow-up:** what to do next on each quote, reminders, a message thread with the buyer, and reports on won and lost quotes.
- **Payment terms, deposit and PO number**, passed on to the Shopify draft order.
- **Roles:** owner, manager, sales rep and viewer.

**For buyers**
- A private link to the quote, without signing in: accept it (through Shopify's checkout), ask for changes, decline, send a message or download the PDF.
- A **Quotes** page in their customer account, and a **Request a quote** button in the store's theme.

**For automation**
- Shopify Flow triggers for quote approved, sent, ordered, declined and expired, and a *Create quote* action.

## How a quote works

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Approved: submit, within the rules
    Draft --> Pending: submit, over a limit
    Pending --> Approved: approve
    Pending --> Draft: reject
    Approved --> Sent: send
    Sent --> Ordered: buyer checks out
    Sent --> Declined: buyer declines
    Sent --> Draft: revise (new version)
    Ordered --> [*]
```

| Status | What it means | Who acts next |
|---|---|---|
| Draft | being written; the buyer sees nothing | sales rep: save, then **Submit** |
| Pending approval | over an approval limit | manager (or owner): **Approve** or **Reject** |
| Approved | ready, not sent yet | sales rep: **Send** |
| Sent | Shopify emailed the invoice with the quote link | buyer: accept, ask for changes or decline |
| Ordered | the draft order became a Shopify order | nobody, it's done |
| Declined, Expired | closed without an order | **Revise** starts a new version |
| Cancelled | closed by staff, for good | **Duplicate** makes a new quote from it |

Any open quote can also expire or be cancelled; its draft order in Shopify is then deleted. An approved, declined or expired quote can be revised too.

## Requirements

- Node 22.12 or newer
- Docker Desktop (PostgreSQL runs in a container)
- [Shopify CLI](https://shopify.dev/docs/apps/tools/cli/getting-started)
- A Shopify app in the [Dev Dashboard](https://dev.shopify.com/dashboard) and a dev store with B2B (companies). To try Vendora on your own, see [Run your own copy](#run-your-own-copy)

## Run your own copy

You can clone this repository and run Vendora with your own free Shopify developer account. Do the steps in order; step 5 is the first time you start the app. Nothing here connects to the maintainer's apps or servers. Suggestions are welcome as GitHub issues; changes to this repository are made by the maintainer.

1. **Accounts:** a free Shopify developer account ([dev.shopify.com](https://dev.shopify.com/dashboard)) and, in it, a **dev store with B2B** (a Shopify Plus dev store, so Customers → Companies exists).
2. **Your own app:** Dev Dashboard → *Create app* (any name) → copy its **client id**.
3. **App config:** `cp shopify.app.dev.toml shopify.app.local.toml`, then in the new file set `client_id` to your client id and `name` to your app's name. Leave the rest as it is (scopes, webhooks, app proxy). Run `shopify app config use local`. The file is gitignored.
4. **Protected customer data:** Dev Dashboard → your app → *API access requests* → *Protected customer data*: select a reason (*App functionality*) for the data and for Name, Email, Phone and Address, then save. Without it `shopify app dev` stops with "not approved to subscribe to webhook topics containing protected customer data".
5. **Local setup:** the [Setup](#setup) steps below. `npm run dev` asks for your dev store, creates the tunnel and installs the app there; press `p` to open it. The setup wizard takes you through the first quote.
6. **Sample data (optional):** if the store has no companies yet, `npx shopify store auth --store <shop>.myshopify.com --scopes write_products,write_customers`, then `node scripts/seed-store.mjs <shop>.myshopify.com`.

Good to know:
- **Emails** are skipped until you set a sender in `.env` (see [Environment](#environment)).
- **Error reporting** is off in your copy. `app/lib/sentry.ts` holds the maintainer's Sentry project; put your own DSN there before setting `SENTRY_ENVIRONMENT`.
- **Customer account "Quotes" page:** the extension finds its server by app client id (`BACKENDS` in `extensions/vendora-customer-quotes/src/QuotesPage.tsx`). Add your client id with the tunnel URL that `npm run dev` prints to try that page; everything else works without it.
- `npm run deploy` and `npm run deploy:staging` target the maintainer's apps; don't run them.

## Setup

1. `npm install`
2. `npm run db:up` starts PostgreSQL 16 on port 5432 with two databases: `vendora` and `vendora_test`.
3. `cp .env.example .env` and fill in `APP_SIGNING_SECRET`; create `.env.test` from the test block at the end of `.env.example` (see [Environment](#environment)).
4. `npm run dev` applies pending migrations and starts the app through the Shopify CLI. Press `p` to open it and install it on the dev store.

## Try it: a test round

About 15 minutes, on a dev store, playing both sides. Use a company whose main contact has **an email address you can read**: the sample companies have `example.com` addresses, so change one in Shopify admin → Customers first.

1. **Settings → Approval rules:** turn off *The approver must be a different person than the requester* (you are testing alone).
2. **Quotes → New quote:** choose the company location, **Add products**, set a discount of 20 % on a line, **Save lines**, then **Submit**. The default limit is 15 %, so it waits for approval.
3. **Approve** it on the same page. The page jumps to **Send to the buyer**: press **Send** and wait up to half a minute until the status is **Sent**.
4. **As the buyer:** open Shopify's invoice email and follow the quote link. Under **Ask for changes**, change a quantity, add a question and send it.
5. **As staff:** open the quote again. It needs attention: press **Revise with these quantities**, **Submit** and **Approve**. The buyer's question is shown above the message box. Answer it there and **Send** version 2.
6. **As the buyer:** the new email says *version 2*, and the page lists what changed since version 1. **Review and accept** opens Shopify's checkout. With payment terms you can place the order without paying; otherwise use Shopify's test payment gateway.
7. Back in Vendora the quote becomes **Ordered**, with a link to the order.

To clean up, **Cancel quote** closes any quote that isn't ordered. Also worth trying: **Import lines**, optional lines, **Duplicate** and **Reports**.

## Environment

`.env`, used by `npm run dev`. The Shopify CLI supplies `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_APP_URL` and `SCOPES` itself.

| Variable | Local value | Notes |
|---|---|---|
| `DATABASE_URL` | `postgresql://vendora:vendora@localhost:5432/vendora?schema=public` | |
| `APP_SIGNING_SECRET` | any long random string | signs customer quote links; `APP_SIGNING_SECRET_OLD` keeps old links valid during a rotation |
| `RESEND_API_KEY` | optional | sends notification emails through Resend (needs an own, verified domain) |
| `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN` | optional | used when `RESEND_API_KEY` is empty: sends through the Gmail API over HTTPS (works on hosts that block SMTP, like Render free). Setup below |
| `SMTP_URL` | optional | used when `RESEND_API_KEY` and the `GMAIL_*` trio are empty, e.g. Gmail with an app password: `smtps://you%40gmail.com:apppassword@smtp.gmail.com:465` |
| `EMAIL_FROM` | optional | sender address; with Gmail it must be that Gmail address. Without it and one of the senders above, notification emails are not sent |

**Gmail API setup (free, once):**
1. [Google Cloud console](https://console.cloud.google.com/) → new project → *APIs & Services* → enable **Gmail API**.
2. *OAuth consent screen*: External, add your Gmail as a test user, then **Publish app** (In production). While it stays in *Testing*, the refresh token dies after 7 days. Google's "unverified app" warning on step 4 is fine; only you sign in.
3. *Credentials* → Create OAuth client ID → **Web application**, redirect URI `https://developers.google.com/oauthplayground`. Copy the client id and secret.
4. [OAuth Playground](https://developers.google.com/oauthplayground) → gear icon → *Use your own OAuth credentials* (paste them) → scope `https://www.googleapis.com/auth/gmail.send` → Authorize (sign in with the sending Gmail) → *Exchange authorization code for tokens* → copy the **refresh token**.
5. Set `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN` and `EMAIL_FROM` (`Vendora <you@gmail.com>`) on the host. Leave `RESEND_API_KEY` empty.

`.env.test`, used by `npm test`. The database name must end in `_test`; the tests refuse to run otherwise.

| Variable | Value |
|---|---|
| `DATABASE_URL` | `postgresql://vendora:vendora@localhost:5432/vendora_test?schema=public` |
| `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET` | any placeholder |
| `SHOPIFY_APP_URL` | `https://vendora.test` |
| `SCOPES` | `read_products,read_customers,write_draft_orders` |

A hosted environment sets all of the above, plus:

| Variable | Notes |
|---|---|
| `SENTRY_ENVIRONMENT` | for example `staging`; turns on Sentry. Without it Sentry runs only in a production build (as `production`) |
| `SENTRY_AUTH_TOKEN` | build time only: uploads source maps to Sentry |
| `LOG_LEVEL` | optional, default `info` |
| `RUN_WORKERS` | optional; `false` stops this instance from running background jobs |

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | run the app locally through the Shopify CLI |
| `npm test` / `npm run test:watch` | unit and scenario tests against the test database and a fake Shopify |
| `npm run typecheck` | route type generation and `tsc` |
| `npm run lint` | ESLint |
| `npm run check:locales` | every locale has the keys the code uses |
| `npm run codegen` | regenerate GraphQL types in `app/types` after changing a query |
| `npm run build` | production build |
| `npm run deploy:staging` / `npm run deploy` | push app config and extensions to the staging or production Shopify app |
| `npm run db:up` / `npm run db:down` | start or stop the local PostgreSQL |

Database changes: edit `prisma/schema.prisma`, then add a migration under `prisma/migrations`. `npm run dev`, the tests and the Docker image apply pending migrations with `prisma migrate deploy`.

## How it works

```mermaid
flowchart LR
    Staff[Staff in Shopify admin] --> App
    Buyer[Buyer: quote link or account page] --> App
    App[Vendora: pages and API] --> DB[(PostgreSQL: data and job queue)]
    DB --> Workers[Background workers]
    Workers --> Shopify[Shopify Admin API]
    Workers --> Mail[Staff notification emails]
    Shopify -- webhooks --> App
    Shopify -- invoice email --> Buyer
```

- **Vendora's database is the source of truth for quotes.** The Shopify draft order is a copy of the last version sent. If someone edits the draft order in Shopify, the quote asks which side to keep.
- **Slow or failing work runs in the background.** Draft orders, invoices, emails, webhooks and imports are pg-boss jobs stored in PostgreSQL and retried on failure. The workers run in the same process as the web app (`RUN_WORKERS=false` turns them off).
- **Scheduled jobs:** expiry and reminders every hour, and a nightly check at 03:00 UTC that compares open quotes with Shopify.
- **Emails to buyers come from Shopify:** the invoice email also carries messages and the reminder before expiry. Vendora itself only emails staff.
- **Quote links are signed**, so they can't be guessed or changed. They work until 7 days after the quote expires (120 days after sending if it has no expiry date).
- **Each store sees only its own data.** Every query filters by shop, and `app/test/isolation.test.ts` fails when a new model function isn't covered.
- **Every change is recorded** in the quote's history, with who made it.

## Project layout

| Path | Contents |
|---|---|
| `app/routes` | admin pages, public quote pages (`q.$token`), app proxy, customer account API, webhooks |
| `app/models` | business logic: quotes, versions, pricing, approvals, sync, permissions |
| `app/shopify` | GraphQL queries and mutations against the Admin API |
| `app/jobs` | background jobs (draft order sync, emails, expiry, nightly reconcile, webhooks) |
| `app/pdf` | the quote PDF |
| `app/emails` | staff notification emails |
| `app/lib` | shared helpers: money, dates, logging, signed links, rate limit |
| `app/locales` | translations |
| `app/test` | fake Shopify and test setup |
| `extensions` | customer account "Quotes" page and link, theme "Request a quote" block, Shopify Flow triggers and action |
| `prisma` | schema and migrations |
| `load` | k6 load scripts and query plan checks |
| `scripts` | sample data for a dev store, locale and app config checks |
| `docs` | install guide for store owners, notes for coding agents |

## CI

Every push to `staging` or `main` and every pull request runs `.github/workflows/ci.yml`: lint, typecheck, locale check, app config sync check, tests against PostgreSQL, codegen check, production build and `npm audit`.

`shopify.app.toml` and `shopify.app.staging.toml` must agree on scopes, webhooks and the app proxy; `node scripts/check-toml-sync.mjs` checks it.

## Deploy

For the maintainer. The production host is paused at the moment (see [Status](#status)).

- The `staging` branch deploys to the staging host on push (Docker image, health check on `/healthz`).
- `npm run deploy:staging` pushes the Shopify app config and extensions for the staging app; `npm run deploy` does the same for the production app.
- The `main` branch deploys to the production host on push.

## Troubleshooting

| Problem | What to do |
|---|---|
| The app doesn't open in the admin right after `npm run dev` ("server IP address could not be found") | The new Cloudflare tunnel address can take a few minutes to appear. Wait and reload; restarting gives you another new address. |
| Links in earlier emails stopped working | Each `npm run dev` gets a new tunnel address. Send the quote again, or replace the address in the link. |
| A change in job, email or email text code has no effect | Pages reload by themselves, background workers don't. Stop `npm run dev` with `q` and start it again. |
| `npm run dev` stops with "not approved to subscribe to webhook topics containing protected customer data" | Step 4 of [Run your own copy](#run-your-own-copy). |
| Can't reach the database at `localhost:5432` | Start Docker Desktop, then `npm run db:up`. If another PostgreSQL uses port 5432, stop it. |
| `npm test` refuses to run | `.env.test` is missing, or its database name doesn't end in `_test`. |
| A quote stays in Pending approval | Someone else must approve it, or turn off the "different person" rule in Settings → Approval rules. |
| No staff emails arrive | Set a sender in `.env` (see [Environment](#environment)) and check Settings → Notifications. |

Problems with a quote itself (a deleted draft order, changed prices, a failed invoice) are explained in the app under **Help → Troubleshooting**.

## More documentation

| Where | For whom |
|---|---|
| [docs/install-guide.md](docs/install-guide.md) | store owners: installing, setting up and using Vendora |
| **Help** in the app, or `/help` on a running copy | staff using Vendora: every feature and warning explained |
| [CHANGELOG.md](CHANGELOG.md) | what changed, newest first |
| [load/README.md](load/README.md) | load tests and query plans |
| [.env.example](.env.example) | every environment variable, with comments |
| [AGENTS.md](AGENTS.md), [docs/agents](docs/agents) | coding agents working in this repository |

Found a bug or have an idea? [Open an issue](https://github.com/AdhurimBerisha/VendoraB2BQuotes-Shopify-App/issues).

## License

[MIT](LICENSE). You may use, change and share the code, also in your own projects, as long as the copyright notice stays.
