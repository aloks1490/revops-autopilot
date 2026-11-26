"""Tiny HubSpot API client shared by setup_hubspot.py, seed_hubspot.py and reset.py."""
from __future__ import annotations

import os
import sys
import time
from pathlib import Path
from typing import Any, Iterable

import requests

BASE = "https://api.hubapi.com"
REPO_ROOT = Path(__file__).resolve().parent.parent


def load_env() -> None:
    """Load the repo's .env if python-dotenv is installed (it's in requirements.txt)."""
    try:
        from dotenv import load_dotenv
    except ImportError:
        return
    load_dotenv(REPO_ROOT / ".env")


def env(name: str, default: str | None = None, required: bool = False) -> str | None:
    value = os.environ.get(name, default)
    if required and not value:
        sys.exit(f"Missing {name}. Copy .env.example to .env and fill it in.")
    return value


class HubSpotError(RuntimeError):
    def __init__(self, status: int, body: str, method: str, path: str):
        super().__init__(f"HubSpot {method} {path} -> {status}: {body[:800]}")
        self.status = status
        self.body = body


class HubSpot:
    def __init__(self, token: str):
        self.s = requests.Session()
        self.s.headers.update({"Authorization": f"Bearer {token}", "Content-Type": "application/json"})

    def request(self, method: str, path: str, *, ok_404: bool = False, **kw: Any) -> Any:
        url = path if path.startswith("http") else BASE + path
        for attempt in range(6):
            r = self.s.request(method, url, timeout=30, **kw)
            if r.status_code == 429 or r.status_code >= 500:
                wait = float(r.headers.get("Retry-After", 0)) or min(2 ** attempt, 20)
                time.sleep(wait)
                continue
            if ok_404 and r.status_code == 404:
                return None
            if r.status_code >= 400:
                raise HubSpotError(r.status_code, r.text, method, path)
            return r.json() if r.content else None
        raise HubSpotError(r.status_code, r.text, method, path)

    def get(self, path: str, **kw: Any) -> Any:
        return self.request("GET", path, **kw)

    def post(self, path: str, body: Any, **kw: Any) -> Any:
        return self.request("POST", path, json=body, **kw)

    def patch(self, path: str, body: Any, **kw: Any) -> Any:
        return self.request("PATCH", path, json=body, **kw)

    def search_all(self, obj: str, body: dict) -> list[dict]:
        out: list[dict] = []
        body = dict(body, limit=100)
        while True:
            page = self.post(f"/crm/v3/objects/{obj}/search", body)
            out.extend(page.get("results", []))
            after = (page.get("paging") or {}).get("next", {}).get("after")
            if not after:
                return out
            body["after"] = after
            time.sleep(0.25)  # search is limited to a few requests per second

    def batch(self, obj: str, action: str, inputs: list[dict], size: int = 100) -> list[dict]:
        results: list[dict] = []
        for chunk in chunks(inputs, size):
            res = self.post(f"/crm/v3/objects/{obj}/batch/{action}", {"inputs": chunk})
            if res:
                results.extend(res.get("results", []))
        return results

    def pipelines(self) -> list[dict]:
        return self.get("/crm/v3/pipelines/deals")["results"]

    def find_pipeline(self, label: str) -> dict | None:
        return next((p for p in self.pipelines() if p["label"] == label), None)


def chunks(items: list, size: int) -> Iterable[list]:
    for i in range(0, len(items), size):
        yield items[i : i + size]


def assoc(to_id: str, type_id: int) -> dict:
    return {"to": {"id": str(to_id)}, "types": [{"associationCategory": "HUBSPOT_DEFINED", "associationTypeId": type_id}]}


def client() -> HubSpot:
    load_env()
    return HubSpot(env("HUBSPOT_TOKEN", required=True))
