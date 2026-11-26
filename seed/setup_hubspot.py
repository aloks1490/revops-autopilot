"""One-time HubSpot setup for the RevOps Autopilot demo.

Creates (or reuses) the "Bitscale Demo" deal pipeline and the custom
properties from the plan, checks the built-in property names, looks up the
association type IDs, and prints the values to paste into .env / n8n.

    python seed/setup_hubspot.py            # create what's missing, print env
    python seed/setup_hubspot.py --check    # read-only: report what's missing

Safe to re-run: existing pipelines and properties are left alone.
"""
from __future__ import annotations

import argparse

from hs_client import HubSpotError, client

PIPELINE_LABEL = "Bitscale Demo"
STAGES = [
    # (label, probability, closed, env name)
    ("New lead", "0.05", False, "STAGE_NEW_LEAD"),
    ("Discovery call", "0.15", False, "STAGE_DISCOVERY"),
    ("Demo done", "0.4", False, "STAGE_DEMO_DONE"),
    ("Proposal sent", "0.6", False, "STAGE_PROPOSAL_SENT"),
    ("Negotiation", "0.8", False, "STAGE_NEGOTIATION"),
    ("Closed won", "1.0", True, "STAGE_CLOSED_WON"),
    ("Closed lost", "0.0", True, "STAGE_CLOSED_LOST"),
]

DEAL_GROUP = {"name": "autopilot", "label": "RevOps Autopilot", "displayOrder": -1}


def enum_options(values: list[str]) -> list[dict]:
    return [{"label": v, "value": v, "displayOrder": i, "hidden": False} for i, v in enumerate(values)]


PROPERTIES = {
    "deals": [
        {"name": "plan_tier", "label": "Plan tier", "type": "enumeration", "fieldType": "select",
         "options": enum_options(["Starter", "Growth", "Enterprise"])},
        {"name": "billing_cycle", "label": "Billing cycle", "type": "enumeration", "fieldType": "select",
         "options": enum_options(["Monthly", "Annual"])},
        {"name": "seats", "label": "Seats", "type": "number", "fieldType": "number"},
        {"name": "last_touch_date", "label": "Last touch date", "type": "date", "fieldType": "date",
         "description": "Seedable stand-in for notes_last_updated (which the API can't backdate). WF1's stale check uses it."},
        {"name": "autopilot_followup_at", "label": "Autopilot: follow-up created at", "type": "datetime", "fieldType": "date",
         "description": "WF2 idempotency flag. Clear it to re-run the follow-up."},
        {"name": "autopilot_proposal_url", "label": "Autopilot: proposal URL", "type": "string", "fieldType": "text"},
        {"name": "autopilot_handoff_at", "label": "Autopilot: handoff done at", "type": "datetime", "fieldType": "date",
         "description": "WF3 idempotency flag. Clear it to re-run the handoff."},
        {"name": "autopilot_invoice_url", "label": "Autopilot: invoice URL", "type": "string", "fieldType": "text"},
        {"name": "autopilot_handoff_blocked", "label": "Autopilot: handoff blocked (missing fields)", "type": "string", "fieldType": "text",
         "description": "Set by WF3's validation gate so it alerts once per set of missing fields, not every poll."},
        {"name": "hygiene_flags", "label": "Hygiene flags", "type": "string", "fieldType": "text",
         "description": "Issues found by the last WF1 run."},
        {"name": "seed_batch", "label": "Seed batch", "type": "string", "fieldType": "text", "groupName": "dealinformation",
         "description": "Tags demo seed data so reset.py can delete it."},
    ],
    "companies": [
        {"name": "customer_since", "label": "Customer since", "type": "date", "fieldType": "date", "groupName": "companyinformation"},
        {"name": "seed_batch", "label": "Seed batch", "type": "string", "fieldType": "text", "groupName": "companyinformation"},
    ],
    "contacts": [
        {"name": "seed_batch", "label": "Seed batch", "type": "string", "fieldType": "text", "groupName": "contactinformation"},
    ],
}

BUILT_IN_DEAL_PROPS = ["amount", "closedate", "hs_next_step", "notes_last_updated", "hubspot_owner_id",
                       "dealstage", "pipeline", "createdate", "dealname"]

ASSOCIATIONS = [
    ("tasks", "deals", "ASSOC_TASK_TO_DEAL"),
    ("tasks", "contacts", "ASSOC_TASK_TO_CONTACT"),
    ("tasks", "companies", "ASSOC_TASK_TO_COMPANY"),
    ("notes", "deals", "ASSOC_NOTE_TO_DEAL"),
]


def ensure_pipeline(hs, check: bool) -> dict | None:
    existing = hs.find_pipeline(PIPELINE_LABEL)
    if existing:
        print(f"✓ pipeline '{PIPELINE_LABEL}' exists ({existing['id']})")
        return existing
    if check:
        print(f"✗ pipeline '{PIPELINE_LABEL}' is missing")
        return None
    body = {
        "label": PIPELINE_LABEL,
        "displayOrder": 1,
        "stages": [
            {"label": label, "displayOrder": i,
             "metadata": {"probability": prob, **({"isClosed": "true"} if closed else {})}}
            for i, (label, prob, closed, _) in enumerate(STAGES)
        ],
    }
    created = hs.post("/crm/v3/pipelines/deals", body)
    print(f"+ created pipeline '{PIPELINE_LABEL}' ({created['id']})")
    return created


def ensure_group(hs, check: bool) -> None:
    if hs.get(f"/crm/v3/properties/deals/groups/{DEAL_GROUP['name']}", ok_404=True):
        return
    if not check:
        hs.post("/crm/v3/properties/deals/groups", DEAL_GROUP)
        print(f"+ created deal property group '{DEAL_GROUP['label']}'")


def ensure_properties(hs, check: bool) -> list[str]:
    missing = []
    for obj, props in PROPERTIES.items():
        for prop in props:
            if hs.get(f"/crm/v3/properties/{obj}/{prop['name']}", ok_404=True):
                print(f"✓ {obj}.{prop['name']}")
                continue
            if check:
                print(f"✗ {obj}.{prop['name']} is missing")
                missing.append(f"{obj}.{prop['name']}")
                continue
            body = dict(prop)
            default_group = {"deals": DEAL_GROUP["name"], "companies": "companyinformation", "contacts": "contactinformation"}
            body.setdefault("groupName", default_group[obj])
            hs.post(f"/crm/v3/properties/{obj}", body)
            print(f"+ created {obj}.{prop['name']}")
    return missing


def check_built_ins(hs) -> None:
    for name in BUILT_IN_DEAL_PROPS:
        found = hs.get(f"/crm/v3/properties/deals/{name}", ok_404=True)
        print(("✓" if found else "⚠ NOT FOUND:") + f" built-in deals.{name}")


def association_ids(hs) -> dict[str, int]:
    out = {}
    for frm, to, key in ASSOCIATIONS:
        labels = hs.get(f"/crm/v4/associations/{frm}/{to}/labels").get("results", [])
        default = next((l for l in labels if l.get("category") == "HUBSPOT_DEFINED" and not l.get("label")), None)
        default = default or next((l for l in labels if l.get("category") == "HUBSPOT_DEFINED"), None)
        if default:
            out[key] = default["typeId"]
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", action="store_true", help="read-only: report what's missing")
    args = ap.parse_args()
    hs = client()

    pipeline = ensure_pipeline(hs, args.check)
    ensure_group(hs, args.check)
    ensure_properties(hs, args.check)
    check_built_ins(hs)

    lines = []
    try:
        details = hs.get("/account-info/v3/details")
        lines.append(f"HUBSPOT_PORTAL_ID={details['portalId']}")
    except HubSpotError as e:
        print(f"⚠ could not read the portal ID ({e.status}); copy it from the HubSpot URL")
    if pipeline:
        lines.append(f"HUBSPOT_PIPELINE_ID={pipeline['id']}")
        by_label = {s["label"]: s["id"] for s in pipeline["stages"]}
        for label, _, _, key in STAGES:
            if label in by_label:
                lines.append(f"{key}={by_label[label]}")
    for key, type_id in association_ids(hs).items():
        lines.append(f"{key}={type_id}")

    owners = hs.get("/crm/v3/owners", params={"limit": 100}).get("results", [])
    print("\nOwners (use the id in OWNER_SLACK_MAP / CS_OWNER_ID / HUBSPOT_OWNER_ID):")
    for o in owners:
        print(f"  {o['id']}  {o.get('firstName', '')} {o.get('lastName', '')}  <{o.get('email', '')}>")

    print("\n# ---- paste into .env (and n8n's environment) ----")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
