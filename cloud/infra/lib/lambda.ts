// SPDX-License-Identifier: UNLICENSED
/**
 * Least-privilege Lambda building block: every function gets its OWN role (no managed
 * policies), its own log group with retention, and only the statements its caller adds.
 * Code is bundled from cloud/lambdas/handlers by esbuild (pinned devDependency) at synth.
 */
import { join } from "node:path";
import { Duration, RemovalPolicy } from "aws-cdk-lib";
import { PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { Architecture, LoggingFormat, Runtime } from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { Construct } from "constructs";

/** Repo root (cloud/infra/lib → ../../..): esbuild project root and lockfile location. */
export const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");
const HANDLERS = join(REPO_ROOT, "cloud", "lambdas", "handlers");

/** Props for {@link AutobrewFunction}. */
export interface AutobrewFunctionProps {
  /** File in cloud/lambdas/handlers, e.g. `api.ts`. */
  entry: string;
  /** Exported handler name. */
  handler: string;
  /** Non-secret configuration only (CLAUDE.md §1.1: secrets come from Secrets Manager). */
  environment: Record<string, string>;
  timeout?: Duration;
  memorySize?: number;
  description: string;
}

/** A bundled Node.js function with a dedicated role and log group. */
export class AutobrewFunction extends Construct {
  readonly fn: NodejsFunction;
  readonly role: Role;

  /** Creates the function, its role and its log group. */
  constructor(scope: Construct, id: string, props: AutobrewFunctionProps) {
    super(scope, id);
    const logGroup = new LogGroup(this, "Logs", {
      retention: RetentionDays.THREE_MONTHS,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    this.role = new Role(this, "Role", {
      assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
      description: `${props.description} (least privilege, no managed policies)`,
    });
    // Only its own log group (the GetAtt ARN already covers the log streams).
    this.role.addToPolicy(
      new PolicyStatement({
        actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
        resources: [logGroup.logGroupArn],
      }),
    );
    this.fn = new NodejsFunction(this, "Fn", {
      entry: join(HANDLERS, props.entry),
      handler: props.handler,
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      memorySize: props.memorySize ?? 256,
      timeout: props.timeout ?? Duration.seconds(10),
      role: this.role,
      logGroup,
      loggingFormat: LoggingFormat.JSON,
      environment: { ...props.environment, NODE_OPTIONS: "--enable-source-maps" },
      description: props.description,
      projectRoot: REPO_ROOT,
      depsLockFilePath: join(REPO_ROOT, "package-lock.json"),
      bundling: {
        format: OutputFormat.CJS,
        target: "node24",
        minify: true,
        sourceMap: true,
        // Bundle the pinned AWS SDK too (reproducible; no reliance on the runtime's copy).
        externalModules: [],
      },
    });
  }
}
