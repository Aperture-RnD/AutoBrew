/**
 * Picks the AuthService implementation from runtime config.
 *
 * The mock provider is behind `__AUTOBREW_DEV_TOOLS__`, a compile-time constant that is
 * `false` in production builds: the bundler drops the branch and the dynamic import, so the
 * mock code is not even present in `dist/`. `parseRuntimeConfig` also rejects
 * `provider: "mock"` in production (defense in depth).
 */
import type { RuntimeConfig } from "../config/runtimeConfig";
import { ConfigError } from "../config/runtimeConfig";
import type { AuthService } from "./types";

/** Creates the configured AuthService (lazy-loads the chosen implementation). */
export async function createAuthService(config: RuntimeConfig): Promise<AuthService> {
  if (config.auth.provider === "cognito") {
    const { createCognitoAuth } = await import("./cognitoAuth");
    return createCognitoAuth(config.auth);
  }
  if (__AUTOBREW_DEV_TOOLS__) {
    const { mockAuth } = await import("../mocks/auth/mockAuth");
    return mockAuth;
  }
  throw new ConfigError("Mock sign-in is not available in this build.");
}
