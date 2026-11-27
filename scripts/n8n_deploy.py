"""Push the built workflows in workflows/*.json to n8n through its public API.

    python scripts/n8n_deploy.py               # create or update by name
    python scripts/n8n_deploy.py --activate    # also activate WF1-WF3
    python scripts/n8n_deploy.py --activate wf1_pipeline_hygiene.json   # only WF1
    python scripts/n8n_deploy.py --dry-run     # show what would happen

Needs N8N_API_KEY and N8N_HOST (or N8N_URL) in .env. Credentials are matched
by type (the first credential of each type in n8n wins), so create them in n8n
first; nodes whose credential type is missing are reported and left unset.
WF-ERR is deployed first and set as the error workflow of the others.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import requests
from dotenv import dotenv_values

ROOT = Path(__file__).resolve().parent.parent
FILES = ["wf_err_alerts.json", "wf1_pipeline_hygiene.json", "wf2_demo_done_followup.json", "wf3_closed_won_handoff.json"]
ERR_FILE = "wf_err_alerts.json"
# Settings keys the public API accepts on create/update.
ALLOWED_SETTINGS = {"saveExecutionProgress", "saveManualExecutions", "saveDataErrorExecution", "saveDataSuccessExecution",
                    "executionTimeout", "errorWorkflow", "timezone", "executionOrder", "callerPolicy"}


def credential_type(node: dict) -> str | None:
    p = node.get("parameters", {})
    if node["type"] == "n8n-nodes-base.postgres":
        return "postgres"
    if node["type"] == "n8n-nodes-base.httpRequest":
        if p.get("authentication") == "genericCredentialType":
            return p.get("genericAuthType")
        if p.get("authentication") == "predefinedCredentialType":
            return p.get("nodeCredentialType")
    return None


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--activate", nargs="*", metavar="FILE",
                    help="activate WF1-WF3 after deploying (or only the given files, e.g. wf1_pipeline_hygiene.json)")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    env = dotenv_values(ROOT / ".env")
    base = (env.get("N8N_URL") or f"https://{env.get('N8N_HOST', '')}").rstrip("/")
    if not env.get("N8N_API_KEY") or base == "https://":
        sys.exit("Set N8N_API_KEY and N8N_HOST (or N8N_URL) in .env")
    api = f"{base}/api/v1"
    s = requests.Session()
    s.headers.update({"X-N8N-API-KEY": env["N8N_API_KEY"]})

    def call(method: str, path: str, **kw):
        r = s.request(method, f"{api}{path}", timeout=90, **kw)
        if not r.ok:
            sys.exit(f"{method} {path} -> {r.status_code}: {r.text[:500]}")
        return r.json() if r.content else None

    creds: dict[str, dict] = {}
    for c in call("GET", "/credentials").get("data", []):
        creds.setdefault(c["type"], {"id": c["id"], "name": c["name"]})
    existing = {w["name"]: w["id"] for w in call("GET", "/workflows", params={"limit": 250}).get("data", [])}

    err_id = None
    deployed = {}
    for fname in FILES:
        wf = json.loads((ROOT / "workflows" / fname).read_text())
        missing = set()
        for node in wf["nodes"]:
            t = credential_type(node)
            if not t:
                continue
            if t in creds:
                node["credentials"] = {t: creds[t]}
            else:
                missing.add(t)
        settings = {k: v for k, v in wf.get("settings", {}).items() if k in ALLOWED_SETTINGS}
        if fname != ERR_FILE and err_id:
            settings["errorWorkflow"] = err_id
        body = {"name": wf["name"], "nodes": wf["nodes"], "connections": wf["connections"], "settings": settings}
        action = "update" if wf["name"] in existing else "create"
        note = f"  (no credential yet for: {', '.join(sorted(missing))})" if missing else ""
        if args.dry_run:
            print(f"would {action}: {wf['name']}{note}")
            continue
        if action == "update":
            res = call("PUT", f"/workflows/{existing[wf['name']]}", json=body)
        else:
            res = call("POST", "/workflows", json=body)
        deployed[fname] = res["id"]
        if fname == ERR_FILE:
            err_id = res["id"]
            # n8n 2.x only runs published (active) workflows as error workflows.
            if not res.get("active"):
                call("POST", f"/workflows/{err_id}/activate")
                print("activated: WF-ERR (required for error alerts)")
        print(f"{action}d: {wf['name']} -> {base}/workflow/{res['id']}{note}")

    if args.activate is not None and not args.dry_run:
        for fname, wid in deployed.items():
            if fname != ERR_FILE and (not args.activate or fname in args.activate):
                call("POST", f"/workflows/{wid}/activate")
                print(f"activated: {fname}")


if __name__ == "__main__":
    main()
