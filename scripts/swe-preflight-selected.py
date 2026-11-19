"""Offline official fixture checks; never use results to replace frozen tasks."""
from __future__ import annotations
import argparse
import concurrent.futures
import json
import re
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / "bench" / "swe"
DOCKER_HOST = "npipe:////./pipe/dockerDesktopLinuxEngine"

def write(file: Path, value: object) -> None:
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")

def require_space() -> dict:
    free = {drive: shutil.disk_usage(drive).free / 1024**3 for drive in ("C:/", "D:/")}
    if free["C:/"] < 12 or free["D:/"] < 10:
        raise RuntimeError("Below fixed disk reserve: " + json.dumps(free))
    return free

def grade(task: dict, kind: str, run_id: str, timeout: int, private: Path) -> dict:
    folder = private / task["instance_id"]
    folder.mkdir(parents=True, exist_ok=True)
    full = json.loads((BASE / "private" / "instances.json").read_text(encoding="utf-8"))[task["instance_id"]]
    patch_file = folder / (kind + ".diff")
    patch_file.write_text(full["patch"] if kind == "gold" else "", encoding="utf-8", newline="\n")
    output = folder / (kind + "-result.json")
    command = [sys.executable, "-X", "utf8", str(ROOT / "scripts" / "swe-official-eval.py"), "--instance", task["instance_id"], "--patch", str(patch_file), "--arm", "preflight-" + kind, "--run-id", run_id + "-" + kind, "--timeout", str(timeout), "--output", str(output)]
    if kind == "baseline": command.append("--baseline")
    log_file = folder / (kind + ".log")
    with log_file.open("w", encoding="utf-8") as stream:
        process = subprocess.run(command, cwd=ROOT, stdout=stream, stderr=subprocess.STDOUT, timeout=timeout + 180, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if not output.exists():
        return {"kind": kind, "evaluationStatus": "helper_error", "exitCode": process.returncode, "resolved": False}
    raw = json.loads(output.read_text(encoding="utf-8"))
    detail = (raw.get("officialReport") or {}).get(task["instance_id"], {})
    result = {"kind": kind, "evaluationStatus": raw["evaluationStatus"], "exitCode": process.returncode, "resolved": raw["resolved"], "infraFailure": detail.get("infra_failure"), "tests": {name: {status: len(values) for status, values in section.items()} for name, section in detail.get("tests_status", {}).items()}}
    if raw.get("logRoot"):
        file = Path(raw["logRoot"]) / "test_output.txt"
        text = file.read_text(encoding="utf-8", errors="replace") if file.exists() else ""
        result["diagnosticFlags"] = {
            "numpyInfRemoved": "np.Inf" in text and "removed" in text,
            "numpyFloatRemoved": "np.float" in text and ("removed" in text or "has no attribute" in text),
            "importError": "ImportError" in text or "ModuleNotFoundError" in text,
            "collectionError": "ERROR collecting" in text,
            "timeout": "Timeout error" in text,
        }
    return result

def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--formal-count", type=int, default=10)
    parser.add_argument("--include-dev", nargs="*", default=["pvlib__pvlib-python-1154"])
    parser.add_argument("--run-id", default="pa-swe-selected-preflight-v2")
    parser.add_argument("--timeout", type=int, default=300)
    parser.add_argument("--baseline-formal", action="store_true")
    parser.add_argument("--workers", type=int, default=2)
    parser.add_argument("--output", type=Path, default=BASE / "selected-preflight-v2.json")
    args = parser.parse_args()
    if not 0 <= args.formal_count <= 20 or not 1 <= args.workers <= 2:
        parser.error("formal-count 0..20, workers 1..2")
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", args.run_id):
        parser.error("run-id must be a path-safe identifier")
    safe = json.loads((BASE / "tasks.json").read_text(encoding="utf-8"))
    tasks = [next(row for row in safe if row["instance_id"] == instance and row["purpose"] == "development") for instance in args.include_dev]
    tasks += [row for row in safe if row["purpose"] == "formal"][:args.formal_count]
    private = BASE / "private" / args.run_id
    record = {"startedAt": datetime.now(timezone.utc).isoformat(), "paidRequests": 0, "taskSelectionChanged": False, "formalPrefixCount": args.formal_count, "validityRule": "Official gold must be graded/resolved and checked baseline must be graded/unresolved; diagnosticFlags are mere text indicators and never determine validity.", "results": [], "resourceStops": []}
    write(args.output, record)
    import docker
    client = docker.DockerClient(base_url=DOCKER_HOST, timeout=1800)
    metadata = json.loads((BASE / "image-manifest-metadata.json").read_text(encoding="utf-8"))["images"]
    try:
        for task in tasks:
            try:
                require_space()
                pinned = next(row for row in metadata if row["instance_id"] == task["instance_id"])
                image = task["image"].rsplit(":", 1)[0] + "@" + pinned["manifestDigest"]
                try: client.images.get(image)
                except docker.errors.ImageNotFound:
                    # Pull one image at a time. The next task cannot consume disk concurrently.
                    client.images.pull(image)
                free = require_space()
            except Exception as error:
                record["resourceStops"].append({"instance_id": task["instance_id"], "errorType": type(error).__name__, "reason": str(error)[:200]})
                write(args.output, record)
                break
            kinds = ["baseline", "gold"] if task["purpose"] == "development" or args.baseline_formal else ["gold"]
            with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
                checked = list(pool.map(lambda kind: grade(task, kind, args.run_id, args.timeout, private), kinds))
            gold = next(row for row in checked if row["kind"] == "gold")
            baseline = next((row for row in checked if row["kind"] == "baseline"), None)
            valid = gold["evaluationStatus"] == "graded" and gold["resolved"] and (baseline is None or baseline["evaluationStatus"] == "graded" and not baseline["resolved"])
            row = {"instance_id": task["instance_id"], "purpose": task["purpose"], "fixtureValid": bool(valid), "checks": checked, "diskFreeGiB": free}
            record["results"].append(row)
            write(args.output, record)
            print(json.dumps({"instance_id": row["instance_id"], "fixtureValid": row["fixtureValid"], "checks": [{k: value for k, value in item.items() if k != "tests"} for item in checked]}), flush=True)
    finally:
        client.close()
    record["finishedAt"] = datetime.now(timezone.utc).isoformat()
    record["summary"] = {"checked": len(record["results"]), "valid": sum(row["fixtureValid"] for row in record["results"]), "invalid": sum(not row["fixtureValid"] for row in record["results"]), "resourceStopped": bool(record["resourceStops"])}
    record["summary"]["byPurpose"] = {purpose: {"checked": sum(row["purpose"] == purpose for row in record["results"]), "valid": sum(row["purpose"] == purpose and row["fixtureValid"] for row in record["results"])} for purpose in ("formal", "development")}
    write(args.output, record)
    print(json.dumps(record["summary"]), flush=True)
    return 0

if __name__ == "__main__":
    if not sys.flags.utf8_mode:
        import os
        os.execv(sys.executable, [sys.executable, "-X", "utf8", *sys.argv])
    sys.exit(main())
