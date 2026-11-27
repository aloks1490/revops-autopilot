"""Seed the HubSpot test account with a deliberately messy pipeline.

15 companies, 1–2 contacts each, 30 deals in the "Bitscale Demo" pipeline:
  * 8 deals with no amount
  * 6 with no close date, 3 with a close date in the past (still open)
  * 7 with no next step
  * 6 stale (last_touch_date 30–60 days ago)
  * 4 clean deals in "Proposal sent" or later (control group)
plus the demo "heroes" used in the Loom (see HEROES below).

Everything is tagged seed_batch=demo so reset.py can remove it.

    python seed/seed_hubspot.py --dry-run          # print the plan, no API calls
    python seed/seed_hubspot.py --dry-run --dump tests/fixtures/seed_deals.json
    python seed/seed_hubspot.py                    # create it in HubSpot
"""
from __future__ import annotations

import argparse
import json
import random
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

SEED = 42
SEED_BATCH = "demo"
DAY = timedelta(days=1)

# Stage keys → labels in the pipeline created by setup_hubspot.py
STAGE_LABELS = {
    "new_lead": "New lead",
    "discovery": "Discovery call",
    "demo_done": "Demo done",
    "proposal_sent": "Proposal sent",
    "negotiation": "Negotiation",
    "closed_won": "Closed won",
    "closed_lost": "Closed lost",
}
OPEN_STAGES = ["new_lead", "discovery", "proposal_sent", "negotiation"]

# (name, locale for contact names). Fictional names.
COMPANIES = [
    ("Acme Analytics", "en_US"),
    ("Lumen Ledger", "en_US"),
    ("Orbit HR", "en_IN"),
    ("Quillstack", "en_IN"),
    ("Northwind AI", "en_US"),
    ("Nimbus Ops", "en_US"),
    ("Ferngrid", "en_US"),
    ("Tidewell Data", "en_US"),
    ("Paperkite", "en_IN"),
    ("Sutra Billing", "en_IN"),
    ("Dhruv Metrics", "en_IN"),
    ("Indus Signal", "en_IN"),
    ("Cobaltine", "en_US"),
    ("Meridian Stack", "en_US"),
    ("Saffron Desk", "en_IN"),
]
NO_CONTACT_COMPANIES = {"Quillstack"}   # WF2 "no contact email" branch
TWO_CONTACT_COMPANIES = {"Acme Analytics", "Northwind AI", "Paperkite", "Indus Signal", "Meridian Stack"}

NEXT_STEPS = [
    "Send security questionnaire", "Book technical deep-dive", "Share pricing for 20 seats",
    "Intro to their RevOps lead", "Confirm budget owner", "Run pilot on their ICP list",
    "Send order form", "Legal review of MSA",
]

TIER_AMOUNTS = {"Starter": (60_000, 150_000), "Growth": (200_000, 480_000), "Enterprise": (800_000, 1_800_000)}
TIER_SEATS = {"Starter": (3, 8), "Growth": (10, 25), "Enterprise": (40, 150)}

# Demo heroes: clean for WF1, each set up for one Loom moment.
HEROES = [
    # WF2 happy path: drag to "Demo done" → draft, proposal, task, Slack.
    dict(key="hero_wf2", company="Acme Analytics", stage="discovery", tier="Growth", cycle="Annual", seats=15,
         amount=360_000, next_step="Demo with their SDR team", role="WF2: drag to Demo done"),
    # WF2 no-email branch: company has no contacts.
    dict(key="hero_wf2_noemail", company="Quillstack", stage="discovery", tier="Starter", cycle="Monthly", seats=5,
         amount=90_000, next_step="Demo for founder", role="WF2: no contact email branch"),
    # WF3 happy path (also part of the clean control group).
    dict(key="hero_wf3", company="Lumen Ledger", stage="negotiation", tier="Growth", cycle="Annual", seats=15,
         amount=360_000, next_step="Send order form", role="WF3: mark Closed won", control=True),
    # WF3 validation gate: no plan_tier / billing_cycle (also clean for WF1).
    dict(key="hero_wf3_blocked", company="Orbit HR", stage="negotiation", tier=None, cycle=None, seats=25,
         amount=900_000, next_step="Legal review of MSA", role="WF3: blocked until plan_tier + billing_cycle are set",
         control=True),
]

# 21 messy open deals. Counts per issue match the plan exactly (asserted below).
MESSY = [
    {"missing_amount"},
    {"missing_amount", "missing_close_date"},
    {"missing_amount"},
    {"missing_amount", "missing_next_step"},
    {"missing_amount"},
    {"missing_amount", "stale"},
    {"missing_amount"},
    {"missing_amount", "missing_close_date"},
    {"missing_close_date"},
    {"missing_close_date", "missing_next_step"},
    {"missing_close_date"},
    {"missing_close_date", "stale"},
    {"overdue_close_date"},
    {"overdue_close_date", "missing_next_step"},
    {"overdue_close_date"},
    {"missing_next_step"},
    {"missing_next_step", "stale"},
    {"missing_next_step"},
    {"missing_next_step", "stale", "@demo_done"},   # already in Demo done, WF2 already ran
    {"stale"},
    {"stale"},
]
EXPECTED_COUNTS = {"missing_amount": 8, "missing_close_date": 6, "overdue_close_date": 3,
                   "missing_next_step": 7, "stale": 6}


def slug(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", name.lower())


def iso_day(d: datetime) -> str:
    return d.strftime("%Y-%m-%d")


def iso_dt(d: datetime) -> str:
    return d.strftime("%Y-%m-%dT%H:%M:%S.000Z")


def build_plan(now: datetime, demo_email: str | None = None) -> dict:
    """Pure function: returns companies, contacts and deals to create."""
    from faker import Faker

    rng = random.Random(SEED)
    fakers = {loc: Faker(loc) for loc in ("en_US", "en_IN")}
    for f in fakers.values():
        f.seed_instance(SEED)

    companies, contacts = [], []
    for name, locale in COMPANIES:
        domain = f"{slug(name)}.example.com"  # example.com is reserved (RFC 2606): mail can't reach real people; HubSpot rejects bare .example
        companies.append({"key": name, "properties": {"name": name, "domain": domain, "seed_batch": SEED_BATCH}})
        n = 0 if name in NO_CONTACT_COMPANIES else 2 if name in TWO_CONTACT_COMPANIES else 1
        for i in range(n):
            first, last = fakers[locale].first_name(), fakers[locale].last_name()
            email = f"{slug(first)}.{slug(last)}@{domain}"
            if demo_email and i == 0 and name in ("Acme Analytics", "Lumen Ledger"):
                # Plus-addressed so the Loom's Gmail draft goes to your inbox while
                # each contact keeps a unique email (HubSpot requires that).
                user, _, host = demo_email.lower().partition("@")
                email = f"{user}+{slug(name)}@{host}"
            contacts.append({"key": f"{name}#{i}", "company": name, "properties": {
                "firstname": first, "lastname": last, "email": email,
                "jobtitle": rng.choice(["Head of Sales", "VP Growth", "RevOps Manager", "Founder", "SDR Lead"]),
                "seed_batch": SEED_BATCH,
            }})

    def tier_values(tier: str) -> tuple[int, int]:
        lo, hi = TIER_AMOUNTS[tier]
        slo, shi = TIER_SEATS[tier]
        return round(rng.randint(lo, hi) / 5000) * 5000, rng.randint(slo, shi)

    def base_props(name: str, stage: str, tier: str | None, cycle: str | None, seats, amount, next_step) -> dict:
        created = now - rng.randint(25, 90) * DAY
        props = {
            "dealname": name,
            "dealstage": stage,  # stage key; resolved to an ID before upload
            "createdate": iso_dt(created),
            "closedate": iso_dt(now + rng.randint(10, 60) * DAY),
            "last_touch_date": iso_day(now - rng.randint(0, 7) * DAY),
            "seed_batch": SEED_BATCH,
        }
        if tier:
            props["plan_tier"] = tier
        if cycle:
            props["billing_cycle"] = cycle
        if seats is not None:
            props["seats"] = str(seats)
        if amount is not None:
            props["amount"] = str(amount)
        if next_step:
            props["hs_next_step"] = next_step
        return props

    deals = []
    for h in HEROES:
        tier_label = h["tier"] or "Custom"
        props = base_props(f"{h['company']} – {tier_label}", h["stage"], h["tier"], h["cycle"], h["seats"], h["amount"], h["next_step"])
        deals.append({"key": h["key"], "company": h["company"], "role": h["role"], "issues": [],
                      "control": bool(h.get("control")), "properties": props})

    # Two more clean control deals in "Proposal sent".
    control_companies = ["Northwind AI", "Meridian Stack"]
    for i, company in enumerate(control_companies):
        tier = "Enterprise" if i == 0 else "Growth"
        amount, seats = tier_values(tier)
        props = base_props(f"{company} – {tier}", "proposal_sent", tier, "Annual", seats, amount, rng.choice(NEXT_STEPS))
        deals.append({"key": f"control_{i}", "company": company, "role": "control (clean)", "issues": [],
                      "control": True, "properties": props})

    # One clean early-stage deal so the pipeline isn't all mess.
    amount, seats = tier_values("Starter")
    deals.append({"key": "clean_new_lead", "company": "Ferngrid", "role": "clean", "issues": [], "control": False,
                  "properties": base_props("Ferngrid – Starter", "new_lead", "Starter", "Monthly", seats, amount, "Qualify on intro call")})

    messy_companies = [c for c, _ in COMPANIES if c not in {"Acme Analytics", "Lumen Ledger", "Orbit HR", "Quillstack"}]
    for i, spec in enumerate(MESSY):
        company = messy_companies[i % len(messy_companies)]
        tier = rng.choice(["Starter", "Growth", "Growth", "Enterprise"])
        amount, seats = tier_values(tier)
        stage = "demo_done" if "@demo_done" in spec else OPEN_STAGES[i % len(OPEN_STAGES)]
        issues = sorted(s for s in spec if not s.startswith("@"))
        props = base_props(f"{company} – {tier} #{i + 1}", stage, tier, rng.choice(["Monthly", "Annual"]), seats,
                           None if "missing_amount" in spec else amount,
                           None if "missing_next_step" in spec else rng.choice(NEXT_STEPS))
        if "missing_close_date" in spec:
            props.pop("closedate")
        if "overdue_close_date" in spec:
            props["closedate"] = iso_dt(now - rng.randint(5, 20) * DAY)
        if "stale" in spec:
            props["last_touch_date"] = iso_day(now - rng.randint(30, 60) * DAY)
        if stage == "demo_done":
            props["autopilot_followup_at"] = iso_dt(now - 20 * DAY)  # WF2 already handled it
        deals.append({"key": f"messy_{i + 1}", "company": company, "role": "messy", "issues": issues,
                      "control": False, "properties": props})

    # Closed deals: never flagged by WF1, never re-processed by WF2/WF3.
    amount, seats = tier_values("Growth")
    won = base_props("Tidewell Data – Growth (won)", "closed_won", "Growth", "Annual", seats, amount, "Onboarding")
    won["closedate"] = iso_dt(now - 12 * DAY)
    won["autopilot_handoff_at"] = iso_dt(now - 12 * DAY)
    deals.append({"key": "closed_won", "company": "Tidewell Data", "role": "closed won (already handed off)",
                  "issues": [], "control": False, "properties": won})
    amount, seats = tier_values("Starter")
    lost = base_props("Cobaltine – Starter (lost)", "closed_lost", "Starter", "Monthly", seats, amount, None)
    lost["closedate"] = iso_dt(now - 30 * DAY)
    lost["last_touch_date"] = iso_day(now - 45 * DAY)  # stale but closed: must NOT be flagged
    deals.append({"key": "closed_lost", "company": "Cobaltine", "role": "closed lost", "issues": [],
                  "control": False, "properties": lost})

    check_plan(deals, companies)
    return {"companies": companies, "contacts": contacts, "deals": deals}


def check_plan(deals: list[dict], companies: list[dict]) -> None:
    assert len(companies) == 15, len(companies)
    assert len(deals) == 30, len(deals)
    counts = {k: sum(k in d["issues"] for d in deals) for k in EXPECTED_COUNTS}
    assert counts == EXPECTED_COUNTS, counts
    controls = [d for d in deals if d["control"]]
    assert len(controls) == 4 and all(d["properties"]["dealstage"] in ("proposal_sent", "negotiation") for d in controls)


def print_plan(plan: dict) -> None:
    print(f"{len(plan['companies'])} companies, {len(plan['contacts'])} contacts, {len(plan['deals'])} deals\n")
    for d in plan["deals"]:
        p = d["properties"]
        amount = p.get("amount", "—")
        print(f"  {d['key']:<18} {p['dealname']:<36} {p['dealstage']:<14} ₹{amount:<9} "
              f"{', '.join(d['issues']) or d['role']}")


def dump_fixture(plan: dict, now: datetime, path: Path) -> None:
    """Deals in HubSpot search-response shape, for the JS hygiene test."""
    results = []
    for i, d in enumerate(plan["deals"], start=1):
        props = dict(d["properties"], pipeline="PIPELINE", hubspot_owner_id="1")
        results.append({"id": str(1000 + i), "properties": props})
    flagged = [str(1000 + i) for i, d in enumerate(plan["deals"], start=1) if d["issues"]]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "generated_at_ms": int(now.timestamp() * 1000),
        "expected_flagged_ids": flagged,
        "expected_counts": EXPECTED_COUNTS,
        "results": results,
    }, indent=2) + "\n")
    print(f"\nwrote {path}")


def upload(plan: dict) -> None:
    from hs_client import HubSpotError, assoc, client, env
    from setup_hubspot import PIPELINE_LABEL

    hs = client()
    pipeline = hs.find_pipeline(PIPELINE_LABEL)
    if not pipeline:
        raise SystemExit(f"Pipeline '{PIPELINE_LABEL}' not found. Run seed/setup_hubspot.py first.")
    stage_ids = {s["label"]: s["id"] for s in pipeline["stages"]}
    owner_id = env("HUBSPOT_OWNER_ID") or (hs.get("/crm/v3/owners", params={"limit": 1}).get("results") or [{}])[0].get("id")

    tagged = {"filterGroups": [{"filters": [{"propertyName": "seed_batch", "operator": "EQ", "value": SEED_BATCH}]}]}
    for obj in ("deals", "contacts", "companies"):
        existing = hs.search_all(obj, dict(tagged, properties=["hs_object_id"]))
        if existing:
            raise SystemExit(f"{len(existing)} seeded {obj} already exist. Run seed/reset.py first.")

    created = hs.batch("companies", "create", [{"properties": c["properties"]} for c in plan["companies"]])
    company_ids = {r["properties"]["name"]: r["id"] for r in created}
    print(f"+ {len(company_ids)} companies")

    contact_inputs = [{"properties": c["properties"], "associations": [assoc(company_ids[c["company"]], 1)]}
                      for c in plan["contacts"]]
    created = hs.batch("contacts", "create", contact_inputs)
    by_email = {r["properties"]["email"]: r["id"] for r in created}
    contacts_by_company: dict[str, list[str]] = {}
    for c in plan["contacts"]:
        contacts_by_company.setdefault(c["company"], []).append(by_email[c["properties"]["email"]])
    print(f"+ {len(created)} contacts")

    deal_inputs = []
    for d in plan["deals"]:
        props = dict(d["properties"])
        props["pipeline"] = pipeline["id"]
        props["dealstage"] = stage_ids[STAGE_LABELS[props["dealstage"]]]
        if owner_id:
            props["hubspot_owner_id"] = str(owner_id)
        associations = [assoc(company_ids[d["company"]], 5)]  # deal → company (primary)
        associations += [assoc(cid, 3) for cid in contacts_by_company.get(d["company"], [])[:1]]  # deal → contact
        deal_inputs.append({"properties": props, "associations": associations})
    try:
        created = hs.batch("deals", "create", deal_inputs)
    except HubSpotError as e:
        if "createdate" not in e.body:
            raise
        print("! HubSpot refused createdate; retrying without it (WF3's 'closed in N days' will show 0)")
        for i in deal_inputs:
            i["properties"].pop("createdate", None)
        created = hs.batch("deals", "create", deal_inputs)
    print(f"+ {len(created)} deals in '{PIPELINE_LABEL}'")

    portal = env("HUBSPOT_PORTAL_ID")
    by_name = {r["properties"]["dealname"]: r["id"] for r in created}
    print("\nDemo heroes:")
    for d in plan["deals"]:
        if d["key"].startswith("hero"):
            did = by_name.get(d["properties"]["dealname"])
            link = f"https://app.hubspot.com/contacts/{portal}/deal/{did}" if portal else did
            print(f"  {d['role']:<55} {d['properties']['dealname']}  {link}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dry-run", action="store_true", help="print the plan without calling HubSpot")
    ap.add_argument("--dump", type=Path, help="with --dry-run: write deals as a JSON test fixture")
    args = ap.parse_args()

    from hs_client import env, load_env
    load_env()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    plan = build_plan(now, env("DEMO_CONTACT_EMAIL"))
    print_plan(plan)
    if args.dry_run:
        if args.dump:
            dump_fixture(plan, now, args.dump)
        return
    upload(plan)


if __name__ == "__main__":
    main()
