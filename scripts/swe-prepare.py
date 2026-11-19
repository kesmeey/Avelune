"""Stage pinned official SWE-bench data; keep answers outside solver workspaces."""
from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / "bench" / "swe"
PRIVATE = BASE / "private"
REVISION = "b0dde1093fe417d83b7184254edf8199c1f0dff5"
HARNESS_COMMIT = "02e7a74ffd0b707aab73d203fe87bdc7c76afc8e"
DATASET = "SWE-bench/SWE-bench_Lite"
SEED = "personal-agent-swe-lite-20261117-v1"
QUOTAS = {"psf/requests": 6, "pytest-dev/pytest": 7, "sphinx-doc/sphinx": 7}


def dump(file: Path, value: object) -> None:
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def fetch(url: str) -> bytes:
    with urlopen(Request(url, headers={"User-Agent": "personal-agent-swe-benchmark"}), timeout=90) as response:
        return response.read()


def main() -> None:
    import pyarrow.parquet as pq

    policy = {
        "version": 2,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "dataset": DATASET,
        "datasetRevision": REVISION,
        "harnessCommit": HARNESS_COMMIT,
        "seed": SEED,
        "formalSplit": "test",
        "formalQuotas": QUOTAS,
        "developmentTasks": 3,
        "developmentSelection": "Prefer development rows from formal repositories, then fill from all other development repositories in seeded hash order if fewer than three exist. This availability fallback is declared before inference.",
        "smallBudgetFormalCount": 10,
        "smallBudgetSelection": "First 10 of the frozen 20 formal task order; this prefix is declared before any inference.",
        "selection": "Sort each repository by SHA256(seed + NUL + split + NUL + instance_id), take fixed quota; no model outcomes, gold patches or tests used for selection.",
        "scope": "A fixed 20-task subset of requests/pytest/sphinx. Not representative of full SWE-bench Lite, and not an official leaderboard score.",
    }
    policy_file = BASE / "selection-policy.json"
    if policy_file.exists():
        previous = json.loads(policy_file.read_text(encoding="utf-8"))
        if {k: v for k, v in previous.items() if k != "createdAt"} != {k: v for k, v in policy.items() if k != "createdAt"}:
            if previous.get("version") == 1 and not (BASE / "tasks.json").exists():
                dump(BASE / "selection-policy-v1-unavailable-dev-pool.json", {**previous, "rejectedReason": "The fixed formal repositories contain fewer than three dev tasks. No inference or model outcomes existed; formal quotas and seed remain unchanged."})
                dump(policy_file, policy)
            else:
                raise RuntimeError("Existing task selection policy differs")
        else:
            policy = previous
    else:
        dump(policy_file, policy)  # Freeze policy before downloading or examining tasks.

    files, splits = [], {}
    for split, count in [("test", 300), ("dev", 23)]:
        raw_path = PRIVATE / "raw" / f"{split}.parquet"
        if not raw_path.exists():
            raw_path.parent.mkdir(parents=True, exist_ok=True)
            url = f"https://huggingface.co/datasets/{DATASET}/resolve/{REVISION}/data/{split}-00000-of-00001.parquet"
            raw_path.write_bytes(fetch(url))
        rows = pq.read_table(raw_path).to_pylist()
        if len(rows) != count:
            raise RuntimeError(f"Unexpected {split} count: {len(rows)}")
        splits[split] = rows
        dump(PRIVATE / f"{split}.json", rows)
        files.append({"path": str(raw_path.relative_to(BASE)), "bytes": raw_path.stat().st_size, "sha256": digest(raw_path.read_bytes()), "rows": len(rows)})

    def key(row: dict, split: str) -> str:
        return digest((SEED + "\0" + split + "\0" + row["instance_id"]).encode())

    formal = []
    for repo, quota in QUOTAS.items():
        candidates = sorted([row for row in splits["test"] if row["repo"] == repo], key=lambda row: key(row, "test"))
        if len(candidates) < quota:
            raise RuntimeError(f"Only {len(candidates)} available in {repo}, expected {quota}")
        formal += candidates[:quota]
    formal = sorted(formal, key=lambda row: key(row, "formal-order"))
    dev_candidates = [row for row in splits["dev"] if row["repo"] in QUOTAS]
    development = sorted(dev_candidates, key=lambda row: key(row, "dev"))[:3]
    if len(development) < 3:
        remaining = sorted([row for row in splits["dev"] if row["repo"] not in QUOTAS], key=lambda row: key(row, "dev"))
        development += remaining[:3-len(development)]

    all_rows = {row["instance_id"]: {**row, "split": split} for split, rows in splits.items() for row in rows}
    dump(PRIVATE / "instances.json", all_rows)
    safe = [
        {k: row[k] for k in ("instance_id", "repo", "base_commit", "problem_statement", "image", "version")}
        | {"split": split, "purpose": purpose}
        for purpose, split, rows in [("development", "dev", development), ("formal", "test", formal)]
        for row in rows
    ]
    safe_file = BASE / "tasks.json"
    if safe_file.exists() and json.loads(safe_file.read_text(encoding="utf-8")) != safe:
        raise RuntimeError("Frozen selected tasks changed")
    dump(safe_file, safe)
    dump(BASE / "dataset-manifest.json", {
        **policy,
        "files": files,
        "selectedIds": [row["instance_id"] for row in safe],
        "safeTasksSha256": digest(safe_file.read_bytes()),
        "privateFieldsExcluded": ["patch", "test_patch", "eval_script", "FAIL_TO_PASS", "PASS_TO_PASS", "hints_text", "log_parser", "eval_type"],
    })
    print(json.dumps({"prepared": True, "testRows": 300, "devRows": 23, "selectedFormal": len(formal), "selectedDevelopment": len(development), "tasks": str(safe_file), "private": str(PRIVATE), "repositories": {repo: sum(r["repo"] == repo for r in safe) for repo in QUOTAS}}, indent=2))


if __name__ == "__main__":
    main()
