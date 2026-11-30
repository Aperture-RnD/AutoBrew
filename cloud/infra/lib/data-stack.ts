// SPDX-License-Identifier: UNLICENSED
/**
 * DataStack: the single DynamoDB table (ADR-0003; mirrors cloud/local/table/table.ts:
 * pk/sk, sparse GSI1 keys-only, TTL `ttl`), encrypted with a customer-managed KMS key,
 * PITR and deletion protection; the ingest dead-letter queue; the history-cursor HMAC key
 * in Secrets Manager. Everything is RETAINed on stack deletion (brew history is product data).
 */
import { RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import {
  AttributeType,
  Billing,
  TableEncryptionV2,
  TableV2,
  ProjectionType,
} from "aws-cdk-lib/aws-dynamodb";
import { ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { Key } from "aws-cdk-lib/aws-kms";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import { Queue, QueueEncryption } from "aws-cdk-lib/aws-sqs";
import { acknowledge } from "./nag.ts";
import type { Construct } from "constructs";

/** Table name, identical locally (AUTOBREW_TABLE default) and in AWS. */
export const TABLE_NAME = "AutoBrew";

/** Outputs other stacks use. */
export class DataStack extends Stack {
  readonly table: TableV2;
  readonly key: Key;
  readonly dlq: Queue;
  readonly cursorSecret: Secret;

  /** Creates the data layer. */
  constructor(scope: Construct, id: string, props: StackProps = {}) {
    super(scope, id, props);
    this.key = new Key(this, "DataKey", {
      description: "AutoBrew data at rest (DynamoDB, DLQ, alarms topic, secrets)",
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // CloudWatch alarms publish to the KMS-encrypted SNS topic (IotStack).
    this.key.grant(
      new ServicePrincipal("cloudwatch.amazonaws.com"),
      "kms:Decrypt",
      "kms:GenerateDataKey",
    );

    this.table = new TableV2(this, "Table", {
      tableName: TABLE_NAME,
      partitionKey: { name: "pk", type: AttributeType.STRING },
      sortKey: { name: "sk", type: AttributeType.STRING },
      billing: Billing.onDemand(),
      encryption: TableEncryptionV2.customerManagedKey(this.key),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
      timeToLiveAttribute: "ttl",
      removalPolicy: RemovalPolicy.RETAIN,
      globalSecondaryIndexes: [
        {
          indexName: "GSI1",
          partitionKey: { name: "gsi1pk", type: AttributeType.STRING },
          sortKey: { name: "gsi1sk", type: AttributeType.STRING },
          // Keys only, as locally: callers GetItem META for details.
          projectionType: ProjectionType.KEYS_ONLY,
        },
      ],
    });

    this.dlq = new Queue(this, "IngestDlq", {
      encryption: QueueEncryption.KMS,
      encryptionMasterKey: this.key,
      enforceSSL: true,
    });
    acknowledge(this.dlq, [
      {
        id: "AwsSolutions-SQS3",
        reason:
          "This queue IS the dead-letter queue for rejected device messages and failed ingest invocations.",
      },
    ]);

    this.cursorSecret = new Secret(this, "CursorKey", {
      description: "HMAC key that signs history pagination cursors (never leaves AWS)",
      encryptionKey: this.key,
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
      removalPolicy: RemovalPolicy.RETAIN,
    });
    acknowledge(this.cursorSecret, [
      {
        id: "AwsSolutions-SMG4",
        reason:
          "Cursor-signing key: rotating it only invalidates in-flight pagination cursors (clients restart the query). " +
          "Manual rotation (new version) is documented; a rotation Lambda is not worth its IAM surface here.",
      },
    ]);
  }
}
