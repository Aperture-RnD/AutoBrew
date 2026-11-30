// SPDX-License-Identifier: UNLICENSED
/**
 * AuthStack: Cognito user pool + public SPA client (ADR-0009 team decision):
 *  - MFA OFF for the course release (switch to OPTIONAL later without migration; REQUIRED
 *    would need a new pool, see ADR-0009 Consequences);
 *  - Essentials feature plan, no threat protection (paid Plus tier);
 *  - SRP sign-in ONLY (+ refresh); USER_PASSWORD_AUTH is a local-only deviation (ADR-0008);
 *  - password policy identical to cognito-local's (≥ 16 chars, all character classes);
 *  - no client secret (a SPA cannot keep one), user-existence errors suppressed, short-lived
 *    tokens, token revocation on.
 */
import { Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import {
  AccountRecovery,
  FeaturePlan,
  Mfa,
  UserPool,
  UserPoolClient,
  VerificationEmailStyle,
} from "aws-cdk-lib/aws-cognito";
import { acknowledge } from "./nag.ts";
import type { Construct } from "constructs";

/** Outputs other stacks use. */
export class AuthStack extends Stack {
  readonly userPool: UserPool;
  readonly client: UserPoolClient;

  /** Creates the user pool and SPA client. */
  constructor(scope: Construct, id: string, props: StackProps = {}) {
    super(scope, id, props);
    this.userPool = new UserPool(this, "Users", {
      userPoolName: "autobrew-users",
      selfSignUpEnabled: true, // rubric: account creation
      signInAliases: { email: true },
      autoVerify: { email: true },
      userVerification: { emailStyle: VerificationEmailStyle.CODE },
      standardAttributes: { email: { required: true, mutable: true } },
      passwordPolicy: {
        minLength: 16,
        requireUppercase: true,
        requireLowercase: true,
        requireDigits: true,
        requireSymbols: true,
        tempPasswordValidity: Duration.days(1),
      },
      mfa: Mfa.OFF, // ADR-0009
      featurePlan: FeaturePlan.ESSENTIALS, // ADR-0009: no threat protection (Plus tier)
      accountRecovery: AccountRecovery.EMAIL_ONLY,
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    acknowledge(this.userPool, [
      {
        id: "AwsSolutions-COG2",
        reason:
          "ADR-0009 (team decision 2026-10-28): MFA OFF for the course release; commercial release switches to " +
          "OPTIONAL TOTP (tracked in docs/security/threat-model.md).",
      },
      {
        id: "AwsSolutions-COG3",
        reason:
          "ADR-0009: Cognito threat protection (advanced security) needs the paid Plus tier; not enabled for the " +
          "course release. Brute force is bounded by the 16-char password policy, Cognito lockout and WAF rate rules.",
      },
      {
        id: "AwsSolutions-COG8",
        reason:
          "ADR-0009: Essentials feature plan on purpose; the Plus tier (threat protection, compromised-credential " +
          "checks) is a paid add-on deferred to the commercial release (threat-model item).",
      },
    ]);

    this.client = this.userPool.addClient("Spa", {
      userPoolClientName: "autobrew-web",
      generateSecret: false,
      authFlows: { userSrp: true, userPassword: false, adminUserPassword: false, custom: false },
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      accessTokenValidity: Duration.minutes(60),
      idTokenValidity: Duration.minutes(60),
      refreshTokenValidity: Duration.days(1),
      // No hosted UI / OAuth flows: the SPA uses SRP directly.
      disableOAuth: true,
    });
  }
}
