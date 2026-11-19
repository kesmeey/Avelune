import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
const root = path.resolve(import.meta.dirname, '..');
const id = new Date().toISOString().replaceAll(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
const performance = process.argv.includes('--performance');
if (process.argv.includes('--help')) {
  console.log('npm run benchmark:memory-expanded: new offline quality run; add -- --performance for paired 100/1000-record performance. Each run writes a new artifact and preserves the published results.');
  process.exit(0);
}
const output = performance ? path.join(root, 'docs/benchmarks/memory-optimization-20261118', 'performance-' + id)
  : path.join(root, 'bench/memory-optimization/reruns', id + '-quality.json');
const args = performance ? ['memory-eval-performance.mjs', '--run-id', id, '--baseline-root', path.join(root, 'docs/benchmarks/memory-optimization-20261118/baseline')]
  : ['memory-eval-run.mjs', '--arm', 'current', '--output', output];
const child = spawn(process.execPath, [path.join(import.meta.dirname, args[0]), ...args.slice(1)], { cwd: root, stdio: 'inherit', windowsHide: true });
child.once('error', error => { console.error(error.message); process.exitCode = 1; });
child.once('exit', code => { console.log('Memory benchmark artifact: ' + output); process.exitCode = code ?? 1; });
