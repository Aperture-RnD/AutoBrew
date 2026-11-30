#!/usr/bin/env node
// SPDX-License-Identifier: UNLICENSED
/**
 * CDK app. Synth looks nothing up, and no AWS credentials or account ID are needed —
 * stacks are account-agnostic and pinned to one region (context `region`, default
 * us-east-2: the course-release account is locked there, ADR-0013). The CloudFront-scope
 * WAF is only created when the region is us-east-1. Deploys (phase 3) are run by a human.
 *
 * cdk-nag AwsSolutions checks run on every stack; every suppression carries a reason
 * next to the resource it applies to.
 *
 * Context: region, webDomainName + webCertificateArn (optional custom domain).
 */
import { App, Tags, Validations } from "aws-cdk-lib";
import { AwsSolutionsChecks } from "cdk-nag";
import { buildStacks } from "../lib/stacks.ts";

const app = new App();
buildStacks(app);
Tags.of(app).add("project", "autobrew");
Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
app.synth();
