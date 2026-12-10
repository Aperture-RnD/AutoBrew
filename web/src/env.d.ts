/**
 * Compile-time flag set by vite.config.ts. `false` in production builds, so every branch
 * guarded by it (mock API, mock auth, scenario picker) is removed from the bundle.
 */
declare const __AUTOBREW_DEV_TOOLS__: boolean;
/** True only in the public demo build (`vite build --mode demo`, served under /demo/). */
declare const __AUTOBREW_DEMO__: boolean;
