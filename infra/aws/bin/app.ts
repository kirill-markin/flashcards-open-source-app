#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import * as fs from "fs";
import * as path from "path";
import { FlashcardsOpenSourceAppStack } from "../lib/stack";
import { activatePatchedNodeRuntime } from "../lib/patched-node-runtime";
import { FlashcardsOpenSourceAppMonitoringStack } from "../lib/monitoring-stack";
import { AppleAdsStack } from "../lib/apple-ads-stack";
import { AuthWafStack } from "../lib/auth-waf-stack";

const app = new cdk.App();

const localContextPath = path.join(__dirname, "..", "cdk.context.local.json");
if (fs.existsSync(localContextPath)) {
  const localContext = JSON.parse(fs.readFileSync(localContextPath, "utf-8")) as Record<string, unknown>;
  for (const [key, value] of Object.entries(localContext)) {
    if (value !== undefined && value !== null && value !== "") {
      app.node.setContext(key, value);
    }
  }
}

const getRequiredContext = (key: string, hint: string): string => {
  const value = app.node.tryGetContext(key) as string | undefined;
  if (!value) {
    throw new Error(`Missing required context: '${key}'. ${hint}`);
  }
  return value;
};

const region = getRequiredContext("region", "Provide CDK context via the local helper scripts or pass -c region=eu-central-1");
const domainName = getRequiredContext("domainName", "Provide CDK context via the local helper scripts or pass -c domainName=flashcards-open-source-app.com");
const alertEmail = getRequiredContext("alertEmail", "Provide CDK context via the local helper scripts or pass -c alertEmail=alerts@example.com");
const githubRepo = getRequiredContext("githubRepo", "Provide CDK context via the local helper scripts or pass -c githubRepo=kirill-markin/flashcards-open-source-app");

const monitoringTopology = (app.node.tryGetContext("monitoringTopology") as string | undefined) ?? "split";
if (monitoringTopology !== "split") {
  throw new Error("monitoringTopology must be split; legacy monitoring ownership is retired");
}

const core = new FlashcardsOpenSourceAppStack(app, "FlashcardsOpenSourceApp", {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region,
  },
  description: `Offline-first flashcards backend: API Gateway + Lambda + RDS (${domainName})`,
});

const appleAds = new AppleAdsStack(app, "FlashcardsOpenSourceAppAppleAds", {
  env: { account: core.account, region: core.region },
  inputs: core.storeImportInputs,
  deployRole: core.deployRole,
});
// The core deployment must finish its database migration gate before the importer can run.
appleAds.addStackDependency(core);

const monitoringStack = new FlashcardsOpenSourceAppMonitoringStack(app, "FlashcardsOpenSourceAppMonitoring", {
  env: { account: core.account, region: core.region },
  monitoringInputs: { ...core.monitoringInputs, appleAdsLogGroup: appleAds.logGroup },
});
monitoringStack.addStackDependency(core);

const authWafStack = new AuthWafStack(app, "FlashcardsOpenSourceAppAuthWaf", {
  env: { account: core.account, region: core.region },
  authStageArn: core.authStageArn,
});
authWafStack.addStackDependency(core);

activatePatchedNodeRuntime(core, ["x86_64", "arm64"]);
