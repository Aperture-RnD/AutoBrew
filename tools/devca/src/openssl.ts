// SPDX-License-Identifier: UNLICENSED
/**
 * Locating and running the `openssl` binary.
 *
 * The dev CA deliberately shells out to openssl instead of doing crypto in JS: openssl is
 * the reference implementation the broker (Mosquitto) and most tooling use, so a cert it
 * issues and verifies is a cert the stack will accept. Private keys are written by
 * openssl straight to disk; this module never reads key material into the JS heap.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/** Env var that pins the openssl binary (absolute path). Highest precedence. */
export const OPENSSL_ENV = "AUTOBREW_OPENSSL";

/** Well-known Windows locations, tried after PATH (msys2 ucrt64 first: the project default). */
const WINDOWS_CANDIDATES = [
  "C:\\msys64\\ucrt64\\bin\\openssl.exe",
  "C:\\msys64\\mingw64\\bin\\openssl.exe",
  "C:\\msys64\\usr\\bin\\openssl.exe",
  "C:\\Program Files\\Git\\usr\\bin\\openssl.exe",
  "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe",
  "C:\\Program Files\\OpenSSL-Win64\\bin\\openssl.exe",
];

/** Searches PATH for an executable named `name` (adds `.exe` on Windows). */
function findOnPath(name: string): string | undefined {
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, exe);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Resolves the openssl binary: `$AUTOBREW_OPENSSL` → PATH → known Windows installs.
 * Throws with an actionable message when none is found or the env override is wrong.
 */
export function resolveOpenssl(): string {
  const override = process.env[OPENSSL_ENV];
  if (override !== undefined && override !== "") {
    if (!existsSync(override)) throw new Error(`${OPENSSL_ENV}=${override} does not exist`);
    return override;
  }
  const onPath = findOnPath("openssl");
  if (onPath !== undefined) return onPath;
  if (process.platform === "win32") {
    for (const c of WINDOWS_CANDIDATES) if (existsSync(c)) return c;
  }
  throw new Error(
    `openssl not found. Install OpenSSL >= 1.1.1 or set ${OPENSSL_ENV} to its absolute path ` +
      `(e.g. C:\\msys64\\ucrt64\\bin\\openssl.exe).`,
  );
}

/** A callable openssl runner bound to one binary. */
export interface Openssl {
  /** Absolute path of the binary in use. */
  readonly bin: string;
  /** Runs openssl with `args` (no shell) and returns stdout. Throws on a non-zero exit. */
  run(args: readonly string[], opts?: { input?: string }): string;
  /** Version banner, e.g. `OpenSSL 3.3.0 9 Apr 2024`. */
  version(): string;
}

/**
 * Creates a runner. `confPath` is exported as OPENSSL_CONF so a broken or missing system
 * openssl.cnf (common on Windows builds) can't change behaviour; every command that needs
 * settings passes its own `-config`/`-extfile` anyway.
 */
export function createOpenssl(bin: string, confPath: string): Openssl {
  const env = { ...process.env, OPENSSL_CONF: confPath };
  const run = (args: readonly string[], opts: { input?: string } = {}): string => {
    try {
      return execFileSync(bin, args, {
        env,
        input: opts.input ?? "",
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      // Surface openssl's stderr (never contains key material: we never pass keys on stdin).
      const e = err as { stderr?: string; status?: number };
      throw new Error(
        `openssl ${args[0] ?? ""} failed (exit ${String(e.status)}): ${(e.stderr ?? "").trim()}`,
        { cause: err },
      );
    }
  };
  const version = (): string => run(["version"]).trim();
  const banner = version();
  // OpenSSL 1.1.1 is the floor: needed for EC genpkey defaults and SAN/nameConstraints handling.
  const m = /OpenSSL (\d+)\.(\d+)\.(\d+)/.exec(banner);
  if (m === null || Number(m[1]) < 1 || (Number(m[1]) === 1 && Number(m[2]) < 1)) {
    throw new Error(`unsupported openssl (${banner}); need OpenSSL >= 1.1.1`);
  }
  return { bin, run, version };
}
