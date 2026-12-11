/*
 * Runs before the app's modules (a classic script in index.html's head).
 *
 * zod normally probes Function("") to decide whether it may compile fast validators. Our
 * CSP (Trusted Types, no 'unsafe-eval') blocks that, which logged an error on every page.
 * Jitless mode skips the probe and validates the same way without generated code. zod reads
 * this global when it first loads (zod/v4/core: globalThis.__zod_globalConfig).
 */
globalThis.__zod_globalConfig = Object.assign({}, globalThis.__zod_globalConfig, { jitless: true });
