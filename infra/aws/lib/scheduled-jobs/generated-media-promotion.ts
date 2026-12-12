import { createCachedNodejsFunction } from "../lambda-input-cache";
import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as lambdaNodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as rds from "aws-cdk-lib/aws-rds";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as scheduler from "aws-cdk-lib/aws-scheduler";
import { Construct } from "constructs";
import { backendNodejsProjectPaths, resolveFromRepoRoot } from "../nodejs-project-paths";
import { backendStructuredLoggingProps } from "../backend-lambda-logging";
import { createSentrySourceMapInjectionCommand } from "../sentry-source-maps";
import { getLambdaSentryRelease } from "../lambda-sentry-release";
import { createRdsCaBundleCopyCommand, rdsCaBundlePath } from "../rds-ca-bundle";
export interface GeneratedMediaPromotionProps {
  vpc: ec2.Vpc; lambdaSg: ec2.SecurityGroup; db: rds.DatabaseInstance;
  backendDbSecret: cdk.aws_secretsmanager.Secret; mediaAssetsBucket: s3.IBucket;
  sentryDsnSecretArn: string; sentryEnvironment: string; sentryRelease: string; sentryTracesSampleRate: string;
  mediaBlobCleanupEnabled: boolean;
  scheduleState: GeneratedMediaPromotionScheduleState;
  schedulerRole: iam.Role;
}
export interface GeneratedMediaPromotionResult {
  promotionFunction: lambdaNodejs.NodejsFunction;
  promotionScheduleArn: string;
  promotionScheduleName: string;
}
export type GeneratedMediaPromotionScheduleState = "DISABLED" | "ENABLED";
export const generatedMediaPromotionScheduleExpression = "rate(1 minute)";
export const generatedMediaPromotionScheduleName =
  "flashcards-open-source-app-generated-media-promotion";
export function generatedMediaPromotion(
  scope: Construct, props: GeneratedMediaPromotionProps): GeneratedMediaPromotionResult {
  const promotionFunction = createCachedNodejsFunction(
    scope, "GeneratedMediaPromotionHandler", {
      entry: resolveFromRepoRoot(
        "apps", "backend", "src", "entrypoints", "scheduledJobs", "lambda-generated-media-promotion.ts",
      ),
      handler: "handler", runtime: lambda.Runtime.NODEJS_24_X,
      timeout: cdk.Duration.minutes(2), memorySize: 512,
      ...backendStructuredLoggingProps,
      vpc: props.vpc, vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [props.lambdaSg],
      ...backendNodejsProjectPaths,
      copiedAssetPaths: [rdsCaBundlePath],
      bundling: {
        minify: true, sourceMap: true, bundleAwsSDK: true,
        commandHooks: {
          beforeBundling: () => [], beforeInstall: () => [],
          afterBundling: (_inputDir: string, outputDir: string) => [
            createRdsCaBundleCopyCommand(outputDir, rdsCaBundlePath),
            createSentrySourceMapInjectionCommand(outputDir),
          ],
        },
      },
      environment: {
        NODE_EXTRA_CA_CERTS: "/var/task/rds-global-bundle.pem",
        DB_SECRET_ARN: props.backendDbSecret.secretArn, DB_HOST: props.db.dbInstanceEndpointAddress,
        DB_NAME: "flashcards", MEDIA_ASSETS_S3_BUCKET_NAME: props.mediaAssetsBucket.bucketName,
        MEDIA_BLOB_CLEANUP_ENABLED: props.mediaBlobCleanupEnabled ? "true" : "false",
        SENTRY_ENVIRONMENT: props.sentryEnvironment,
        SENTRY_TRACES_SAMPLE_RATE: props.sentryTracesSampleRate,
      },
    },
  );
  promotionFunction.addEnvironment("SENTRY_RELEASE", getLambdaSentryRelease(promotionFunction));
  props.backendDbSecret.grantRead(promotionFunction);
  const sentryDsnSecret = cdk.aws_secretsmanager.Secret.fromSecretCompleteArn(
    scope, "GeneratedMediaPromotionSentryDsnSecret", props.sentryDsnSecretArn);
  sentryDsnSecret.grantRead(promotionFunction);
  promotionFunction.addEnvironment("SENTRY_DSN", sentryDsnSecret.secretValue.unsafeUnwrap());
  promotionFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ["s3:GetObject"],
    resources: [props.mediaAssetsBucket.arnForObjects("media/uploads/*")],
  }));
  promotionFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ["s3:GetObject"],
    resources: [props.mediaAssetsBucket.arnForObjects("media/blobs/sha256/*")],
  }));
  promotionFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ["s3:ListBucket"],
    resources: [props.mediaAssetsBucket.bucketArn],
    conditions: {
      StringLike: { "s3:prefix": `media/blobs/sha256/??/??/${"?".repeat(64)}` },
      NumericEquals: { "s3:max-keys": 1 },
    },
  }));
  promotionFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ["s3:PutObject"],
    resources: [props.mediaAssetsBucket.arnForObjects("media/blobs/sha256/*")],
  }));
  promotionFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ["s3:DeleteObject"],
    resources: [props.mediaAssetsBucket.arnForObjects("media/blobs/sha256/*")],
    conditions: {
      Null: {
        "s3:if-match": "false",
      },
    },
  }));
  // Objects of deleted chat files; see apps/backend/src/chatFiles/cleanup.ts.
  promotionFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ["s3:DeleteObject"],
    resources: [props.mediaAssetsBucket.arnForObjects("chat-files/*")],
  }));
  props.schedulerRole.addToPolicy(new iam.PolicyStatement({
    actions: ["lambda:InvokeFunction"],
    resources: [promotionFunction.functionArn],
  }));
  const promotionSchedule = new scheduler.CfnSchedule(
    scope,
    "GeneratedMediaPromotionSchedule",
    {
      description: "Reconcile generated-media promotions, orphaned permanent blobs and deleted chat files",
      flexibleTimeWindow: { mode: "OFF" },
      name: generatedMediaPromotionScheduleName,
      scheduleExpression: generatedMediaPromotionScheduleExpression,
      scheduleExpressionTimezone: "UTC",
      state: props.scheduleState, target: {
        arn: promotionFunction.functionArn, input: "{}", roleArn: props.schedulerRole.roleArn,
      },
    },
  );
  return {
    promotionFunction,
    promotionScheduleArn: promotionSchedule.attrArn,
    promotionScheduleName: generatedMediaPromotionScheduleName,
  };
}
