/**
 * The auth seam. The app talks ONLY to {@link AuthService}; two implementations exist:
 *  - `cognitoAuth.ts`: real Amazon Cognito (SRP sign-in, optional TOTP MFA) via Amplify Auth.
 *  - `src/mocks/auth/mockAuth.ts`: dev-only, same states and errors, no network. It is
 *    compiled out of production builds (`__AUTOBREW_DEV_TOOLS__`).
 *
 * Tokens never leave the implementation except through {@link AuthService.getAccessToken},
 * and both implementations keep them in memory only (CLAUDE.md §1.3).
 */

/** The signed-in user as the UI needs it (no tokens, no claims beyond these). */
export interface AuthUser {
  /** Stable user ID (Cognito `sub`). Not shown in the UI. */
  readonly userId: string;
  readonly email: string;
}

/** Result of starting registration. */
export type SignUpResult =
  | { readonly kind: "confirmRequired"; readonly destination: string | null }
  | { readonly kind: "done" };

/** Result of a password sign-in attempt. */
export type SignInResult =
  | { readonly kind: "signedIn" }
  | { readonly kind: "totpRequired" }
  | { readonly kind: "confirmSignUpRequired" };

/** Details for enrolling an authenticator app. */
export interface TotpSetup {
  /** Base32 secret for manual entry. Shown once, never stored by the app. */
  readonly sharedSecret: string;
  /** `otpauth://` URI for authenticator apps. */
  readonly setupUri: string;
}

/** Stable, UI-safe auth failure codes (implementations map provider errors onto these). */
export type AuthErrorCode =
  | "invalid_credentials"
  | "user_not_confirmed"
  | "username_exists"
  | "invalid_password"
  | "code_mismatch"
  | "code_expired"
  | "rate_limited"
  | "network"
  | "not_signed_in"
  | "unsupported_step"
  | "unknown";

/** Auth failure with a safe, user-presentable message (never a provider stack trace). */
export class AuthError extends Error {
  override readonly name = "AuthError";
  constructor(
    readonly code: AuthErrorCode,
    message: string = AUTH_ERROR_MESSAGES[code],
  ) {
    super(message);
  }
}

/** Default messages. Sign-in failures never reveal whether an account exists. */
export const AUTH_ERROR_MESSAGES: Record<AuthErrorCode, string> = {
  invalid_credentials: "That email and password don't match. Check them and try again.",
  user_not_confirmed: "Please confirm your email address first.",
  username_exists: "An account with that email may already exist. Try signing in instead.",
  invalid_password: "That password doesn't meet the requirements.",
  code_mismatch: "That code isn't right. Check it and try again.",
  code_expired: "That code has expired. Request a new one.",
  rate_limited: "Too many attempts. Wait a few minutes and try again.",
  network: "We couldn't reach the sign-in service. Check your connection and try again.",
  not_signed_in: "Your session has ended. Please sign in again.",
  unsupported_step: "This sign-in step isn't supported yet. Contact support.",
  unknown: "Something went wrong. Please try again.",
};

/** Everything the UI can do with identity. */
export interface AuthService {
  readonly kind: "cognito" | "mock";
  /** Restores the in-memory session, if any (none after a full page reload by design). */
  currentUser(): Promise<AuthUser | null>;
  signUp(email: string, password: string): Promise<SignUpResult>;
  confirmSignUp(email: string, code: string): Promise<void>;
  resendSignUpCode(email: string): Promise<void>;
  signIn(email: string, password: string): Promise<SignInResult>;
  /** Completes a sign-in that returned `totpRequired`. */
  confirmTotp(code: string): Promise<void>;
  signOut(): Promise<void>;
  /**
   * A currently valid access token, refreshed silently when close to expiry, or `null`
   * when there is no session. Only the API client calls this.
   */
  getAccessToken(): Promise<string | null>;
  isTotpEnabled(): Promise<boolean>;
  beginTotpSetup(): Promise<TotpSetup>;
  verifyTotpSetup(code: string): Promise<void>;
  disableTotp(): Promise<void>;
}

/**
 * Password rules checked client-side so users get a clear message before submitting. They
 * mirror the deployed Cognito pool policy (cloud/infra/lib/auth-stack.ts: 16+ characters
 * with upper case, lower case, a digit and a symbol); the IdP remains the authority.
 */
export const PASSWORD_MIN_LENGTH = 16;
export const PASSWORD_MAX_LENGTH = 256;

/** One-line description of the rules, shown as the password field hint. */
export const PASSWORD_RULES_HINT = `At least ${String(PASSWORD_MIN_LENGTH)} characters, with an upper-case letter, a lower-case letter, a number and a symbol.`;

/** Returns the first rule `password` breaks, as a user-facing message, or null when it passes. */
export function passwordProblem(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH)
    return `Use at least ${String(PASSWORD_MIN_LENGTH)} characters.`;
  if (password.length > PASSWORD_MAX_LENGTH)
    return `Use at most ${String(PASSWORD_MAX_LENGTH)} characters.`;
  if (!/[A-Z]/.test(password)) return "Add an upper-case letter.";
  if (!/[a-z]/.test(password)) return "Add a lower-case letter.";
  if (!/[0-9]/.test(password)) return "Add a number.";
  // Cognito counts any non-alphanumeric ASCII character (and space) as a symbol.
  if (!/[^A-Za-z0-9]/.test(password)) return "Add a symbol, such as ! or -.";
  return null;
}

/** Basic email shape check (the IdP is the authority). */
export function looksLikeEmail(value: string): boolean {
  return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

/** One-time codes are 6 digits for both email confirmation and TOTP. */
export function isSixDigitCode(value: string): boolean {
  return /^\d{6}$/.test(value);
}
