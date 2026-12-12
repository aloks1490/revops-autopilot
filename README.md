# RevOps Autopilot

Three sales-ops automations on **HubSpot + n8n + Slack** for the three places a founder-led sales motion usually leaks revenue: stale deals in the CRM, follow-ups that slip after a demo, and a manual handoff once a deal is won.

| # | Workflow | What it does | The leak it closes |
|---|---|---|---|
| 1 | **Pipeline hygiene** | Every morning at 09:00 IST, finds open deals with no amount, no close date, an overdue close date, no next step, or no activity in 14 days, and posts a Slack digest grouped by funnel stage, closest to cash first. | Forecasts built on deals nobody is working |
| 2 | **Demo done → follow-up** | When a deal reaches *Demo done*: fills a proposal Google Doc, drafts the recap email in Gmail, creates a follow-up task due in 3 days, and pings the owner. | The prospect cools while the recap and proposal wait |
| 3 | **Closed won → handoff** | When a deal is won: checks plan and billing fields, creates the onboarding checklist for the plan tier, drafts the invoice (Google Sheets or Stripe test mode), marks the company a customer, and announces it in `#new-customer`. | A new customer waits on invoicing and onboarding |

Everything runs against a HubSpot developer test account seeded with 30 deliberately messy deals, so you can try each workflow end to end.

## Architecture

```mermaid
flowchart TB
    HS[("HubSpot<br/>deals, companies, contacts")]

    subgraph N8N["n8n"]
        WF1["WF1 Pipeline hygiene<br/>daily 09:00 IST"]
        WF2["WF2 Demo done follow-up<br/>poll every 5 min"]
        WF3["WF3 Closed-won handoff<br/>poll every 5 min"]
        ERR["WF-ERR<br/>error workflow"]
    end

    SL["Slack"]
    GW["Google Docs, Gmail, Sheets"]
    ST["Stripe test mode"]
    DB[("Postgres / Supabase")]

    HS <-->|"search deals,<br/>write back flags, tasks, notes"| N8N
    N8N -->|"digest, owner DMs,<br/>#new-customer, alerts"| SL
    N8N -->|"proposal Doc, recap draft,<br/>invoice row"| GW
    N8N -->|"draft invoices"| ST
    N8N -->|"n8n data,<br/>automation_runs log"| DB
```

- **Polling, not webhooks.** HubSpot webhooks need a public developer app with OAuth, and a free host may be asleep when one fires. Polling every 5 minutes survives cold starts.
- **Re-runs don't duplicate.** WF2 and WF3 write a timestamp back to the deal (`autopilot_followup_at`, `autopilot_handoff_at`), and the next poll skips deals that already have it. Dragging a deal back and forth creates nothing new.
- **Drafts, not sends.** WF2 creates a Gmail *draft*. In founder-led sales a person reads it before it goes out. `AUTOSEND=true` switches it to sending.
- **Every run is logged** to an `automation_runs` table, and any failure posts to `#automation-alerts`.

## The workflows

### WF1: Pipeline hygiene

```mermaid
flowchart TD
    T["Daily 09:00 IST<br/>or run manually"] --> S["Search open deals in the pipeline<br/>5 OR'ed rules"]
    S --> C["Classify each deal's issues<br/>and group by funnel stage"]
    C --> Q{"Any deals<br/>flagged?"}
    Q -- No --> OK["Slack: pipeline is clean ✅"]
    Q -- Yes --> W["Write hygiene_flags<br/>back to each deal"]
    W --> D["Slack digest"]
    OK --> L["Log run"]
    D --> L
```

The 5 rules are: no amount, no close date, close date passed, no next step, and no activity for 14 days. The digest shows one section per stage, latest first (Negotiation → New lead), with the top 3 deals by amount in each. Deals with no amount go in their own "Needs an amount" section at the end, since they can't be ranked by value. `DIGEST_PER_SECTION` sets how many deals each section shows.

```
🧹 Pipeline hygiene — Sat 28 Nov
21 deals need attention (₹70.8L in open value)

Negotiation · 3 flagged · ₹22.1L
  Cobaltine – Enterprise #20 — ₹17.1L        ⚠ 55 days since last activity
  Northwind AI – Growth #12 — ₹4L            ⚠ no close date · 59 days since last activity
  …
⚠ Needs an amount · 8 deals
  Indus Signal – Starter #8 — Negotiation    ⚠ no close date
  +5 more without an amount

Totals: 8 missing amount · 6 missing close dates · 3 overdue close dates · 7 missing next steps · 6 stale
```

### WF2: Demo done → follow-up

```mermaid
flowchart TD
    T["Every 5 min<br/>or run manually"] --> S["Search deals in Demo done<br/>not yet followed up"]
    S --> G["For each deal: fetch contact,<br/>company and owner"]
    G --> Q{"Contact has<br/>an email?"}
    Q -- Yes --> P["Copy and fill the<br/>proposal Google Doc"]
    P --> E["Gmail draft: recap +<br/>case study for the plan tier"]
    E --> FT["HubSpot task:<br/>follow up in 3 days"]
    Q -- No --> AT["HubSpot task:<br/>add a contact"]
    FT --> F["Flag deal:<br/>autopilot_followup_at"]
    AT --> F
    F --> N["Note on the deal"]
    N --> DM["Slack DM to the owner"]
    DM --> L["Log run"]
```

### WF3: Closed won → handoff

```mermaid
flowchart TD
    T["Every 5 min<br/>or run manually"] --> S["Search deals in Closed won<br/>not yet handed off"]
    S --> G["For each deal: fetch contact,<br/>company and owner"]
    G --> V{"Has plan tier, billing cycle,<br/>amount and contact email?"}
    V -- No --> NB{"Missing fields<br/>changed since last poll?"}
    NB -- No --> X["Skip until fixed"]
    NB -- Yes --> BT["Owner task + Slack DM:<br/>handoff paused"]
    V -- Yes --> CL["Onboarding tasks<br/>for the plan tier"]
    CL --> M{"INVOICE_MODE"}
    M -- stripe --> SI["Stripe draft invoice<br/>plan line + GST 18% line"]
    M -- sheets --> SH["Next invoice row<br/>in Google Sheets"]
    SI --> CU["Company lifecycle<br/>= customer"]
    SH --> CU
    CU --> F["Flag deal:<br/>autopilot_handoff_at"]
    F --> N["Note on the deal"]
    N --> NC["Slack #new-customer"]
    NC --> L["Log run"]
```

A blocked deal alerts once per set of missing fields, not on every poll. It isn't flagged as handed off, so it goes through on the first poll after the fields are filled in. Enterprise onboarding tasks are assigned to the CS owner.

## Repo layout

```
workflows/
  wf1_pipeline_hygiene.json      ← import these into n8n (generated, no credentials)
  wf2_demo_done_followup.json
  wf3_closed_won_handoff.json
  wf_err_alerts.json
  src/build.mjs                  ← generates the JSON above
  src/lib/*.js                   ← logic inlined into the Code nodes (unit-tested)
seed/
  setup_hubspot.py               ← pipeline + custom properties + IDs for .env
  seed_hubspot.py                ← 15 companies, 30 deliberately messy deals
  reset.py                       ← deletes everything tagged seed_batch=demo
templates/                       ← proposal (mirror of the Google Doc), email, case studies, plan checklists
scripts/n8n_deploy.py            ← pushes the generated workflows through the n8n API
sql/automation_runs.sql          ← run log table + pipeline_health_daily view
docker/render.yaml               ← Render free blueprint
docker/docker-compose.yml        ← local n8n + Postgres
tests/                           ← node --test
```

## Setup

You need Python 3.10+, Node 20+, and accounts for HubSpot (developer), Slack, Google, Supabase, and optionally Stripe.

### 1. HubSpot

1. Create a free HubSpot account, then go to **Development → Testing → Test Accounts → Create developer test account**. Do the rest inside the test account.
2. Create an API token. HubSpot no longer allows new *private apps*, so use a **Service Key**, which is the same `pat-…` Bearer token: **Development → Keys → Service keys → Create service key** (some accounts show it under Settings → Integrations → Service Keys). Scopes:
   `crm.objects.deals.read/write`, `crm.objects.companies.read/write`, `crm.objects.contacts.read/write`,
   `crm.schemas.deals.read/write`, `crm.schemas.companies.write`, `crm.schemas.contacts.write`, `crm.objects.owners.read`,
   plus any task, note or pipeline scopes your account lists.
3. Run `cp .env.example .env` and set `HUBSPOT_TOKEN`.
4. Run setup and seed:

   ```bash
   python3 -m venv .venv && source .venv/bin/activate
   ```

   ```bash
   pip install -r seed/requirements.txt
   ```

   ```bash
   python seed/setup_hubspot.py
   ```

   Paste the printed `HUBSPOT_PORTAL_ID`, `HUBSPOT_PIPELINE_ID`, `STAGE_*` and `ASSOC_*` lines into `.env`. The script also lists owner IDs for `OWNER_SLACK_MAP`.

   ```bash
   python seed/seed_hubspot.py --dry-run
   ```

   ```bash
   python seed/seed_hubspot.py
   ```

   The seed prints links to the four demo deals used in [Try it](#try-it).

### 2. Slack

Create a Slack app with a bot token (`chat:write`, `im:write`), install it, and invite the bot to your digest, `#new-customer` and `#automation-alerts` channels. Put the channel IDs in `.env`.

### 3. Google

1. Create a Google Doc from [templates/proposal_template.md](templates/proposal_template.md), keeping the `{{placeholders}}` exactly. Put its ID in `PROPOSAL_TEMPLATE_DOC_ID`, and optionally a `Proposals` folder ID in `PROPOSALS_FOLDER_ID`.
2. For Sheets invoices, create a sheet with a tab named `Invoices` and paste [templates/invoices_sheet_header.csv](templates/invoices_sheet_header.csv) as row 1. Put its ID in `INVOICES_SHEET_ID`.
3. Create a Google Cloud OAuth client with the Drive, Docs, Gmail and Sheets APIs enabled, for the n8n credentials below. While the OAuth app is in *Testing* mode, Google expires the sign-ins after 7 days, so reconnect the Google credentials in n8n before a demo.

### 4. Supabase

Run [sql/automation_runs.sql](sql/automation_runs.sql) in the SQL editor. Use the **session-mode pooler** connection details for n8n's database (port 5432).

### 5. Host n8n

**Render free.** Render → New → Blueprint → this repo, with blueprint path `docker/render.yaml`. Fill in the prompted values (Supabase connection, `N8N_HOST`, `WEBHOOK_URL`, and the workflow config from `.env`). Then:

- Set up a free [cron-job.org](https://cron-job.org) job that hits `https://<service>.onrender.com/healthz` every 10 minutes. A sleeping free instance doesn't run Schedule Triggers, so without this the polls and the 09:00 digest won't fire.
- n8n stores everything in Supabase (schema `n8n`), so restarts lose nothing. Never change `N8N_ENCRYPTION_KEY` after the first start.
- The free plan has 512 MB of RAM. The blueprint caps n8n's heap and turns off n8n modules this project doesn't use, which brings boot memory down to about 480 MB. One side effect: n8n logs "Trusted source discovery failed" every 5 minutes, which is harmless. For anything long-running, use a paid instance.

**Local Docker.**

```bash
docker compose -f docker/docker-compose.yml --env-file .env up -d
```

Open http://localhost:5678. This uses a local Postgres and creates `automation_runs` automatically. Polling doesn't need a public URL; add `--profile tunnel` with a Cloudflare tunnel token if you want one.

### 6. n8n credentials

Create these in n8n (Credentials → New). The names are suggestions. After importing, open each node with a red credential warning and pick the one it needs.

| Credential type | Used by | Notes |
|---|---|---|
| **Header Auth** | all HubSpot nodes | Name `Authorization`, value `Bearer <service key>` |
| **Slack API** | Slack posts | bot token |
| **Google Drive OAuth2 API** | copy + share proposal | |
| **Google Docs OAuth2 API** | fill proposal | |
| **Gmail OAuth2** | recap draft | scope must allow drafts (`gmail.compose`) |
| **Google Sheets OAuth2 API** | Sheets invoices | |
| **Stripe API** | Stripe invoices | `sk_test_…` only |
| **Postgres** | "Log run" nodes | Supabase connection (or `postgres`/`n8n` locally) |

### 7. Import and wire up

1. Workflows → Import from file → each file in `workflows/`.
2. Assign the credentials as above.
3. Open **WF1, WF2 and WF3** → Settings → **Error workflow** → *WF-ERR — Automation alerts*, and **activate WF-ERR**. n8n 2.x only runs error workflows that are active.

   Or do steps 1–3 through the API: create the credentials in n8n, add `N8N_API_KEY` to `.env`, then run `python scripts/n8n_deploy.py`. Re-run it after every `npm run build`.
4. Run WF1 with the manual trigger, then activate WF1–3.

## Try it

After seeding:

1. **WF1.** Run it manually. The digest appears in Slack. Click through to a flagged deal: its `hygiene_flags` field lists the issues.
2. **WF2.** Move **Acme Analytics – Growth** to *Demo done*. Within 5 minutes you get the Gmail draft, the filled proposal, a task due in 3 days and a Slack DM. Move it away and back: nothing duplicates. **Quillstack – Starter** shows the branch for a deal with no contact email.
3. **WF3.** Move **Orbit HR – Custom** to *Closed won*. It's blocked (no plan tier, no billing cycle), and you get one Slack DM. Fill in the fields, and the next poll creates the checklist, the invoice and the `#new-customer` post. **Lumen Ledger – Growth** goes straight through.

To start over: `python seed/reset.py`, then `python seed/seed_hubspot.py`.

## Design notes and caveats

- **Plan tiers and prices are placeholders.** Starter / Growth / Enterprise in ₹, with an 18% GST line on invoices. Tiers, onboarding tasks and case-study links live in `templates/*.json`. The currency and tax rate are set in `workflows/src/lib/handoff.js`.
- **Overlapping runs can duplicate.** The "already handled" flag is written at the end of a run, which takes 10–20 seconds on a small instance. If a scheduled poll and a manual run pick up the same deal at the same time, both process it. Sequential runs are safe. The fix is to claim the deal with an atomic lock before doing any work, plus a Stripe idempotency key.
- **The stale check uses a custom `last_touch_date`.** HubSpot calculates `notes_last_updated` itself and doesn't let the API backdate it, so seeded "stale" deals would never look stale. The seed sets `last_touch_date`, and WF1 checks it. For a real portal, set `STALE_PROPERTY=notes_last_updated`.
- **WF2 with no contact email** still sets `autopilot_followup_at`. Otherwise it would create a new "add a contact" task every 5 minutes. After adding the contact, clear that field on the deal to re-run.
- **`hygiene_flags` is only written for flagged deals.** A deal that gets fixed keeps its old flags until it's flagged again or cleared by hand.
- **Stripe mode** creates a draft (`auto_advance=false`) INR invoice with a separate GST line. Draft invoices have no number yet, so the Slack post shows the Stripe invoice ID and the dashboard link.
- **HubSpot search is eventually consistent.** It can lag a few seconds behind writes, which the 5-minute poll interval absorbs.
- All seeded contacts use `*.example.com` email addresses, which are reserved and can't receive mail.

## Development

The workflow JSON is generated, so don't hand-edit it. Change `workflows/src/lib/*.js`, `templates/*` or `workflows/src/build.mjs`, then run:

```bash
npm run build
```

```bash
npm test
```

`npm test` checks the classifier against the seed data (every messy deal flagged, no clean one flagged), the digest grouping, the invoice maths, the MIME encoding, and that every Code node compiles. If you change the seed spec, regenerate the fixture with `npm run fixture`.

If you edit a workflow in the n8n UI instead, export it (⋯ → Download), **strip the credentials**, and port the change back to `build.mjs` so the next build doesn't overwrite it.

## Next steps

- HubSpot webhooks (`deal.propertyChange` on `dealstage`) through a developer app, for real-time triggers.
- An atomic claim before each handoff, so overlapping runs can't duplicate.
- A weekly pipeline health trend from the `pipeline_health_daily` view.
- Lead-research enrichment and signal scores feeding deal priority.
- An LLM-written demo recap from call notes, still drafted for human review.
