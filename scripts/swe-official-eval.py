"""Apply one solver patch in a fresh official container and use the official grader."""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / "bench" / "swe"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--instance", required=True)
    parser.add_argument("--patch", type=Path, required=True)
    parser.add_argument("--arm", required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--timeout", type=int, default=600)
    parser.add_argument("--baseline", action="store_true", help="Run the official tests without a model patch, for environment preflight only")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--docker-host", default=os.environ.get("DOCKER_HOST") or ("npipe:////./pipe/dockerDesktopLinuxEngine" if sys.platform == "win32" else None))
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,100}", args.run_id) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,60}", args.arm):
        parser.error("run-id and arm must be path-safe identifiers")
    if not 1 <= args.timeout <= 1800:
        parser.error("timeout must be 1..1800 seconds")
    output = args.output.resolve()
    patch_path = args.patch.resolve()
    if patch_path.stat().st_size > 8 * 1024 * 1024:
        parser.error("patch exceeds 8 MiB")
    instances = json.loads((BASE / "private" / "instances.json").read_text(encoding="utf-8"))
    selected = {row["instance_id"] for row in json.loads((BASE / "tasks.json").read_text(encoding="utf-8"))}
    if args.instance not in selected:
        parser.error("instance not in frozen selected tasks")
    row = dict(instances[args.instance])
    image_metadata = json.loads((BASE / "image-manifest-metadata.json").read_text(encoding="utf-8"))
    pinned = next(item for item in image_metadata["images"] if item["instance_id"] == args.instance)
    if not pinned.get("available") or not re.fullmatch(r"sha256:[a-f0-9]{64}", pinned.get("manifestDigest", "")):
        parser.error("Pinned official image is unavailable")
    row["image"] = row["image"].rsplit(":", 1)[0] + "@" + pinned["manifestDigest"]
    patch = patch_path.read_text(encoding="utf-8")
    if args.baseline and patch.strip():
        parser.error("--baseline requires an empty patch")
    if not patch.strip() and not args.baseline:
        result = {"instance_id": args.instance, "arm": args.arm, "resolved": False, "evaluationStatus": "empty_patch", "officialReport": None}
    else:
        import docker
        import swebench.harness.run_evaluation as official
        from swebench.harness.constants import RUN_EVALUATION_LOG_DIR
        from swebench.harness.constants import APPLY_PATCH_FAIL
        from swebench.harness.utils import make_test_spec

        # Keep test patches/evaluation scripts out of solver-visible working directories.
        grading_root = BASE / "private" / "grading"
        grading_root.mkdir(parents=True, exist_ok=True)
        os.chdir(grading_root)
        client = docker.DockerClient(base_url=args.docker_host, timeout=1800) if args.docker_host else docker.from_env(timeout=1800)
        original_copy = official.copy_to_container
        def copy_posix_text(container, source, destination):
            # Official pathlib.write_text uses Windows native newlines. These two
            # Linux text inputs must retain LF; no tests or scoring rules change.
            source = Path(source)
            if source.name in {"eval.sh", "patch.diff"}:
                content = source.read_bytes()
                normalized = content.replace(b"\r\n", b"\n")
                if normalized != content:
                    source.write_bytes(normalized)
            return original_copy(container, source, destination)
        official.copy_to_container = copy_posix_text
        try:
            reply = official.run_instance(make_test_spec(row), {"instance_id": args.instance, "model_name_or_path": args.arm, "model_patch": patch}, client, args.run_id, timeout=args.timeout, skip_patch=args.baseline)
        finally:
            official.copy_to_container = original_copy
            client.close()
        report = reply[1] if reply else None
        log_root = grading_root / RUN_EVALUATION_LOG_DIR / args.run_id / args.arm / args.instance
        detail = report.get(args.instance, {}) if report else {}
        if report and detail.get("patch_successfully_applied") and not detail.get("infra_failure"):
            evaluation_status = "graded"
        elif report:
            evaluation_status = "infrastructure_error" if detail.get("infra_failure") else "invalid_test_run"
        else:
            instance_log = log_root / "run_instance.log"
            text = instance_log.read_text(encoding="utf-8", errors="replace") if instance_log.exists() else ""
            evaluation_status = "patch_apply_failed" if APPLY_PATCH_FAIL in text else "infrastructure_error"
        result = {
            "instance_id": args.instance,
            "arm": args.arm,
            "resolved": bool(report and report.get(args.instance, {}).get("resolved")),
            "evaluationStatus": evaluation_status,
            "officialReport": report,
            "officialImage": row["image"],
            "environmentBaseline": args.baseline,
            "stagingNewlines": "Linux LF for eval.sh and patch.diff; official tests and scorer unchanged",
            "logRoot": str(log_root),
        }
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"instance_id": args.instance, "arm": args.arm, "resolved": result["resolved"], "evaluationStatus": result["evaluationStatus"], "output": str(output)}))
    return 2 if result["evaluationStatus"] in {"infrastructure_error", "invalid_test_run"} else 0


if __name__ == "__main__":
    if not sys.flags.utf8_mode:
        os.execv(sys.executable, [sys.executable, "-X", "utf8", *sys.argv])
    sys.exit(main())
