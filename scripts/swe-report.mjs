// Keep the original command as an alias for the receipt-aware analyzer.
// The former summary used zero for missing usage and mixed invalid fixtures
// into the paired denominator; the analyzer retains those distinctions.
import path from "node:path";
import { spawnSync } from "node:child_process";

const result = spawnSync(process.execPath, [
  path.join(import.meta.dirname, "swe-analysis.mjs"),
  ...process.argv.slice(2),
], { stdio: "inherit", windowsHide: true });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
