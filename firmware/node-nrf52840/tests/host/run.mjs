#!/usr/bin/env node
/**
 * Host runner for the node core unit tests (Windows-friendly; native_sim needs a POSIX
 * host). Compiles tests/core/src/test_core.c + src/core/*.c with the host C compiler in
 * strict C11 with warnings as errors, plus UBSan/ASan where the compiler supports them,
 * then runs the binary.
 *
 * Usage: node firmware/node-nrf52840/tests/host/run.mjs [--cc gcc]
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const app = resolve(here, '..', '..');
const repo = resolve(app, '..', '..');
const outDir = join(app, 'build', 'host-tests');
mkdirSync(outDir, { recursive: true });

const ccIdx = process.argv.indexOf('--cc');
const cc = ccIdx > 0 ? process.argv[ccIdx + 1] : process.env.CC || 'gcc';
const exe = join(outDir, process.platform === 'win32' ? 'test_core.exe' : 'test_core');

const args = [
  '-std=c11', '-O1', '-g', '-Wall', '-Wextra', '-Wpedantic', '-Werror', '-Wconversion',
  '-Wno-sign-conversion', '-Wshadow', '-Wstrict-prototypes',
  '-I', join(repo, 'firmware', 'protocol'),
  '-I', join(app, 'src', 'core'),
  join(app, 'tests', 'core', 'src', 'test_core.c'),
  join(app, 'src', 'core', 'ab_ctrl.c'),
  join(app, 'src', 'core', 'ab_cmd_proc.c'),
  join(app, 'src', 'core', 'ab_util.c'),
  '-o', exe,
];
// Sanitizers are not available in MinGW gcc; use them on POSIX hosts.
if (process.platform !== 'win32') args.unshift('-fsanitize=address,undefined', '-fno-sanitize-recover=all');

/** Runs a command and exits with its status on failure. */
function run(cmd, argv) {
  const r = spawnSync(cmd, argv, { stdio: 'inherit' });
  if (r.error) {
    console.error(`failed to run ${cmd}: ${r.error.message}`);
    process.exit(2);
  }
  if (r.status !== 0) process.exit(r.status ?? 1);
}

run(cc, args);
run(exe, []);
