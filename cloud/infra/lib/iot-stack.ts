// SPDX-License-Identifier: UNLICENSED
/**
 * IotStack: the device side of AWS (docs/architecture.md §4–5, ADR-0010).
 *  - Thing type + the per-gateway IoT policy pinned to `${iot:Connection.Thing.ThingName}`
 *    (identical to the documented policy and the local Mosquitto ACL).
 *  - Five uplink IoT Rules (telemetry, state, backfill, cmd/ack, status) → ingest Lambda
 *    (the shared ingest core), raw payload base64-encoded so validation is byte-exact.
 *  - Presence IoT Rule on `$aws/events/presence/+/+` → presence Lambda: the online/offline
 *    SOURCE OF TRUTH in AWS (a gateway's own status only adds detail).
 *  - Error action and Lambda on-failure destination → the KMS-encrypted SQS DLQ.
 *  - IoT Core logging (WARN: includes authorization failures) + a metric filter and
 *    CloudWatch alarm on denied publishes (team decision: broker rejections stay
 *    rejections, but are now visible), plus an alarm on DLQ depth.
 */
import { Aws, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import { Alarm, ComparisonOperator, TreatMissingData } from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import type { TableV2 } from "aws-cdk-lib/aws-dynamodb";
import { PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { CfnLogging, CfnPolicy, CfnThingType, CfnTopicRule } from "aws-cdk-lib/aws-iot";
import type { Key } from "aws-cdk-lib/aws-kms";
import { CfnEventInvokeConfig } from "aws-cdk-lib/aws-lambda";
import { FilterPattern, LogGroup, MetricFilter, RetentionDays } from "aws-cdk-lib/aws-logs";
import { Topic } from "aws-cdk-lib/aws-sns";
import type { Queue } from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";
import { grantQueueSend, grantTable } from "./iam.ts";
import { AutobrewFunction } from "./lambda.ts";

/** Props: the data layer. */
export interface IotStackProps extends StackProps {
  table: TableV2;
  key: Key;
  dlq: Queue;
}

/** Uplink rules: name suffix → topic filter (shared/src/topics.ts contract). */
const UPLINK_RULES: Record<string, string> = {
  telemetry: "autobrew/v1/gw/+/node/+/telemetry",
  state: "autobrew/v1/gw/+/node/+/state",
  backfill: "autobrew/v1/gw/+/node/+/backfill",
  ack: "autobrew/v1/gw/+/node/+/cmd/ack",
  status: "autobrew/v1/gw/+/status",
};

/** The IoT policy variable (literal; IoT, not CloudFormation, substitutes it). */
const THING = "${iot:Connection.Thing.ThingName}";

/** IoT resources. */
export class IotStack extends Stack {
  readonly alarmTopic: Topic;

  /** Creates the IoT side. */
  constructor(scope: Construct, id: string, props: IotStackProps) {
    super(scope, id, props);
    const arn = (resource: string): string =>
      `arn:${Aws.PARTITION}:iot:${Aws.REGION}:${Aws.ACCOUNT_ID}:${resource}`;

    new CfnThingType(this, "GatewayType", {
      thingTypeName: "AutoBrewGateway",
      thingTypeProperties: { thingTypeDescription: "AutoBrew ESP32-S3 BLE-to-MQTT gateway" },
    });

    // Per-gateway policy: each gateway may only connect as itself and use its own topics.
    new CfnPolicy(this, "GatewayPolicy", {
      policyName: "AutoBrewGatewayPolicy",
      policyDocument: {
        Version: "2012-10-17",
        Statement: [
          {
            Effect: "Allow",
            Action: "iot:Connect",
            Resource: arn(`client/${THING}`),
            Condition: { Bool: { "iot:Connection.Thing.IsAttached": "true" } },
          },
          {
            Effect: "Allow",
            Action: "iot:Publish",
            Resource: [
              arn(`topic/autobrew/v1/gw/${THING}/node/*/telemetry`),
              arn(`topic/autobrew/v1/gw/${THING}/node/*/state`),
              arn(`topic/autobrew/v1/gw/${THING}/node/*/backfill`),
              arn(`topic/autobrew/v1/gw/${THING}/node/*/cmd/ack`),
              arn(`topic/autobrew/v1/gw/${THING}/status`),
            ],
          },
          {
            // The gateway's status message and its Last Will are RETAINED (ADR-0010), and
            // IoT Core requires iot:RetainPublish for both (a retained will is checked at
            // connect). Only the gateway's own status topic may carry retained messages.
            Effect: "Allow",
            Action: "iot:RetainPublish",
            Resource: arn(`topic/autobrew/v1/gw/${THING}/status`),
          },
          {
            Effect: "Allow",
            Action: "iot:Subscribe",
            Resource: arn(`topicfilter/autobrew/v1/gw/${THING}/node/+/cmd`),
          },
          {
            Effect: "Allow",
            Action: "iot:Receive",
            Resource: arn(`topic/autobrew/v1/gw/${THING}/node/*/cmd`),
          },
        ],
      },
    });

    // ---- ingest + presence Lambdas (shared ingest core) ----
    const env = { TABLE_NAME: props.table.tableName, DLQ_URL: props.dlq.queueUrl };
    const ingest = new AutobrewFunction(this, "Ingest", {
      entry: "ingest.ts",
      handler: "handler",
      environment: env,
      description: "AutoBrew uplink ingest (IoT Rules)",
    });
    grantTable(ingest.role, props.table, props.key, [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
    ]);
    grantQueueSend(ingest.role, props.dlq.queueArn, props.key);

    const presence = new AutobrewFunction(this, "Presence", {
      entry: "ingest.ts",
      handler: "presenceHandler",
      environment: env,
      description: "AutoBrew gateway presence (IoT lifecycle events)",
    });
    grantTable(presence.role, props.table, props.key, ["dynamodb:PutItem", "dynamodb:UpdateItem"]);
    grantQueueSend(presence.role, props.dlq.queueArn, props.key);

    // Async invocations: 2 retries, then the event goes to the DLQ (never silently lost).
    for (const [name, f] of [
      ["Ingest", ingest],
      ["Presence", presence],
    ] as const) {
      new CfnEventInvokeConfig(this, `${name}AsyncConfig`, {
        functionName: f.fn.functionName,
        qualifier: "$LATEST",
        maximumRetryAttempts: 2,
        maximumEventAgeInSeconds: 3600,
        destinationConfig: { onFailure: { destination: props.dlq.queueArn } },
      });
    }

    // Rule error action role: send to the DLQ only.
    const ruleErrorRole = new Role(this, "RuleErrorRole", {
      assumedBy: new ServicePrincipal("iot.amazonaws.com"),
      description: "IoT Rule error action: SQS DLQ only",
    });
    grantQueueSend(ruleErrorRole, props.dlq.queueArn, props.key);
    const errorAction = {
      sqs: { queueUrl: props.dlq.queueUrl, roleArn: ruleErrorRole.roleArn, useBase64: false },
    };

    const rule = (id: string, ruleName: string, sql: string, fnArn: string): CfnTopicRule =>
      new CfnTopicRule(this, id, {
        ruleName,
        topicRulePayload: {
          sql,
          awsIotSqlVersion: "2016-03-23",
          ruleDisabled: false,
          actions: [{ lambda: { functionArn: fnArn } }],
          errorAction,
        },
      });

    for (const [kind, filter] of Object.entries(UPLINK_RULES)) {
      // Raw bytes (base64) so the core's size cap, strict UTF-8 and strict JSON parse see
      // exactly what the gateway sent — identical to the local rule-bridge.
      const r = rule(
        `Rule${kind}`,
        `autobrew_${kind}`,
        `SELECT encode(*, 'base64') AS payloadB64, topic() AS topic, timestamp() AS brokerRxMs FROM '${filter}'`,
        ingest.fn.functionArn,
      );
      ingest.fn.addPermission(`Invoke${kind}`, {
        principal: new ServicePrincipal("iot.amazonaws.com"),
        sourceArn: r.attrArn,
        sourceAccount: Aws.ACCOUNT_ID,
      });
    }
    // Presence: only the fields the core needs (no IP, principal or session details).
    const pr = rule(
      "RulePresence",
      "autobrew_presence",
      "SELECT clientId, timestamp, eventType, versionNumber, disconnectReason FROM '$aws/events/presence/+/+'",
      presence.fn.functionArn,
    );
    presence.fn.addPermission("InvokePresence", {
      principal: new ServicePrincipal("iot.amazonaws.com"),
      sourceArn: pr.attrArn,
      sourceAccount: Aws.ACCOUNT_ID,
    });

    // ---- IoT Core logging + denied-publish alarm ----
    // IoT writes to this fixed group name; creating it here sets retention and lets the
    // metric filter exist from day one. Logs never contain MQTT payloads.
    const iotLogs = new LogGroup(this, "IotLogs", {
      logGroupName: "AWSIotLogsV2",
      retention: RetentionDays.THREE_MONTHS,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const loggingRole = new Role(this, "IotLoggingRole", {
      assumedBy: new ServicePrincipal("iot.amazonaws.com"),
      description: "IoT Core logging to AWSIotLogsV2 only",
    });
    loggingRole.addToPolicy(
      new PolicyStatement({
        actions: ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"],
        resources: [iotLogs.logGroupArn],
      }),
    );
    // WARN includes ERROR, where authorization failures (denied publish/subscribe) land.
    new CfnLogging(this, "IotLogging", {
      accountId: Aws.ACCOUNT_ID,
      defaultLogLevel: "WARN",
      roleArn: loggingRole.roleArn,
    });
    const denied = new MetricFilter(this, "DeniedPublishes", {
      logGroup: iotLogs,
      metricNamespace: "AutoBrew/IoT",
      metricName: "DeniedPublishes",
      metricValue: "1",
      filterPattern: FilterPattern.all(
        FilterPattern.stringValue("$.eventType", "=", "Publish-In"),
        FilterPattern.stringValue("$.status", "=", "Failure"),
      ),
    });

    this.alarmTopic = new Topic(this, "Alarms", {
      displayName: "AutoBrew operational alarms",
      masterKey: props.key,
      enforceSSL: true,
    });
    const notify = new SnsAction(this.alarmTopic);
    new Alarm(this, "DeniedPublishesAlarm", {
      alarmDescription:
        "A device publish was denied by IoT Core (oversize, wrong topic or policy violation): possible misbehaving or compromised gateway.",
      metric: denied.metric({ period: Duration.minutes(5), statistic: "Sum" }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(notify);
    new Alarm(this, "DlqDepthAlarm", {
      alarmDescription: "Device messages are being dead-lettered (rejected or failed ingest).",
      metric: props.dlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(notify);
  }
}
