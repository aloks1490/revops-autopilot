"""Delete all demo seed data (seed_batch = demo) so the Loom can be re-recorded.

Removes seeded deals, contacts and companies, plus the tasks and notes that
the workflows attached to those deals and companies. Archived records go to
HubSpot's recycle bin (restorable for 90 days).

    python seed/reset.py --dry-run   # show what would be deleted
    python seed/reset.py             # asks for confirmation
    python seed/reset.py --yes       # no prompt
"""
from __future__ import annotations

import argparse

from hs_client import chunks, client
from seed_hubspot import SEED_BATCH


def seeded(hs, obj: str) -> list[str]:
    body = {"filterGroups": [{"filters": [{"propertyName": "seed_batch", "operator": "EQ", "value": SEED_BATCH}]}],
            "properties": ["hs_object_id"]}
    return [r["id"] for r in hs.search_all(obj, body)]


def associated(hs, from_obj: str, to_obj: str, ids: list[str]) -> set[str]:
    out: set[str] = set()
    for chunk in chunks(ids, 100):
        res = hs.post(f"/crm/v4/associations/{from_obj}/{to_obj}/batch/read", {"inputs": [{"id": i} for i in chunk]})
        for r in (res or {}).get("results", []):
            out.update(str(t["toObjectId"]) for t in r.get("to", []))
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--yes", action="store_true", help="skip the confirmation prompt")
    args = ap.parse_args()
    hs = client()

    deals, contacts, companies = seeded(hs, "deals"), seeded(hs, "contacts"), seeded(hs, "companies")
    tasks = associated(hs, "deals", "tasks", deals) | associated(hs, "companies", "tasks", companies)
    notes = associated(hs, "deals", "notes", deals)
    plan = {"tasks": sorted(tasks), "notes": sorted(notes), "deals": deals, "contacts": contacts, "companies": companies}

    print("Will archive: " + ", ".join(f"{len(v)} {k}" for k, v in plan.items()))
    if args.dry_run or not any(plan.values()):
        return
    if not args.yes and input("Type 'reset' to continue: ").strip() != "reset":
        print("Cancelled.")
        return
    for obj, ids in plan.items():
        for chunk in chunks(ids, 100):
            hs.post(f"/crm/v3/objects/{obj}/batch/archive", {"inputs": [{"id": i} for i in chunk]})
        print(f"- archived {len(ids)} {obj}")
    print("\nNot touched (clean up by hand if needed): Gmail drafts, proposal Docs, Invoices sheet rows, Stripe test invoices.")


if __name__ == "__main__":
    main()
