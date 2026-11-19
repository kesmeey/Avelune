"""Inspect only public official OCI manifest metadata; never pull image layers."""
from __future__ import annotations
import concurrent.futures
import json
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / "bench" / "swe"

def get(url: str, headers: dict | None = None) -> dict:
    with urlopen(Request(url, headers={"User-Agent": "personal-agent-swe-benchmark", **(headers or {})}), timeout=45) as response:
        value = json.load(response)
        if isinstance(value, dict):
            value["_content_digest"] = response.headers.get("Docker-Content-Digest")
        return value

def inspect(task: dict) -> dict:
    image = task["image"]
    repository, tag = image.rsplit(":", 1)
    result = {"instance_id": task["instance_id"], "purpose": task["purpose"], "image": image}
    try:
        # This is an anonymous public-registry access token, retained in memory only.
        token = get(f"https://auth.docker.io/token?service=registry.docker.io&scope=repository:{repository}:pull")["token"]
        headers = {"Authorization": "Bearer " + token, "Accept": "application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json"}
        manifest = get(f"https://registry-1.docker.io/v2/{repository}/manifests/{tag}", headers)
        if "manifests" in manifest:
            target = next(row for row in manifest["manifests"] if row.get("platform", {}).get("architecture") == "amd64" and row.get("platform", {}).get("os") == "linux")
            manifest = get(f"https://registry-1.docker.io/v2/{repository}/manifests/{target['digest']}", headers)
        layers = [{"digest": row["digest"], "size": row["size"]} for row in manifest["layers"]]
        result.update({"available": True, "manifestDigest": manifest.get("_content_digest"), "compressedBytes": sum(row["size"] for row in layers), "layers": layers})
    except Exception as error:
        result.update({"available": False, "errorType": type(error).__name__, "reason": str(error)[:200]})
    return result

def main() -> None:
    tasks = json.loads((BASE / "tasks.json").read_text(encoding="utf-8"))
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
        images = list(executor.map(inspect, tasks))
    unique = {row["digest"]: row["size"] for image in images for row in image.get("layers", [])}
    result = {"checkedAt": datetime.now(timezone.utc).isoformat(), "layerDownloads": 0, "available": sum(row["available"] for row in images), "images": images, "uniqueCompressedLayerBytes": sum(unique.values()), "note": "Compressed manifest sizes are a lower bound; actual unpacked disk usage is larger. Images share layers. No task selection changes are made based on availability."}
    (BASE / "image-manifest-metadata.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"available": result["available"], "total": len(images), "uniqueCompressedLayerGiB": result["uniqueCompressedLayerBytes"] / 1024**3, "largestImageCompressedGiB": max((row.get("compressedBytes", 0) / 1024**3 for row in images), default=0), "unavailable": [{"id": row["instance_id"], "reason": row.get("reason")} for row in images if not row["available"]]}, indent=2))

if __name__ == "__main__":
    main()
