/**
 * Real identity provider: Amazon Cognito user pool via Amplify Auth v6.
 *
 * - Sign-in uses SRP (`USER_SRP_AUTH`, Amplify's default), so the password never leaves the
 *   browser; Cognito only sees an SRP proof. The ONE exception is cognito-local in dev-tools
 *   builds (`authFlow: USER_PASSWORD_AUTH`, over its loopback TLS proxy; ADR-0008/0011).
 * - Optional TOTP MFA (authenticator app).
 * - Tokens live in an in-memory key/value store: nothing in localStorage/sessionStorage/
 *   cookies (CLAUDE.md §1.3). Amplify refreshes the access token silently with the refresh
 *   token while the tab is open; a full reload ends the session by design.
 * - Provider errors are mapped to {@link AuthError} codes so no raw provider message,
 *   which could reveal whether an account exists, reaches the UI.
 */
import { Amplify } from "aws-amplify";
import {
  confirmSignIn,
  confirmSignUp,
  fetchAuthSession,
  fetchMFAPreference,
  fetchUserAttributes,
  getCurrentUser,
  resendSignUpCode,
  setUpTOTP,
  signIn,
  signOut,
  signUp,
  updateMFAPreference,
  verifyTOTPSetup,
  type SignInOutput,
} from "aws-amplify/auth";
import { cognitoUserPoolsTokenProvider } from "aws-amplify/auth/cognito";
import type { CognitoAuthSettings } from "../config/runtimeConfig";
import { AuthError, type AuthService, type AuthUser, type SignInResult } from "./types";

/** Issuer name shown in authenticator apps. */
const TOTP_ISSUER = "AutoBrew";

/**
 * In-memory implementation of Amplify's KeyValueStorageInterface. Tokens vanish when the
 * tab closes or reloads, which is the intended trade-off for XSS resilience.
 */
class MemoryKeyValueStorage {
  readonly #items = new Map<string, string>();
  /** Stores a value. */
  setItem(key: string, value: string): Promise<void> {
    this.#items.set(key, value);
    return Promise.resolve();
  }
  /** Reads a value or null. */
  getItem(key: string): Promise<string | null> {
    return Promise.resolve(this.#items.get(key) ?? null);
  }
  /** Removes one value. */
  removeItem(key: string): Promise<void> {
    this.#items.delete(key);
    return Promise.resolve();
  }
  /** Removes everything. */
  clear(): Promise<void> {
    this.#items.clear();
    return Promise.resolve();
  }
}

/** Maps an Amplify/Cognito error (by its `name`) to a safe AuthError. */
export function mapCognitoError(err: unknown): AuthError {
  if (err instanceof AuthError) return err;
  const name = typeof err === "object" && err !== null && "name" in err ? String(err.name) : "";
  switch (name) {
    case "NotAuthorizedException":
    case "UserNotFoundException":
      return new AuthError("invalid_credentials");
    case "UserNotConfirmedException":
      return new AuthError("user_not_confirmed");
    case "UsernameExistsException":
    case "AliasExistsException":
      return new AuthError("username_exists");
    case "InvalidPasswordException":
      return new AuthError("invalid_password");
    case "CodeMismatchException":
    case "EnableSoftwareTokenMFAException":
      return new AuthError("code_mismatch");
    case "ExpiredCodeException":
      return new AuthError("code_expired");
    case "LimitExceededException":
    case "TooManyRequestsException":
    case "TooManyFailedAttemptsException":
      return new AuthError("rate_limited");
    case "NetworkError":
      return new AuthError("network");
    case "UserUnAuthenticatedException":
    case "UserUnauthenticatedException":
      return new AuthError("not_signed_in");
    default:
      return new AuthError("unknown");
  }
}

/** Runs an Amplify call and converts any failure to an AuthError. */
async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw mapCognitoError(err);
  }
}

/** Translates Amplify's sign-in next step into the seam's result type. */
function toSignInResult(out: SignInOutput): SignInResult {
  switch (out.nextStep.signInStep) {
    case "DONE":
      return { kind: "signedIn" };
    case "CONFIRM_SIGN_IN_WITH_TOTP_CODE":
      return { kind: "totpRequired" };
    case "CONFIRM_SIGN_UP":
      return { kind: "confirmSignUpRequired" };
    default:
      // SMS/email OTP, forced password reset, etc. are not enabled on the AutoBrew pool.
      throw new AuthError("unsupported_step");
  }
}

/** Creates the Cognito-backed AuthService. Call once at startup. */
export function createCognitoAuth(settings: CognitoAuthSettings): AuthService {
  Amplify.configure({
    Auth: {
      Cognito: {
        userPoolId: settings.userPoolId,
        userPoolClientId: settings.userPoolClientId,
        ...(settings.userPoolEndpoint ? { userPoolEndpoint: settings.userPoolEndpoint } : {}),
        loginWith: { email: true },
        signUpVerificationMethod: "code",
      },
    },
  });
  cognitoUserPoolsTokenProvider.setKeyValueStorage(new MemoryKeyValueStorage());

  // SRP everywhere except cognito-local (no SRP; ADR-0008). Production builds compile the
  // dev-tools branch out, so they can only ever send SRP, whatever config.json says
  // (and parseRuntimeConfig already rejects the password flow there).
  const authFlowType: "USER_SRP_AUTH" | "USER_PASSWORD_AUTH" =
    __AUTOBREW_DEV_TOOLS__ && settings.authFlow === "USER_PASSWORD_AUTH"
      ? "USER_PASSWORD_AUTH"
      : "USER_SRP_AUTH";

  /** Reads the signed-in user, or null if there is no session. */
  async function currentUser(): Promise<AuthUser | null> {
    try {
      const user = await getCurrentUser();
      const attrs = await fetchUserAttributes();
      return { userId: user.userId, email: attrs.email ?? user.username };
    } catch {
      return null;
    }
  }

  return {
    kind: "cognito",
    currentUser,
    async signUp(email, password) {
      const out = await guard(() =>
        signUp({ username: email, password, options: { userAttributes: { email } } }),
      );
      if (out.nextStep.signUpStep === "CONFIRM_SIGN_UP") {
        return {
          kind: "confirmRequired",
          destination: out.nextStep.codeDeliveryDetails.destination ?? null,
        };
      }
      return { kind: "done" };
    },
    async confirmSignUp(email, code) {
      await guard(() => confirmSignUp({ username: email, confirmationCode: code }));
    },
    async resendSignUpCode(email) {
      await guard(() => resendSignUpCode({ username: email }));
    },
    async signIn(email, password) {
      // Clear any half-finished session first so a stale user can't linger.
      await signOut().catch(() => undefined);
      const out = await guard(() =>
        signIn({ username: email, password, options: { authFlowType } }),
      );
      return toSignInResult(out);
    },
    async confirmTotp(code) {
      const out = await guard(() => confirmSignIn({ challengeResponse: code }));
      if (toSignInResult(out).kind !== "signedIn") throw new AuthError("unsupported_step");
    },
    async signOut() {
      // Global sign-out revokes the refresh token server-side; fall back to local cleanup.
      await signOut({ global: true }).catch(() => signOut());
    },
    async getAccessToken() {
      try {
        const session = await fetchAuthSession();
        return session.tokens?.accessToken.toString() ?? null;
      } catch {
        return null;
      }
    },
    async isTotpEnabled() {
      const pref = await guard(() => fetchMFAPreference());
      return pref.enabled?.includes("TOTP") ?? false;
    },
    async beginTotpSetup() {
      const details = await guard(() => setUpTOTP());
      const user = await currentUser();
      return {
        sharedSecret: details.sharedSecret,
        setupUri: details.getSetupUri(TOTP_ISSUER, user?.email).toString(),
      };
    },
    async verifyTotpSetup(code) {
      await guard(() => verifyTOTPSetup({ code }));
      await guard(() => updateMFAPreference({ totp: "PREFERRED" }));
    },
    async disableTotp() {
      await guard(() => updateMFAPreference({ totp: "DISABLED" }));
    },
  };
}
