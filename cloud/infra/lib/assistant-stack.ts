// SPDX-License-Identifier: UNLICENSED
/**
 * AssistantStack: the Secrets Manager secret that holds the LLM provider's API key
 * (ADR-0005, docs/assistant.md). The value is set out of band after deploy
 * (`aws secretsmanager put-secret-value`); it is never in code, CDK context, env vars or
 * the client. The assistant route itself is in ApiStack: its Lambda gets this secret's ARN,
 * GetSecretValue on it alone, and the non-secret base URL + model ID from CDK context.
 *
 * Note: CDK fills a new secret with a random placeholder. Until the real key is put, the
 * provider rejects it (401) and the assistant answers 503.
 */
import { RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import type { Key } from "aws-cdk-lib/aws-kms";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import { acknowledge } from "./nag.ts";
import type { Construct } from "constructs";

/** Props. */
export interface AssistantStackProps extends StackProps {
  key: Key;
}

/** Secrets for the read-only assistant. */
export class AssistantStack extends Stack {
  readonly llmKey: Secret;

  /** Creates the (empty) LLM key secret. */
  constructor(scope: Construct, id: string, props: AssistantStackProps) {
    super(scope, id, props);
    this.llmKey = new Secret(this, "LlmApiKey", {
      description:
        "LLM provider API key for the read-only assistant (set manually, see docs/assistant.md)",
      encryptionKey: props.key,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    acknowledge(this.llmKey, [
      {
        id: "AwsSolutions-SMG4",
        reason:
          "Third-party provider API key: it can only be rotated in the provider's console, so rotation is a " +
          "documented manual procedure, not a rotation Lambda.",
      },
    ]);
  }
}
