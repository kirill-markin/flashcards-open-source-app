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
import { backendNodejsProjectPaths, infraAwsNodejsProjectPaths, resolveFromRepoRoot } from "../nodejs-project-paths";
import { backendStructuredLoggingProps } from "../backend-lambda-logging";
import { createSentrySourceMapInjectionCommand } from "../sentry-source-maps";
import { getLambdaSentryRelease } from "../lambda-sentry-release";
import { createRdsCaBundleCopyCommand, rdsCaBundlePath } from "../rds-ca-bundle";

export interface GlobalMetricsProps {
  vpc: ec2.Vpc;
  lambdaSg: ec2.SecurityGroup;
  db: rds.DatabaseInstance;
  reportingDbSecret: cdk.aws_secretsmanager.ISecret;
  sentryDsnSecretArn: string | undefined;
  sentryEnvironment: string | undefined;
  sentryRelease: string | undefined;
  sentryTracesSampleRate: string | undefined;
  schedulerRole: iam.Role;
}

export interface GlobalMetricsResult {
  snapshotBucket: s3.Bucket;
  snapshotFunction: lambdaNodejs.NodejsFunction;
  snapshotFreshnessCheckerFunction: lambdaNodejs.NodejsFunction;
  snapshotObjectKey: string;
  levelOneDashboardObjectKey: string;
  adminFirstLaunchObjectKeys: ReadonlyArray<string>;
}

export const globalMetricsSnapshotObjectKey = "v1/global-snapshot.json";
const levelOneDashboardObjectKey = "v1/level-1-dashboard.json";
const { v2ObjectKeySuffix, v3ObjectKeySuffix } = require(
  resolveFromRepoRoot("apps", "backend", "src", "globalMetrics", "levelOneDashboardSnapshotStorage.json"),
) as Readonly<{ v2ObjectKeySuffix: string; v3ObjectKeySuffix: string }>;
const { objectKey, progressObjectKey } = require(
  resolveFromRepoRoot("apps", "backend", "src", "globalMetrics", "adminFirstLaunchSnapshotStorage.json"),
) as Readonly<{ objectKey: string; progressObjectKey: string }>;
const adminFirstLaunchObjectKeys = [objectKey, progressObjectKey];
export const globalMetricsSnapshotFreshnessMetricNamespace = "FlashcardsOpenSourceApp/GlobalMetrics";
export const globalMetricsSnapshotFreshnessMetricName = "GlobalMetricsSnapshotAgeHours";
export const globalMetricsSnapshotFreshnessMetricStackDimensionName = "StackName";
export const globalMetricsSnapshotFreshnessMaxAgeHours = 30;
export const globalMetricsSnapshotFreshnessCheckIntervalHours = 1;

const lambdaBundling: lambdaNodejs.BundlingOptions = {
  minify: true,
  sourceMap: true,
  commandHooks: {
    beforeBundling: () => [],
    beforeInstall: () => [],
    afterBundling: (_inputDir: string, outputDir: string) => [
      createRdsCaBundleCopyCommand(outputDir, rdsCaBundlePath),
      createSentrySourceMapInjectionCommand(outputDir),
    ],
  },
};

const freshnessCheckerBundling: lambdaNodejs.BundlingOptions = {
  minify: true,
  sourceMap: true,
};

function hasConfiguredValue(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}

function addOptionalSentryEnvironment(
  scope: Construct,
  fn: lambdaNodejs.NodejsFunction,
  props: GlobalMetricsProps,
): void {
  if (!hasConfiguredValue(props.sentryDsnSecretArn)) {
    return;
  }
  if (
    !hasConfiguredValue(props.sentryEnvironment) ||
    !hasConfiguredValue(props.sentryRelease) ||
    !hasConfiguredValue(props.sentryTracesSampleRate)
  ) {
    throw new Error("sentryEnvironment, sentryRelease, and sentryTracesSampleRate are required when sentryDsnSecretArn is configured");
  }

  const tracesSampleRate = Number(props.sentryTracesSampleRate);
  if (!Number.isFinite(tracesSampleRate) || tracesSampleRate < 0 || tracesSampleRate > 1) {
    throw new Error("sentryTracesSampleRate must be a number between 0 and 1");
  }

  const secret = cdk.aws_secretsmanager.Secret.fromSecretCompleteArn(
    scope,
    "GlobalMetricsSnapshotSentryDsnSecret",
    props.sentryDsnSecretArn,
  );
  secret.grantRead(fn);
  fn.addEnvironment("SENTRY_DSN", secret.secretValue.unsafeUnwrap());
  fn.addEnvironment("SENTRY_ENVIRONMENT", props.sentryEnvironment);
  fn.addEnvironment("SENTRY_RELEASE", getLambdaSentryRelease(fn));
  fn.addEnvironment("SENTRY_TRACES_SAMPLE_RATE", props.sentryTracesSampleRate);
}

export function globalMetrics(scope: Construct, props: GlobalMetricsProps): GlobalMetricsResult {
  const snapshotBucket = new s3.Bucket(scope, "GlobalMetricsSnapshotBucket", {
    encryption: s3.BucketEncryption.S3_MANAGED,
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    enforceSSL: true,
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    autoDeleteObjects: false,
  });

  const snapshotFunction = createCachedNodejsFunction(scope, "GlobalMetricsSnapshotHandler", {
    entry: resolveFromRepoRoot("apps", "backend", "src", "entrypoints", "scheduledJobs", "lambda-global-metrics-snapshot.ts"),
    handler: "handler",
    runtime: lambda.Runtime.NODEJS_24_X,
    timeout: cdk.Duration.minutes(5),
    memorySize: 512,
    ...backendStructuredLoggingProps,
    vpc: props.vpc,
    vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
    securityGroups: [props.lambdaSg],
    ...backendNodejsProjectPaths,
    copiedAssetPaths: [rdsCaBundlePath],
    bundling: lambdaBundling,
    environment: {
      NODE_EXTRA_CA_CERTS: "/var/task/rds-global-bundle.pem",
      REPORTING_DB_SECRET_ARN: props.reportingDbSecret.secretArn,
      DB_HOST: props.db.dbInstanceEndpointAddress,
      DB_NAME: "flashcards",
      GLOBAL_METRICS_S3_BUCKET_NAME: snapshotBucket.bucketName,
      GLOBAL_METRICS_S3_OBJECT_KEY: globalMetricsSnapshotObjectKey,
      LEVEL_ONE_DASHBOARD_S3_OBJECT_KEY: levelOneDashboardObjectKey,
    },
  });

  props.reportingDbSecret.grantRead(snapshotFunction);
  addOptionalSentryEnvironment(scope, snapshotFunction, props);
  const levelOneDashboardObjectArns = [
    snapshotBucket.arnForObjects(levelOneDashboardObjectKey),
    snapshotBucket.arnForObjects(`${levelOneDashboardObjectKey}${v2ObjectKeySuffix}`),
    snapshotBucket.arnForObjects(`${levelOneDashboardObjectKey}${v3ObjectKeySuffix}`),
  ];
  const publicObjectArns = [
    snapshotBucket.arnForObjects(globalMetricsSnapshotObjectKey),
    snapshotBucket.arnForObjects(`${globalMetricsSnapshotObjectKey}.v3`),
    ...levelOneDashboardObjectArns,
  ];
  const adminFirstLaunchObjectArns = adminFirstLaunchObjectKeys.map((key) => snapshotBucket.arnForObjects(key));
  snapshotFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ["s3:PutObject"],
    resources: [...publicObjectArns, ...adminFirstLaunchObjectArns],
  }));

  snapshotFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ["s3:GetObject"],
    resources: [...levelOneDashboardObjectArns, ...adminFirstLaunchObjectArns],
  }));
  // S3 distinguishes an unseeded key from denied access only for a principal that can list this bucket.
  snapshotFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ["s3:ListBucket"],
    resources: [snapshotBucket.bucketArn],
  }));

  props.schedulerRole.addToPolicy(new iam.PolicyStatement({
    actions: ["lambda:InvokeFunction"],
    resources: [snapshotFunction.functionArn],
  }));

  new scheduler.CfnSchedule(scope, "GlobalMetricsSnapshotDailySchedule", {
    description: "Generate the daily global metrics snapshot at 01:00 UTC",
    flexibleTimeWindow: { mode: "OFF" },
    scheduleExpression: "cron(0 1 * * ? *)",
    scheduleExpressionTimezone: "UTC",
    state: "ENABLED",
    target: {
      arn: snapshotFunction.functionArn,
      input: "{}",
      roleArn: props.schedulerRole.roleArn,
    },
  });

  new scheduler.CfnSchedule(scope, "AdminFirstLaunchSnapshotSchedule", {
    flexibleTimeWindow: { mode: "OFF" },
    scheduleExpression: "rate(10 minutes)",
    state: "ENABLED",
    target: {
      arn: snapshotFunction.functionArn,
      input: JSON.stringify({ kind: "admin-first-launch-snapshot" }),
      roleArn: props.schedulerRole.roleArn,
      retryPolicy: { maximumEventAgeInSeconds: 300, maximumRetryAttempts: 2 },
    },
  });

  const snapshotFreshnessCheckerFunction = createCachedNodejsFunction(
    scope,
    "GlobalMetricsSnapshotFreshnessCheckerHandler",
    {
      entry: resolveFromRepoRoot("infra", "aws", "lambda", "global-metrics-snapshot-freshness", "index.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_24_X,
      timeout: cdk.Duration.seconds(30),
      memorySize: 256,
      bundling: freshnessCheckerBundling,
      environment: {
        GLOBAL_METRICS_S3_BUCKET_NAME: snapshotBucket.bucketName,
        GLOBAL_METRICS_S3_OBJECT_KEY: globalMetricsSnapshotObjectKey,
        LEVEL_ONE_DASHBOARD_S3_OBJECT_KEY: levelOneDashboardObjectKey,
        GLOBAL_METRICS_FRESHNESS_METRIC_NAMESPACE: globalMetricsSnapshotFreshnessMetricNamespace,
        GLOBAL_METRICS_FRESHNESS_METRIC_NAME: globalMetricsSnapshotFreshnessMetricName,
        GLOBAL_METRICS_FRESHNESS_METRIC_STACK_DIMENSION_NAME:
          globalMetricsSnapshotFreshnessMetricStackDimensionName,
        GLOBAL_METRICS_FRESHNESS_METRIC_STACK_DIMENSION_VALUE: cdk.Stack.of(scope).stackName,
        GLOBAL_METRICS_FRESHNESS_MAX_AGE_HOURS: globalMetricsSnapshotFreshnessMaxAgeHours.toString(),
      },
      ...infraAwsNodejsProjectPaths,
    },
  );

  snapshotFreshnessCheckerFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ["s3:GetObject"],
    resources: publicObjectArns,
  }));
  snapshotFreshnessCheckerFunction.addToRolePolicy(new iam.PolicyStatement({
    actions: ["cloudwatch:PutMetricData"],
    resources: ["*"],
  }));

  props.schedulerRole.addToPolicy(new iam.PolicyStatement({
    actions: ["lambda:InvokeFunction"],
    resources: [snapshotFreshnessCheckerFunction.functionArn],
  }));

  new scheduler.CfnSchedule(scope, "GlobalMetricsSnapshotFreshnessHourlySchedule", {
    description: "Check the global metrics snapshot freshness every hour",
    flexibleTimeWindow: { mode: "OFF" },
    scheduleExpression: "cron(0 * * * ? *)",
    scheduleExpressionTimezone: "UTC",
    state: "ENABLED",
    target: {
      arn: snapshotFreshnessCheckerFunction.functionArn,
      input: "{}",
      roleArn: props.schedulerRole.roleArn,
    },
  });

  return {
    snapshotBucket,
    snapshotFunction,
    snapshotFreshnessCheckerFunction,
    snapshotObjectKey: globalMetricsSnapshotObjectKey,
    levelOneDashboardObjectKey,
    adminFirstLaunchObjectKeys,
  };
}
