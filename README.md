# RevOps Autopilot

Three sales-ops automations on **HubSpot + n8n + Slack** that close the three places a founder-led sales motion usually leaks revenue: stale deals in the CRM, follow-ups that slip after a demo, and a manual handoff once a deal is won.

| # | Workflow | What it does | The leak it closes |
|---|---|---|---|
| 1 | **Pipeline hygiene** | Every morning at 09:00 IST, finds open deals with no amount, no close date, an overdue close date, no next step, or no activity in 14 days, and posts a Slack digest grouped by funnel stage, closest to cash first. | Forecasts built on deals nobody is working |
| 2 | **Demo done → follow-up** | When a deal reaches *Demo done*: fills a proposal Google Doc, drafts the recap email in Gmail, creates a follow-up task due in 3 days, and pings the owner. | The prospect cools while the recap and proposal wait |
| 3 | **Closed won → handoff** | When a deal is won: checks plan/billing fields, creates the onboarding checklist for the plan tier, drafts the invoice (Google Sheets or Stripe test mode), marks the company a customer, and announces it in `#new-customer`. | A new customer waits on invoicing and onboarding |

Loom: _add link_

## Architecture

```
HubSpot (developer test account)
   │  deals, companies, contacts, tasks, notes
   ▼
n8n (Render free + Supabase Postgres, or local Docker)
   ├─ WF1  Schedule 09:00 IST ──► HubSpot search (5 OR'ed rules) ──► Slack digest
   ├─ WF2  Poll every 5 min ────► "Demo done" deals ──► Doc + Gmail draft + task + Slack
   ├─ WF3  Poll every 5 min ────► "Closed won" deals ──► gate ──► checklist + invoice + #new-customer
   └─ WF-ERR Error workflow ────► Slack #automation-alerts
   │
   ▼
Supabase Postgres: n8n's own database (schema n8n) + automation_runs audit log
```

**Polling, not webhooks.** HubSpot webhooks need a public developer app with OAuth, and a free host may be asleep when one fires. Polling every 5 minutes survives cold starts and is fine for a demo.

**Nothing fires twice.** WF2 and WF3 write a timestamp back to the deal (`autopilot_followup_at`, `autopilot_handoff_at`), and the poll skips deals that already have it. Dragging a deal back and forth doesn't create duplicates.

**Drafts, not sends.** WF2 creates a Gmail *draft*. In founder-led sales a person reads it before it goes out. `AUTOSEND=true` switches it to sending.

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
sql/automation_runs.sql
docker/render.yaml               ← Render free blueprint
docker/docker-compose.yml        ← local n8n + Postgres
tests/                           ← node --test
```

## Setup

You need: Python 3.10+, Node 20+, and accounts for HubSpot (developer), Slack, Google, Supabase, and optionally Stripe.

### 1. HubSpot

1. Create a free HubSpot account, then **Development → Testing → Test Accounts → Create developer test account**. Do the rest inside the test account.
2. Create an API token. HubSpot stopped allowing new *private apps* in Oct 2026; use a **Service Key** instead (same `pat-…` Bearer token): **Development → Keys → Service keys → Create service key** (some accounts show it under Settings → Integrations → Service Keys). Scopes:
   `crm.objects.deals.read/write`, `crm.objects.companies.read/write`, `crm.objects.contacts.read/write`,
   `crm.schemas.deals.read/write`, `crm.schemas.companies.write`, `crm.schemas.contacts.write`, `crm.objects.owners.read`,
   plus any task / note / pipeline scopes your account lists.
3. `cp .env.example .env` and set `HUBSPOT_TOKEN`.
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

   Paste the printed `HUBSPOT_PORTAL_ID`, `HUBSPOT_PIPELINE_ID`, `STAGE_*` and `ASSOC_*` lines into `.env`. It also lists owner IDs for `OWNER_SLACK_MAP`.

   ```bash
   python seed/seed_hubspot.py --dry-run
   ```

   ```bash
   python seed/seed_hubspot.py
   ```

   The seed prints links to the four "hero" deals used in the Loom.

### 2. Slack

Create a Slack app with a bot token (`chat:write`, `im:write`), install it, and invite the bot to your digest, `#new-customer` and `#automation-alerts` channels. Put the channel IDs in `.env`.

### 3. Google

1. Create a Google Doc from [templates/proposal_template.md](templates/proposal_template.md). Keep the `{{placeholders}}` exactly. Put its ID in `PROPOSAL_TEMPLATE_DOC_ID` (and optionally a `Proposals` folder ID in `PROPOSALS_FOLDER_ID`).
2. For Sheets invoices: create a sheet with a tab named `Invoices` and paste [templates/invoices_sheet_header.csv](templates/invoices_sheet_header.csv) as row 1. Put its ID in `INVOICES_SHEET_ID`.
3. Create a Google Cloud OAuth client (Drive, Docs, Gmail, Sheets APIs enabled) for the n8n credentials below.

### 4. Supabase

Run [sql/automation_runs.sql](sql/automation_runs.sql) in the SQL editor. Use the **session-mode pooler** connection details for n8n's database (port 5432).

### 5. Host n8n

**Render free (default).** Render → New → Blueprint → this repo, blueprint path `docker/render.yaml`. Fill the prompted values (Supabase connection, `N8N_HOST`, `WEBHOOK_URL`, and the workflow config from `.env`). Then:

- Set up a free [cron-job.org](https://cron-job.org) job hitting `https://<service>.onrender.com/healthz` every 10 minutes. A sleeping free instance doesn't run Schedule Triggers, so without this the polls and the 09:00 digest won't fire.
- The free plan's monthly instance hours are mostly used by staying always-on, and they're shared with any other free services in the same workspace.
- n8n stores everything in Supabase (schema `n8n`), so restarts lose nothing. Never change `N8N_ENCRYPTION_KEY` after first start.

If the demo needs to stay up past the build week, move to Render Starter (~$7/mo) or an Oracle Cloud Always Free VM.

**Local Docker (for recording the Loom).**

```bash
docker compose -f docker/docker-compose.yml --env-file .env up -d
```

Open http://localhost:5678. This uses a local Postgres and creates `automation_runs` automatically. Polling doesn't need a public URL; add `--profile tunnel` with a Cloudflare tunnel token if you want one.

### 6. n8n credentials

Create these in n8n (Credentials → New). Names are suggestions; after import, open each HTTP node with a red credential warning and pick the one it needs.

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
2. Assign credentials as above.
3. Open **WF1, WF2 and WF3** → Settings → **Error workflow** → *WF-ERR — Automation alerts*, and **activate WF-ERR** (n8n 2.x only runs active workflows as error workflows).

   Or do steps 1–3 with the API: create the credentials in n8n, add `N8N_API_KEY` to `.env`, then `python scripts/n8n_deploy.py` (re-run it after every `npm run build`).
4. Run WF1 with the manual trigger. Then activate WF1–3.

## Demo script (Loom, ~3 min)

1. **Hook.** Three places founder-led sales leaks revenue, one system that closes them, running live.
2. **WF1.** Show the messy pipeline → run the hygiene check → digest appears in Slack → click through to a flagged deal (its `hygiene_flags` field shows the issues).
3. **WF2.** Drag **Acme Analytics – Growth** to *Demo done* → within 5 minutes: Gmail draft, filled proposal, task due in 3 days, Slack ping. Drag it away and back: nothing duplicates. Bonus: **Quillstack – Starter** shows the "no contact email" branch.
4. **WF3.** Mark **Orbit HR – Custom** as won → it's blocked (no plan tier, no billing cycle) with one Slack alert. Fill the fields → the next poll creates the checklist, invoice and `#new-customer` post. **Lumen Ledger – Growth** goes straight through.
5. **Close.** How it plugs into lead research and signal scoring upstream.

To re-record: `python seed/reset.py`, then `python seed/seed_hubspot.py`.

## Design notes and honest caveats

- **Stale check uses a custom `last_touch_date`.** HubSpot doesn't let the API backdate `notes_last_updated`, so seeded "stale" deals would never look stale. The seed sets `last_touch_date`, and WF1 checks it. For a real portal, set `STALE_PROPERTY=notes_last_updated`.
- **WF3 alerts once per problem.** The plan's validation gate would re-alert and re-create the owner task on every 5-minute poll. WF3 stores the missing fields in `autopilot_handoff_blocked` and only alerts again when that list changes. It still doesn't set `autopilot_handoff_at`, so the deal goes through on the first poll after it's fixed.
- **WF2 with no contact email** sets `autopilot_followup_at` (otherwise it would create a new "add a contact" task every 5 minutes). After adding the contact, clear that field on the deal to re-run.
- **`hygiene_flags` is written for flagged deals only.** A deal that gets fixed keeps its old flags until it's flagged again or cleared by hand.
- **Stripe mode** creates a draft (`auto_advance=false`) INR invoice with a separate GST 18% line. Draft invoices have no number yet, so the Slack post shows the Stripe invoice ID and the dashboard link.
- **Search is eventually consistent.** HubSpot search can lag a few seconds behind writes, which the 5-minute poll interval absorbs.
- All seeded contacts use `*.example.com` email domains (reserved, no real mailboxes), which can't receive mail.

## Development

The workflow JSON is generated, so don't hand-edit it. Change `workflows/src/lib/*.js`, `templates/*` or `workflows/src/build.mjs`, then:

```bash
npm run build
```

```bash
npm test
```

`npm test` checks the classifier against the seed data (every messy deal flagged, no clean one), the invoice maths, the MIME encoding, and that every Code node compiles. If you change the seed spec, regenerate the fixture with `npm run fixture`.

If you edit a workflow in the n8n UI instead, export it (⋯ → Download), **strip credentials**, and port the change back to `build.mjs` so the next build doesn't overwrite it.

## Next steps

- HubSpot webhooks (`deal.propertyChange` on `dealstage`) through a developer app, for real-time triggers.
- Weekly pipeline health trend from `pipeline_health_daily` (already in the SQL).
- Feed lead-research enrichment and signal scores into deal priority.
- LLM-written demo recap from call notes, still drafted for human review.
