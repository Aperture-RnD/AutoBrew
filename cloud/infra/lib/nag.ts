// SPDX-License-Identifier: UNLICENSED
/**
 * cdk-nag v3 acknowledgments (CDK `Validations` API). Every acknowledgment needs a
 * written reason (CLAUDE.md §1.3); `findings` narrows a multi-finding rule such as IAM5
 * to the exact finding (`AwsSolutions-IAM5[Resource::*]`), so a new wildcard elsewhere on
 * the same resource still fails synth.
 */
import { Validations } from "aws-cdk-lib";
import type { IConstruct } from "constructs";

/** One acknowledged rule. */
export interface NagAck {
  id: string;
  reason: string;
  /** Specific findings of `id` (e.g. `Resource::*`); omit to acknowledge the whole rule. */
  findings?: string[];
}

/** Acknowledges `acks` on `scope` (applies to the construct and its children). */
export function acknowledge(scope: IConstruct, acks: NagAck[]): void {
  for (const a of acks) {
    if (a.reason.trim().length < 20)
      throw new Error(`nag acknowledgment ${a.id} needs a real reason`);
    const ids = a.findings === undefined ? [a.id] : a.findings.map((f) => `${a.id}[${f}]`);
    Validations.of(scope).acknowledge(...ids.map((id) => ({ id, reason: a.reason })));
  }
}
