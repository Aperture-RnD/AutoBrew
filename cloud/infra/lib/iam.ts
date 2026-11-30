// SPDX-License-Identifier: UNLICENSED
/**
 * Explicit, minimal grants. CDK's `grantReadWriteData` style helpers add index ARNs with
 * wildcards and broad action sets; these add exactly the listed actions on exactly the
 * table (and key) ARN, so each route's role reads like its handler's store calls.
 */
import { PolicyStatement, type IGrantable } from "aws-cdk-lib/aws-iam";
import type { IKey } from "aws-cdk-lib/aws-kms";
import type { ITableV2 } from "aws-cdk-lib/aws-dynamodb";

/** DynamoDB item actions the adapters use. */
export type DdbAction =
  | "dynamodb:GetItem"
  | "dynamodb:BatchGetItem"
  | "dynamodb:Query"
  | "dynamodb:PutItem"
  | "dynamodb:UpdateItem"
  | "dynamodb:DeleteItem";

/** Grants `actions` on the base table only (no indexes) + use of the table's CMK. */
export function grantTable(
  who: IGrantable,
  table: ITableV2,
  key: IKey,
  actions: readonly DdbAction[],
): void {
  if (actions.length === 0) return;
  who.grantPrincipal.addToPrincipalPolicy(
    new PolicyStatement({ actions: [...actions], resources: [table.tableArn] }),
  );
  const writes = actions.some((a) => /Put|Update|Delete/.test(a));
  who.grantPrincipal.addToPrincipalPolicy(
    new PolicyStatement({
      actions: [
        "kms:Decrypt",
        "kms:DescribeKey",
        ...(writes ? ["kms:Encrypt", "kms:GenerateDataKey"] : []),
      ],
      resources: [key.keyArn],
    }),
  );
}

/** SQS SendMessage to one KMS-encrypted queue. */
export function grantQueueSend(who: IGrantable, queueArn: string, key: IKey): void {
  who.grantPrincipal.addToPrincipalPolicy(
    new PolicyStatement({ actions: ["sqs:SendMessage"], resources: [queueArn] }),
  );
  who.grantPrincipal.addToPrincipalPolicy(
    new PolicyStatement({
      actions: ["kms:GenerateDataKey", "kms:Decrypt"],
      resources: [key.keyArn],
    }),
  );
}
