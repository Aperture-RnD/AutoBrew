#!/usr/bin/env node
/**
 * Builds and runs the gateway host unit tests (Unity) with the host C compiler.
 *
 * Why host tests instead of IDF's linux target: the security-critical logic (router
 * isolation, offline-store wraparound/ordering, backfill batching, strict JSON) is pure C11
 * by design, so it compiles unchanged with any gcc/clang. That works the same on Windows
 * (MSYS2 UCRT64 gcc), Linux and CI, and does not depend on the linux-target toolchain that
 * ESP-IDF does not support on Windows.
 *
 * Usage:  node firmware/gateway-esp32s3/test/host/run.mjs
 * Env:    CC (default gcc) · UNITY_DIR (default $IDF_PATH/components/unity/unity/src,
 *         falling back to the EIM install at C:\Espressif\v5.5.6\esp-idf)
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const gw = resolve(here, '..', '..');
const protocol = resolve(gw, '..', 'protocol');
const out = join(here, 'build');
mkdirSync(out, { recursive: true });

const cc = process.env.CC ?? 'gcc';
const idf = process.env.IDF_PATH ?? 'C:\\Espressif\\v5.5.6\\esp-idf';
const unity = process.env.UNITY_DIR ?? join(idf, 'components', 'unity', 'unity', 'src');
if (!existsSync(join(unity, 'unity.c'))) {
  console.error(`Unity not found at ${unity}; set UNITY_DIR or IDF_PATH.`);
  process.exit(2);
}

const includes = [
  join(gw, 'components', 'ab_core', 'include'),
  join(gw, 'components', 'router', 'include'),
  join(gw, 'components', 'offline_store', 'include'),
  join(gw, 'components', 'timekeeping', 'include'),
  protocol,
  unity,
  here,
].flatMap((d) => ['-I', d]);

/** Production sources: held to the strictest warning set. */
const prodSources = [
  'components/ab_core/ab_json.c',
  'components/ab_core/ab_topic.c',
  'components/ab_core/ab_util.c',
  'components/router/router.c',
  'components/offline_store/ostore.c',
  'components/offline_store/backfill.c',
  'components/timekeeping/tk_core.c',
].map((p) => join(gw, p));
const testSources = ['test_main.c', 'test_core.c', 'test_router.c', 'test_ostore.c', 'test_backfill.c'].map((p) =>
  join(here, p),
);

const strict = ['-std=c11', '-Wall', '-Wextra', '-Wpedantic', '-Werror', '-Wconversion', '-Wshadow', '-Wformat=2'];
const lenient = ['-std=c11', '-Wall', '-Wextra', '-Werror'];

/** Runs a command, echoing it; exits on failure. */
function run(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: 'inherit' });
  if (r.error) {
    console.error(`failed to run ${cmd}: ${r.error.message}`);
    process.exit(2);
  }
  if (r.status !== 0) process.exit(r.status ?? 1);
}

const objs = [];
const prodObjs = [];
for (const src of prodSources) {
  const obj = join(out, src.split(/[\\/]/).pop().replace(/\.c$/, '.o'));
  run(cc, [...strict, '-O1', '-g', ...includes, '-c', src, '-o', obj]);
  objs.push(obj);
  prodObjs.push(obj);
}

// `--contract`: build contract_dump (production JSON writers only, no Unity) and print its
// `topic<TAB>json` lines on stdout for cloud/test/unit/gateway-contract.test.ts. Build output
// goes to stderr so stdout carries only the messages.
if (process.argv.includes('--contract')) {
  const dumpObj = join(out, 'contract_dump.o');
  const dumpExe = join(out, process.platform === 'win32' ? 'contract_dump.exe' : 'contract_dump');
  for (const [c, a] of [
    [cc, [...lenient, '-O1', ...includes, '-c', join(here, 'contract_dump.c'), '-o', dumpObj]],
    [cc, [...prodObjs, dumpObj, '-o', dumpExe]],
  ]) {
    const r = spawnSync(c, a, { stdio: ['ignore', 2, 2] });
    if (r.error || r.status !== 0) process.exit(r.status ?? 2);
  }
  // Extra args (e.g. `route`) pass through; stdin is inherited for route mode.
  const extra = process.argv.slice(process.argv.indexOf('--contract') + 1);
  const r = spawnSync(dumpExe, extra, { stdio: ['inherit', 'inherit', 'inherit'] });
  process.exit(r.status ?? 1);
}

for (const src of testSources) {
  const obj = join(out, src.split(/[\\/]/).pop().replace(/\.c$/, '.o'));
  run(cc, [...lenient, '-O1', '-g', ...includes, '-c', src, '-o', obj]);
  objs.push(obj);
}
const unityObj = join(out, 'unity.o');
run(cc, ['-std=c11', '-O1', '-c', join(unity, 'unity.c'), '-I', unity, '-o', unityObj]);
objs.push(unityObj);

const exe = join(out, process.platform === 'win32' ? 'gateway_host_tests.exe' : 'gateway_host_tests');
run(cc, [...objs, '-o', exe]);
run(exe, []);
