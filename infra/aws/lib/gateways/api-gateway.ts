import { createCachedNodejsFunction } from "../lambda-input-cache";
import { createHash } from "node:crypto";
import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as rds from "aws-cdk-lib/aws-rds";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as lambdaNodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as apigw from "aws-cdk-lib/aws-apigateway";
import * as logs from "aws-cdk-lib/aws-logs";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as s3 from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";
import { catalogBrowseIndexPointerObjectKey, catalogDumpPointerObjectKey } from "../catalog-dump";
import { backendNodejsProjectPaths, resolveFromRepoRoot } from "../nodejs-project-paths";
import { backendStructuredLoggingProps } from "../backend-lambda-logging";
import {
  backendHandlerReservedConcurrency,
  chatLiveHandlerReservedConcurrency,
  chatRunWorkerHandlerReservedConcurrency,
  databasePoolMaxConnectionsEnvName,
  databasePoolMaxConnectionsEnvValue,
  directImageIngestionHandlerReservedConcurrency,
} from "../lambda-database-capacity";
import { buildCookieDomains } from "../cookie-domains";
import { parsePublicOrigin } from "../public-origin";
import { createSafeApiGatewayAccessLogFormat } from "./api-gateway-access-log";
import { createChatSandboxFunction } from "./chat-sandbox";
import { createSentrySourceMapInjectionCommand, getDockerSentryCliPath } from "../sentry-source-maps";
import { getLambdaSentryRelease } from "../lambda-sentry-release";
import { createRdsCaBundleCopyCommand, rdsCaBundlePath } from "../rds-ca-bundle";
import { workspaceExportsPrefix } from "../media-assets";

const { v2ObjectKeySuffix, v3ObjectKeySuffix } = require(
  resolveFromRepoRoot("apps", "backend", "src", "globalMetrics", "levelOneDashboardSnapshotStorage.json"),
) as Readonly<{ v2ObjectKeySuffix: string; v3ObjectKeySuffix: string }>;

export interface ApiGatewayProps {
  vpc: ec2.Vpc;
  lambdaSg: ec2.SecurityGroup;
  db: rds.DatabaseInstance;
  backendDbSecret: cdk.aws_secretsmanager.Secret;
  reportingDbSecret: cdk.aws_secretsmanager.ISecret;
  baseDomain: string;
  siteBaseUrl: string | undefined;
  // Optional per-deploy override for the API origin the backend publishes in the
  // discovery payload, the agent next-step links and the catalog dump. It moves
  // only what the backend advertises: every acceptance list below keeps naming
  // the hosts it names today, and api.<baseDomain> keeps answering either way.
  apiBaseUrl: string | undefined;
  apiCertificateArn: string | undefined;
  // Optional second public API host, already resolved (../alternate-host.ts) and
  // undefined unless both of its context values are set. api.<baseDomain> is
  // created and mapped either way.
  apiAlternateHost: string | undefined;
  apiAlternateCertificateArn: string | undefined;
  // Second hosts serving the same browser clients, resolved by the stack. They
  // create nothing here; they only widen the CORS allowlists below, because a
  // host the API does not allow as an origin fails every preflight. The auth
  // host is one of them: its login pages post anonymous analytics to this API.
  authAlternateHost: string | undefined;
  // Owned by the CloudFront distributions, not by this gateway: only allowed
  // here as browser origins. Undefined unless that distribution serves them.
  webAdditionalHost: string | undefined;
  adminAdditionalHost: string | undefined;
  // Where server-generated links send people, decided once by the stack. It is
  // not an allowlist: app.<baseDomain> stays an allowed browser origin below
  // whether or not it is still the host those links name.
  publicAppOrigin: string;
  // Adds a candidate domain to COOKIE_DOMAIN. Unset means baseDomain alone, so
  // moving browsers to another domain is its own switch.
  cookieDomain: string | undefined;
  appleIapSecretArn: string | undefined;
  googlePlayBillingConfig: string | undefined;
  stripeBillingSecretArn: string | undefined;
  stripeCheckoutLiveEnabled: boolean;
  // Undefined keeps the new-browser-guest Turnstile challenge off.
  guestChallengeSecretName: string | undefined;
  openAiApiKeySecretArn: string | undefined;
  sentryDsnSecretArn: string | undefined;
  sentryEnvironment: string | undefined;
  sentryRelease: string | undefined;
  sentryTracesSampleRate: string | undefined;
  resendApiKeySecretArn: string | undefined;
  resendSenderEmail: string | undefined;
  demoEmailDostip: string | undefined;
  globalMetricsVisible: boolean;
  globalMetricsSnapshotBucket: s3.IBucket;
  globalMetricsSnapshotObjectKey: string;
  levelOneDashboardObjectKey: string;
  adminFirstLaunchObjectKeys: ReadonlyArray<string>;
  mediaAssetsBucket: s3.IBucket;
  catalogDumpFunction: lambda.IFunction;
  catalogDumpArtifact: CatalogDumpArtifactConfig;
  userPoolId: string;
  userPoolArn: string;
  userPoolClientId: string;
}

export interface ApiGatewayResult {
  restApi: apigw.RestApi;
  accessLogGroup: logs.LogGroup;
  backendFn: lambdaNodejs.NodejsFunction;
  directImageIngestionFn: lambdaNodejs.NodejsFunction;
  chatWorkerFn: lambdaNodejs.NodejsFunction;
  chatLiveFn: lambdaNodejs.NodejsFunction;
  chatLiveFunctionUrl: lambda.FunctionUrl;
}

interface BackendFunctionProps {
  constructId: string;
  entry: string;
  baseDomain: string;
  publicApiOrigin: string;
  publicAppOrigin: string;
  publicSiteOrigin: string;
  // The accepted app origin PUBLIC_APP_BASE_URL does not carry, and the second
  // auth origin; each undefined unless configured. The app layer builds the
  // public-catalog and anonymous-analytics CORS allowlists from the environment,
  // so without these it answers the preflight API Gateway already allows and then
  // refuses the request (getConfiguredPublicCatalogCorsOrigins in
  // apps/backend/src/shared/publicUrls.ts).
  publicAppAdditionalOrigin: string | undefined;
  publicAuthAlternateOrigin: string | undefined;
  vpc: ec2.Vpc;
  lambdaSg: ec2.SecurityGroup;
  db: rds.DatabaseInstance;
  backendDbSecret: cdk.aws_secretsmanager.Secret;
  reportingDbSecret: cdk.aws_secretsmanager.ISecret;
  backendCsrfSecret: cdk.aws_secretsmanager.Secret;
  backendChatLiveAuthSecret: cdk.aws_secretsmanager.Secret;
  allowedOrigins: string[];
  userPoolId: string;
  userPoolArn: string;
  userPoolClientId: string;
  openAiApiKeySecretArn: string | undefined;
  sentryConfig: BackendSentryConfig;
  resendApiKeySecretArn: string | undefined;
  resendSenderEmail: string | undefined;
  demoEmailDostip: string | undefined;
  globalMetricsConfig: GlobalMetricsConfig | undefined;
  mediaAssetsBucket: s3.IBucket | undefined;
  catalogDumpFunction: lambda.IFunction | undefined;
  catalogDumpArtifactConfig: CatalogDumpArtifactConfig | undefined;
  memorySize: number;
  architecture: lambda.Architecture;
  timeout: cdk.Duration;
  bundling: lambdaNodejs.BundlingOptions;
  // Required, not defaulted: each caller states its own share of the Postgres connection budget
  // defined in ../lambda-database-capacity.ts rather than silently inheriting one.
  reservedConcurrentExecutions: number;
}

interface DirectImageIngestionFunctionProps {
  baseDomain: string;
  publicApiOrigin: string;
  publicSiteOrigin: string;
  vpc: ec2.Vpc;
  lambdaSg: ec2.SecurityGroup;
  db: rds.DatabaseInstance;
  backendDbSecret: cdk.aws_secretsmanager.Secret;
  backendCsrfSecret: cdk.aws_secretsmanager.Secret;
  allowedOrigins: string[];
  userPoolId: string;
  userPoolClientId: string;
  demoEmailDostip: string | undefined;
  mediaAssetsBucket: s3.IBucket;
  catalogDumpFunction: lambda.IFunction;
}

export const publicRestApiDefaultIntegrationTimeoutSeconds = 29;
const browserGuestCreationMethodPath = "/guest-auth/browser/session/POST";
// Product analytics ingest is the one route whose traffic scales with client instrumentation rather
// than with product use, so it is throttled tighter than the stage-wide limit. The real protection
// for the database is the analytics writer's own capped pool; this keeps a broken client release
// from spending the stage's shared budget before that cap is reached.
const productAnalyticsIngestMethodPath = "/analytics/events/POST";
const productAnalyticsIngestThrottlingRateLimit = 20;
const productAnalyticsIngestThrottlingBurstLimit = 40;
const anonymousAnalyticsMethodPath = "/analytics/anonymous-events/POST";
// The path the same collector answered before it accepted every client-reportable event name.
// Released web and auth builds still post there, so it keeps its own throttle entry.
const legacyCatalogInstallAnalyticsMethodPath = "/analytics/catalog-install-events/POST";
export const directImageIngestionMaximumOnDemandInitSeconds = 10;
export const directImageIngestionLambdaTimeoutSeconds = 15;

const allowAllRobotsBody = "User-agent: *\nDisallow:\n";

/**
 * The static robots.txt served beside the API on every API custom domain. It is
 * a separate REST API because a custom domain maps it on its own base path.
 */
function createApiRobotsApi(scope: Construct): apigw.RestApi {
  const robotsApi = new apigw.RestApi(scope, "ApiRobots", {
    restApiName: "flashcards-open-source-app-api-robots",
    description: "Static robots.txt for the public API host",
    cloudWatchRole: false,
    endpointConfiguration: {
      types: [apigw.EndpointType.REGIONAL],
    },
  });
  robotsApi.root.addMethod(
    "GET",
    new apigw.MockIntegration({
      requestTemplates: {
        "application/json": '{"statusCode": 200}',
      },
      integrationResponses: [
        {
          statusCode: "200",
          responseParameters: {
            "method.response.header.Content-Type": "'text/plain; charset=utf-8'",
          },
          responseTemplates: {
            "text/plain": allowAllRobotsBody,
          },
        },
      ],
    }),
    {
      methodResponses: [
        {
          statusCode: "200",
          responseParameters: {
            "method.response.header.Content-Type": true,
          },
        },
      ],
    },
  );
  return robotsApi;
}

/**
 * The browser origins of the hosts that are configured, in the order given. An
 * unconfigured host contributes nothing, so with none set every allowlist is
 * byte-identical to the one the stack has today.
 */
function createConfiguredHostOrigins(
  hosts: ReadonlyArray<string | undefined>,
): ReadonlyArray<string> {
  return hosts
    .filter((host): host is string => host !== undefined)
    .map((host) => parsePublicOrigin(`https://${host}`, "extraHost"));
}

export type DirectImageIngestionApiRoutes = Readonly<{
  workspaceImages: apigw.Resource;
  catalogCardImages: apigw.Resource;
  catalogCover: apigw.Resource;
  catalogCollectionCover: apigw.Resource;
}>;

export function addDirectImageIngestionApiRoutes(
  restApi: apigw.RestApi,
  sharedIntegration: apigw.Integration,
  directIntegration: apigw.Integration,
): DirectImageIngestionApiRoutes {
  const workspaces = restApi.root.addResource("workspaces");
  workspaces.addMethod("ANY", sharedIntegration);
  const workspace = workspaces.addResource("{workspaceId}");
  workspace.addMethod("ANY", sharedIntegration);
  workspace.addResource("{proxy+}").addMethod("ANY", sharedIntegration);
  const mediaAssets = workspace.addResource("media-assets");
  mediaAssets.addMethod("ANY", sharedIntegration);
  mediaAssets.addResource("{proxy+}").addMethod("ANY", sharedIntegration);
  const directImages = mediaAssets.addResource("images");
  directImages.addMethod("ANY", sharedIntegration);
  directImages.addMethod("POST", directIntegration);

  const admin = restApi.root.addResource("admin");
  admin.addMethod("ANY", sharedIntegration);
  admin.addResource("{proxy+}").addMethod("ANY", sharedIntegration);
  const catalog = admin.addResource("catalog");
  catalog.addMethod("ANY", sharedIntegration);
  catalog.addResource("{proxy+}").addMethod("ANY", sharedIntegration);
  const packages = catalog.addResource("packages");
  packages.addMethod("ANY", sharedIntegration);
  const catalogPackage = packages.addResource("{packageId}");
  catalogPackage.addMethod("ANY", sharedIntegration);
  catalogPackage.addResource("{proxy+}").addMethod("ANY", sharedIntegration);
  const catalogPackageVersions = catalogPackage.addResource("versions");
  catalogPackageVersions.addMethod("ANY", sharedIntegration);
  catalogPackageVersions.addMethod("GET", sharedIntegration);
  catalogPackageVersions.addResource("{proxy+}").addMethod("ANY", sharedIntegration);
  const packageMediaAssets = catalogPackage.addResource("media-assets");
  packageMediaAssets.addMethod("ANY", sharedIntegration);
  packageMediaAssets.addResource("{proxy+}").addMethod("ANY", sharedIntegration);
  const catalogCardImages = packageMediaAssets.addResource("images");
  catalogCardImages.addMethod("ANY", sharedIntegration);
  catalogCardImages.addMethod("POST", directIntegration);
  const catalogCover = catalogPackage.addResource("cover");
  catalogCover.addMethod("ANY", sharedIntegration);
  catalogCover.addMethod("PUT", directIntegration);

  const collections = catalog.addResource("collections");
  collections.addMethod("ANY", sharedIntegration);
  const catalogCollection = collections.addResource("{collectionId}");
  catalogCollection.addMethod("ANY", sharedIntegration);
  catalogCollection.addResource("{proxy+}").addMethod("ANY", sharedIntegration);
  const catalogCollectionCover = catalogCollection.addResource("cover");
  catalogCollectionCover.addMethod("ANY", sharedIntegration);
  catalogCollectionCover.addMethod("PUT", directIntegration);
  return {
    workspaceImages: directImages,
    catalogCardImages,
    catalogCover,
    catalogCollectionCover,
  };
}

interface GlobalMetricsConfig {
  visible: boolean;
  snapshotBucket: s3.IBucket;
  snapshotObjectKey: string;
  levelOneDashboardObjectKey: string;
  adminFirstLaunchObjectKeys: ReadonlyArray<string>;
}

interface CatalogDumpArtifactConfig {
  bucket: s3.IBucket;
  cdnBaseUrl: string;
}

export interface BackendSentryConfig {
  dsnSecretArn: string | undefined;
  environment: string | undefined;
  release: string | undefined;
  tracesSampleRate: string | undefined;
}

interface ResolvedBackendSentryConfig {
  dsnSecretArn: string;
  environment: string;
  release: string;
  tracesSampleRate: string;
}

export interface GatewayErrorResponseHeaders {
  readonly [headerName: string]: string;
  readonly "Access-Control-Allow-Origin": string;
  readonly Vary: string;
  readonly "Access-Control-Allow-Headers": string;
  readonly "Access-Control-Allow-Methods": string;
  readonly "Access-Control-Allow-Credentials": string;
  readonly "Access-Control-Expose-Headers": string;
  readonly "X-Request-Id": string;
}

const browserCorsAllowHeaders = [
  "content-type",
  "authorization",
  "x-csrf-token",
  "sentry-trace",
  "baggage",
  "x-chat-request-id",
  "x-chat-resume-attempt-id",
  "x-chat-live-client-id",
  "x-client-platform",
  "x-client-version",
  "x-media-asset-id",
  "x-media-source-url",
  "x-media-created-at",
  "x-media-client-updated-at",
  "x-media-last-modified-by-replica-id",
  "x-media-last-operation-id",
  "x-package-media-key",
  "x-openai-api-key",
  "x-ai-consent-id",
] as const;

const browserCorsExposeHeaders = [
  "content-disposition",
  "x-request-id",
] as const;
const chatLiveFunctionUrlCorsExposeHeaders = [
  ...browserCorsExposeHeaders,
  "retry-after",
  "x-amzn-requestid",
] as const;
const dockerBundlingRepoRootPath = "/asset-repo-root";

const gatewayErrorCorsExposeHeaders = [
  ...browserCorsExposeHeaders,
  "x-amzn-requestid",
  "x-amz-apigw-id",
] as const;

// Chrome caps Access-Control-Max-Age at 2 hours; without it a preflight is reused for 5 seconds.
const browserCorsPreflightMaxAge = cdk.Duration.seconds(7_200);

export const globalMetricsCorsPreflightOptions: apigw.CorsOptions = {
  allowOrigins: ["*"],
  allowMethods: ["GET", "OPTIONS"],
  allowHeaders: ["content-type", "authorization", "sentry-trace", "baggage"],
  maxAge: browserCorsPreflightMaxAge,
};

function createBrowserCorsPreflightOptions(allowedOrigins: string[]): apigw.CorsOptions {
  return {
    allowOrigins: allowedOrigins,
    allowMethods: ["GET", "POST", "PUT", "PATCH", "OPTIONS"],
    allowHeaders: [...browserCorsAllowHeaders],
    allowCredentials: true,
    maxAge: browserCorsPreflightMaxAge,
  };
}

function createPublicCatalogCorsPreflightOptions(allowedOrigins: string[]): apigw.CorsOptions {
  return {
    allowOrigins: allowedOrigins,
    allowMethods: ["GET", "OPTIONS"],
    allowHeaders: ["content-type", "sentry-trace", "baggage", "x-client-platform", "x-client-version"],
    maxAge: browserCorsPreflightMaxAge,
  };
}

function createAnonymousAnalyticsCorsPreflightOptions(allowedOrigins: string[]): apigw.CorsOptions {
  return {
    allowOrigins: allowedOrigins,
    allowMethods: ["POST", "OPTIONS"],
    allowHeaders: ["content-type", "sentry-trace", "baggage"],
    maxAge: browserCorsPreflightMaxAge,
  };
}

export function createChatLiveFunctionUrlCorsOptions(
  allowedOrigins: readonly string[],
): lambda.FunctionUrlCorsOptions {
  return {
    allowedOrigins: [...allowedOrigins],
    allowedMethods: [lambda.HttpMethod.GET],
    allowedHeaders: [...browserCorsAllowHeaders],
    exposedHeaders: [...chatLiveFunctionUrlCorsExposeHeaders],
    allowCredentials: true,
    maxAge: browserCorsPreflightMaxAge,
  };
}

export function createGatewayErrorResponseHeaders(): GatewayErrorResponseHeaders {
  return {
    "Access-Control-Allow-Origin": "method.request.header.Origin",
    "Vary": "'Origin'",
    "Access-Control-Allow-Headers": `'${browserCorsAllowHeaders.join(",")}'`,
    "Access-Control-Allow-Methods": "'GET,POST,PUT,PATCH,OPTIONS'",
    "Access-Control-Allow-Credentials": "'true'",
    "Access-Control-Expose-Headers": `'${gatewayErrorCorsExposeHeaders.join(",")}'`,
    "X-Request-Id": "context.requestId",
  };
}

function isConcreteIntegration(
  integration: apigw.CfnMethod.IntegrationProperty | cdk.IResolvable | undefined,
): integration is apigw.CfnMethod.IntegrationProperty {
  return integration !== undefined && !cdk.Token.isUnresolved(integration);
}

function isConcreteIntegrationResponse(
  response: apigw.CfnMethod.IntegrationResponseProperty | cdk.IResolvable,
): response is apigw.CfnMethod.IntegrationResponseProperty {
  return !cdk.Token.isUnresolved(response);
}

function addTextContentHandlingToIntegrationResponses(
  responses: Array<apigw.CfnMethod.IntegrationResponseProperty | cdk.IResolvable> | cdk.IResolvable | undefined,
  methodNodePath: string,
): Array<apigw.CfnMethod.IntegrationResponseProperty | cdk.IResolvable> {
  if (!Array.isArray(responses)) {
    throw new Error(`Expected API Gateway mock integration responses to be concrete for ${methodNodePath}`);
  }

  return responses.map((response) => {
    if (!isConcreteIntegrationResponse(response)) {
      throw new Error(`Expected API Gateway mock integration response to be concrete for ${methodNodePath}`);
    }

    return {
      ...response,
      contentHandling: apigw.ContentHandling.CONVERT_TO_TEXT,
    };
  });
}

export function addTextContentHandlingToMockOptionsMethods(restApi: apigw.RestApi): void {
  const latestDeployment = restApi.latestDeployment;

  if (latestDeployment === undefined) {
    throw new Error("API Gateway mock content handling requires a deployed RestApi so the stage is redeployed");
  }

  for (const node of restApi.node.findAll()) {
    if (!apigw.CfnMethod.isCfnMethod(node) || node.httpMethod !== "OPTIONS") {
      continue;
    }

    const integration = node.integration;

    if (!isConcreteIntegration(integration) || integration.type !== apigw.IntegrationType.MOCK) {
      continue;
    }

    node.integration = {
      ...integration,
      contentHandling: apigw.ContentHandling.CONVERT_TO_TEXT,
      integrationResponses: addTextContentHandlingToIntegrationResponses(integration.integrationResponses, node.node.path),
    };
  }

  latestDeployment.addToLogicalId({
    apiGatewayMockOptionsContentHandling: apigw.ContentHandling.CONVERT_TO_TEXT,
  });
}

export function createLegacyAuthNotFoundIntegration(): apigw.MockIntegration {
  return new apigw.MockIntegration({
    contentHandling: apigw.ContentHandling.CONVERT_TO_TEXT,
    requestTemplates: {
      "application/json": '{"statusCode": 404}',
    },
    integrationResponses: [
      {
        statusCode: "404",
        contentHandling: apigw.ContentHandling.CONVERT_TO_TEXT,
        responseTemplates: {
          "application/json": '{"error":"Not found"}',
        },
      },
    ],
  });
}

function createLambdaBundling(
  input: Readonly<{
    nodeModules: ReadonlyArray<string>;
    forceDockerBundling: boolean;
  }>,
): lambdaNodejs.BundlingOptions {
  return {
    minify: true,
    sourceMap: true,
    ...(input.nodeModules.length === 0 ? {} : { nodeModules: [...input.nodeModules] }),
    ...(input.forceDockerBundling
      ? {
          forceDockerBundling: true,
          volumes: [
            {
              hostPath: resolveFromRepoRoot(),
              containerPath: dockerBundlingRepoRootPath,
              consistency: cdk.DockerVolumeConsistency.CONSISTENT,
            },
          ],
          environment: {
            SENTRY_BACKEND_CLI_PATH: getDockerSentryCliPath(dockerBundlingRepoRootPath),
          },
        }
      : {}),
    commandHooks: {
      beforeBundling: () => [],
      beforeInstall: () => [],
      afterBundling: (_inputDir: string, outputDir: string) => [
        createRdsCaBundleCopyCommand(
          outputDir,
          input.forceDockerBundling
            ? `${dockerBundlingRepoRootPath}/.cache/lambda-build/rds-global-bundle.pem`
            : rdsCaBundlePath,
        ),
        createSentrySourceMapInjectionCommand(outputDir),
      ],
    },
  };
}

function addLambdaSecretEnvironment(
  scope: Construct,
  fn: lambdaNodejs.NodejsFunction,
  secretArn: string | undefined,
  constructId: string,
  environmentVariableName: string,
): void {
  if (secretArn === undefined || secretArn === "") {
    return;
  }

  const secret = cdk.aws_secretsmanager.Secret.fromSecretCompleteArn(scope, constructId, secretArn);
  secret.grantRead(fn);
  fn.addEnvironment(environmentVariableName, secret.secretValue.unsafeUnwrap());
}

function addGlobalMetricsEnvironment(
  fn: lambdaNodejs.NodejsFunction,
  config: GlobalMetricsConfig,
): void {
  fn.addEnvironment("GLOBAL_METRICS_VISIBLE", config.visible ? "true" : "false");
  fn.addEnvironment("GLOBAL_METRICS_S3_BUCKET_NAME", config.snapshotBucket.bucketName);
  fn.addEnvironment("GLOBAL_METRICS_S3_OBJECT_KEY", config.snapshotObjectKey);
  fn.addEnvironment("LEVEL_ONE_DASHBOARD_S3_OBJECT_KEY", config.levelOneDashboardObjectKey);
  fn.addToRolePolicy(new cdk.aws_iam.PolicyStatement({
    actions: ["s3:GetObject"],
    resources: [
      config.snapshotBucket.arnForObjects(config.snapshotObjectKey),
      config.snapshotBucket.arnForObjects(`${config.snapshotObjectKey}.v3`),
      config.snapshotBucket.arnForObjects(config.levelOneDashboardObjectKey),
      config.snapshotBucket.arnForObjects(`${config.levelOneDashboardObjectKey}${v2ObjectKeySuffix}`),
      config.snapshotBucket.arnForObjects(`${config.levelOneDashboardObjectKey}${v3ObjectKeySuffix}`),
      ...config.adminFirstLaunchObjectKeys.map((key) => config.snapshotBucket.arnForObjects(key)),
    ],
  }));
  fn.addToRolePolicy(new cdk.aws_iam.PolicyStatement({
    actions: ["s3:ListBucket"],
    resources: [config.snapshotBucket.bucketArn],
    conditions: {
      StringEquals: { "s3:prefix": config.adminFirstLaunchObjectKeys },
      NumericEquals: { "s3:max-keys": 1 },
    },
  }));
}

/**
 * Lets `GET /v1/catalog` and `GET /v1/catalog/browse-index` serve the current
 * immutable catalog artifacts instead of recomputing them per request. The
 * routes read only the pointer aliases, so the grant names those objects rather
 * than the prefix the builder writes.
 */
function addCatalogDumpArtifactEnvironment(
  fn: lambdaNodejs.NodejsFunction,
  config: CatalogDumpArtifactConfig,
): void {
  fn.addEnvironment("CATALOG_DUMP_S3_BUCKET_NAME", config.bucket.bucketName);
  fn.addEnvironment("CATALOG_DUMP_CDN_BASE_URL", config.cdnBaseUrl);
  fn.addToRolePolicy(new cdk.aws_iam.PolicyStatement({
    actions: ["s3:GetObject"],
    resources: [
      config.bucket.arnForObjects(catalogDumpPointerObjectKey),
      config.bucket.arnForObjects(catalogBrowseIndexPointerObjectKey),
    ],
  }));
}

/**
 * Lets one request-serving function trigger a public catalog dump rebuild after
 * an admin operation changed published catalog output. Nothing rebuilds the
 * artifact on a schedule, so only the functions serving those admin routes get
 * the function name and the invoke permission, scoped to the builder alone.
 */
function addCatalogDumpRefreshEnvironment(
  fn: lambdaNodejs.NodejsFunction,
  catalogDumpFunction: lambda.IFunction,
): void {
  fn.addEnvironment("CATALOG_DUMP_FUNCTION_NAME", catalogDumpFunction.functionName);
  fn.addToRolePolicy(new cdk.aws_iam.PolicyStatement({
    actions: ["lambda:InvokeFunction"],
    resources: [catalogDumpFunction.functionArn],
  }));
}

export function createMediaAssetsObjectPolicyStatement(bucket: s3.IBucket): cdk.aws_iam.PolicyStatement {
  return new cdk.aws_iam.PolicyStatement({
    actions: [
      "s3:AbortMultipartUpload",
      "s3:GetObject",
      "s3:ListMultipartUploadParts",
      "s3:PutObject",
    ],
    resources: [
      bucket.arnForObjects("media/blobs/*"),
      bucket.arnForObjects("media/uploads/*"),
    ],
  });
}

/**
 * Files of a chat session, and the uploads a client stages for one, live under this prefix; see
 * apps/backend/src/chatFiles/storage.ts. The API signs the staged PUT under this grant.
 */
export function createChatFilesObjectPolicyStatement(bucket: s3.IBucket): cdk.aws_iam.PolicyStatement {
  return new cdk.aws_iam.PolicyStatement({
    actions: [
      "s3:GetObject",
      "s3:PutObject",
    ],
    resources: [bucket.arnForObjects("chat-files/*")],
  });
}

export function createDirectImageIngestionObjectPolicyStatement(
  bucket: s3.IBucket,
): cdk.aws_iam.PolicyStatement {
  return new cdk.aws_iam.PolicyStatement({
    actions: [
      "s3:GetObject",
      "s3:PutObject",
    ],
    resources: [bucket.arnForObjects("media/blobs/*")],
  });
}

function addMediaAssetsEnvironment(
  fn: lambdaNodejs.NodejsFunction,
  bucket: s3.IBucket,
): void {
  fn.addEnvironment("MEDIA_ASSETS_S3_BUCKET_NAME", bucket.bucketName);
  fn.addToRolePolicy(createMediaAssetsObjectPolicyStatement(bucket));
}

function hasConfiguredValue(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}

function getResolvedBackendSentryConfig(config: BackendSentryConfig): ResolvedBackendSentryConfig | null {
  if (!hasConfiguredValue(config.dsnSecretArn)) {
    return null;
  }

  if (!hasConfiguredValue(config.environment)) {
    throw new Error("sentryEnvironment is required when sentryDsnSecretArn is configured");
  }
  if (!hasConfiguredValue(config.release)) {
    throw new Error("sentryRelease is required when sentryDsnSecretArn is configured");
  }
  if (!hasConfiguredValue(config.tracesSampleRate)) {
    throw new Error("sentryTracesSampleRate is required when sentryDsnSecretArn is configured");
  }

  const tracesSampleRate = Number(config.tracesSampleRate);
  if (!Number.isFinite(tracesSampleRate) || tracesSampleRate < 0 || tracesSampleRate > 1) {
    throw new Error("sentryTracesSampleRate must be a number between 0 and 1");
  }

  return {
    dsnSecretArn: config.dsnSecretArn,
    environment: config.environment,
    release: config.release,
    tracesSampleRate: config.tracesSampleRate,
  };
}

function addBackendSentryEnvironment(
  scope: Construct,
  fn: lambdaNodejs.NodejsFunction,
  config: BackendSentryConfig,
  constructId: string,
): void {
  const resolvedConfig = getResolvedBackendSentryConfig(config);
  if (resolvedConfig === null) {
    return;
  }

  addLambdaSecretEnvironment(scope, fn, resolvedConfig.dsnSecretArn, `${constructId}SentryDsnSecret`, "SENTRY_DSN");
  fn.addEnvironment("SENTRY_ENVIRONMENT", resolvedConfig.environment);
  fn.addEnvironment("SENTRY_RELEASE", getLambdaSentryRelease(fn));
  fn.addEnvironment("SENTRY_TRACES_SAMPLE_RATE", resolvedConfig.tracesSampleRate);
}

function createBackendFunction(scope: Construct, props: BackendFunctionProps): lambdaNodejs.NodejsFunction {
  const fn = createCachedNodejsFunction(scope, props.constructId, {
    entry: props.entry,
    handler: "handler",
    runtime: lambda.Runtime.NODEJS_24_X,
    architecture: props.architecture,
    timeout: props.timeout,
    memorySize: props.memorySize,
    reservedConcurrentExecutions: props.reservedConcurrentExecutions,
    ...backendStructuredLoggingProps,
    vpc: props.vpc,
    vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
    securityGroups: [props.lambdaSg],
    ...backendNodejsProjectPaths,
    copiedAssetPaths: [rdsCaBundlePath],
    bundling: props.bundling,
    environment: {
      NODE_EXTRA_CA_CERTS: "/var/task/rds-global-bundle.pem",
      DB_SECRET_ARN: props.backendDbSecret.secretArn,
      REPORTING_DB_SECRET_ARN: props.reportingDbSecret.secretArn,
      DB_HOST: props.db.dbInstanceEndpointAddress,
      DB_NAME: "flashcards",
      [databasePoolMaxConnectionsEnvName]: databasePoolMaxConnectionsEnvValue,
      AUTH_MODE: "cognito",
      COGNITO_USER_POOL_ID: props.userPoolId,
      COGNITO_CLIENT_ID: props.userPoolClientId,
      COGNITO_REGION: cdk.Stack.of(scope).region,
      BACKEND_ALLOWED_ORIGINS: props.allowedOrigins.join(","),
      BACKEND_CSRF_SECRET_ARN: props.backendCsrfSecret.secretArn,
      BACKEND_CHAT_LIVE_AUTH_SECRET_ARN: props.backendChatLiveAuthSecret.secretArn,
      PUBLIC_API_BASE_URL: `${props.publicApiOrigin}/v1`,
      // Pinned to baseDomain, with no override beside publicApiOrigin above: this
      // value is not only advertised. The backend matches it exactly as an entry
      // of the anonymous-analytics CORS allowlist
      // (getConfiguredAnonymousAnalyticsCorsOrigins in
      // apps/backend/src/shared/publicUrls.ts), and the auth service publishes the
      // same string as its OAuth issuer (docs/published-api-origin.md).
      PUBLIC_AUTH_BASE_URL: `https://auth.${props.baseDomain}`,
      PUBLIC_APP_BASE_URL: props.publicAppOrigin,
      // Public marketing-site origin for the discovery legal links. Defaults to
      // the apex domain; an optional CDK `siteBaseUrl` context overrides it.
      PUBLIC_SITE_BASE_URL: props.publicSiteOrigin,
      // Appended to the app layer's own CORS allowlists, never substituted for the
      // primary origins above. Absent unless the second host is configured, so an
      // unconfigured deployment has a byte-identical environment.
      ...(props.publicAppAdditionalOrigin === undefined
        ? {}
        : { PUBLIC_APP_ADDITIONAL_BASE_URL: props.publicAppAdditionalOrigin }),
      ...(props.publicAuthAlternateOrigin === undefined
        ? {}
        : { PUBLIC_AUTH_ALTERNATE_BASE_URL: props.publicAuthAlternateOrigin }),
    },
  });

  props.backendDbSecret.grantRead(fn);
  props.reportingDbSecret.grantRead(fn);
  props.backendCsrfSecret.grantRead(fn);
  props.backendChatLiveAuthSecret.grantRead(fn);
  fn.addToRolePolicy(new cdk.aws_iam.PolicyStatement({
    actions: ["cognito-idp:AdminDeleteUser"],
    resources: [props.userPoolArn],
  }));
  addLambdaSecretEnvironment(
    scope,
    fn,
    props.openAiApiKeySecretArn,
    `${props.constructId}OpenAiApiKeySecret`,
    "OPENAI_API_KEY",
  );
  addBackendSentryEnvironment(scope, fn, props.sentryConfig, props.constructId);
  addLambdaSecretEnvironment(
    scope,
    fn,
    props.resendApiKeySecretArn,
    `${props.constructId}ResendApiKeySecret`,
    "RESEND_API_KEY",
  );
  if (hasConfiguredValue(props.resendSenderEmail)) {
    fn.addEnvironment("RESEND_FROM_EMAIL", props.resendSenderEmail);
  }
  if (props.demoEmailDostip !== undefined && props.demoEmailDostip !== "") {
    fn.addEnvironment("DEMO_EMAIL_DOSTIP", props.demoEmailDostip);
  }

  if (props.globalMetricsConfig !== undefined) {
    addGlobalMetricsEnvironment(fn, props.globalMetricsConfig);
  }
  if (props.mediaAssetsBucket !== undefined) {
    addMediaAssetsEnvironment(fn, props.mediaAssetsBucket);
  }
  if (props.catalogDumpFunction !== undefined) {
    addCatalogDumpRefreshEnvironment(fn, props.catalogDumpFunction);
  }
  if (props.catalogDumpArtifactConfig !== undefined) {
    addCatalogDumpArtifactEnvironment(fn, props.catalogDumpArtifactConfig);
  }

  return fn;
}

function createDirectImageIngestionFunction(
  scope: Construct,
  props: DirectImageIngestionFunctionProps,
): lambdaNodejs.NodejsFunction {
  if (
    directImageIngestionMaximumOnDemandInitSeconds
      + directImageIngestionLambdaTimeoutSeconds
      >= publicRestApiDefaultIntegrationTimeoutSeconds
  ) {
    throw new Error("Direct image ingestion Lambda timing margins are invalid.");
  }

  const fn = createCachedNodejsFunction(scope, "DirectImageIngestionHandler", {
    entry: resolveFromRepoRoot(
      "apps",
      "backend",
      "src",
      "entrypoints",
      "directImageIngestion",
      "lambda.ts",
    ),
    handler: "handler",
    runtime: lambda.Runtime.NODEJS_24_X,
    architecture: lambda.Architecture.ARM_64,
    timeout: cdk.Duration.seconds(directImageIngestionLambdaTimeoutSeconds),
    memorySize: 1024,
    reservedConcurrentExecutions: directImageIngestionHandlerReservedConcurrency,
    ...backendStructuredLoggingProps,
    vpc: props.vpc,
    vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
    securityGroups: [props.lambdaSg],
    ...backendNodejsProjectPaths,
    copiedAssetPaths: [rdsCaBundlePath],
    bundling: createLambdaBundling({
      nodeModules: ["sharp"],
      forceDockerBundling: true,
    }),
    environment: {
      NODE_EXTRA_CA_CERTS: "/var/task/rds-global-bundle.pem",
      DB_SECRET_ARN: props.backendDbSecret.secretArn,
      DB_HOST: props.db.dbInstanceEndpointAddress,
      DB_NAME: "flashcards",
      [databasePoolMaxConnectionsEnvName]: databasePoolMaxConnectionsEnvValue,
      AUTH_MODE: "cognito",
      COGNITO_USER_POOL_ID: props.userPoolId,
      COGNITO_CLIENT_ID: props.userPoolClientId,
      COGNITO_REGION: cdk.Stack.of(scope).region,
      BACKEND_ALLOWED_ORIGINS: props.allowedOrigins.join(","),
      BACKEND_CSRF_SECRET_ARN: props.backendCsrfSecret.secretArn,
      PUBLIC_API_BASE_URL: `${props.publicApiOrigin}/v1`,
      PUBLIC_AUTH_BASE_URL: `https://auth.${props.baseDomain}`,
      PUBLIC_SITE_BASE_URL: props.publicSiteOrigin,
      MEDIA_ASSETS_S3_BUCKET_NAME: props.mediaAssetsBucket.bucketName,
      ...(props.demoEmailDostip === undefined || props.demoEmailDostip === ""
        ? {}
        : { DEMO_EMAIL_DOSTIP: props.demoEmailDostip }),
    },
  });

  props.backendDbSecret.grantRead(fn);
  props.backendCsrfSecret.grantRead(fn);
  fn.addToRolePolicy(
    createDirectImageIngestionObjectPolicyStatement(props.mediaAssetsBucket),
  );
  // This function, not the shared backend handler, serves
  // PUT /admin/catalog/collections/{collectionId}/cover, which changes the
  // published collection cover.
  addCatalogDumpRefreshEnvironment(fn, props.catalogDumpFunction);
  return fn;
}

/**
 * Builds the public REST API edge. The backend Hono app remains the route
 * source of truth behind a greedy proxy, with direct image ingestion mapped
 * explicitly to its bounded Lambda runtime.
 */
export function apiGateway(scope: Construct, props: ApiGatewayProps): ApiGatewayResult {
  const publicSiteOrigin = parsePublicOrigin(
    props.siteBaseUrl ?? `https://${props.baseDomain}`,
    "siteBaseUrl",
  );
  const primaryAppOrigin = parsePublicOrigin(
    `https://app.${props.baseDomain}`,
    "appBaseUrl",
  );
  // The one API origin every Lambda of this gateway advertises. It is only ever
  // put into a response body, a generated link or the catalog dump, never
  // compared against anything a shipped client stores, so it may name the second
  // API host while api.<baseDomain> keeps answering and keeps its CORS entries.
  const publicApiOrigin = parsePublicOrigin(
    props.apiBaseUrl ?? `https://api.${props.baseDomain}`,
    "apiBaseUrl",
  );
  // Appended, never substituted: the primary origins stay in the lists, so a
  // host keeps its API access for as long as it serves a browser client.
  const additionalWebOrigins = createConfiguredHostOrigins([props.webAdditionalHost]);
  // Handed to the Lambdas so the app layer's own allowlists agree with the
  // preflight this gateway answers. The app layer already reads one accepted app
  // origin from PUBLIC_APP_BASE_URL, which is props.publicAppOrigin and moves to
  // the additional host when app.<baseDomain> is retired (../web.ts); the host it
  // leaves stays accepted below. So the extra origin is whichever accepted app
  // origin that value is not, never simply the additional host.
  const otherAcceptedAppOrigins = [primaryAppOrigin, ...additionalWebOrigins]
    .filter((origin) => origin !== props.publicAppOrigin);
  if (otherAcceptedAppOrigins.length > 1) {
    throw new Error(
      `publicAppOrigin "${props.publicAppOrigin}" is neither the primary app origin "${primaryAppOrigin}" `
      + `nor the additional web origin (${additionalWebOrigins.join(", ") || "none configured"}), `
      + "so no browser origin would carry the links it names.",
    );
  }
  const [publicAppAdditionalOrigin] = otherAcceptedAppOrigins;
  const [publicAuthAlternateOrigin] = createConfiguredHostOrigins([props.authAlternateHost]);
  const publicCatalogAllowedOrigins = [
    publicSiteOrigin,
    primaryAppOrigin,
    "http://localhost:3000",
    ...additionalWebOrigins,
  ];
  const anonymousAnalyticsAllowedOrigins = [
    publicSiteOrigin,
    primaryAppOrigin,
    `https://auth.${props.baseDomain}`,
    "http://localhost:3000",
    "http://localhost:8081",
    "http://localhost:4321",
    ...createConfiguredHostOrigins([props.webAdditionalHost, props.authAlternateHost]),
  ];
  const allowedOrigins = [
    primaryAppOrigin,
    `https://admin.${props.baseDomain}`,
    "http://localhost:3000",
    "http://localhost:3001",
    ...createConfiguredHostOrigins([props.webAdditionalHost, props.adminAdditionalHost]),
  ];
  // One credentialed route the marketing site may reach, and the only one: the visitor cookie is
  // the site's sole identity source. The shared list above is left alone so no other browser route
  // starts accepting the site. The backend builds the same narrow list from PUBLIC_SITE_BASE_URL
  // for the route's own origin guard (apps/backend/src/server/app.ts), and this entry is what
  // answers the preflight, which never reaches the backend at all.
  const analyticsVisitorAllowedOrigins = [...allowedOrigins, publicSiteOrigin];
  const backendCsrfSecret = new cdk.aws_secretsmanager.Secret(scope, "BackendCsrfSecret", {
    secretName: "flashcards-open-source-app/backend-csrf-secret",
    generateSecretString: {
      passwordLength: 64,
      includeSpace: false,
      excludeUppercase: true,
      excludePunctuation: true,
      excludeCharacters: "ghijklmnopqrstuvwxyz",
      requireEachIncludedType: false,
    },
  });
  const backendChatLiveAuthSecret = new cdk.aws_secretsmanager.Secret(scope, "BackendChatLiveAuthSecret", {
    secretName: "flashcards-open-source-app/backend-chat-live-auth-secret",
    generateSecretString: {
      passwordLength: 64,
      includeSpace: false,
      excludeUppercase: true,
      excludePunctuation: true,
      excludeCharacters: "ghijklmnopqrstuvwxyz",
      requireEachIncludedType: false,
    },
  });

  const backendFn = createBackendFunction(scope, {
    constructId: "BackendHandler",
    entry: resolveFromRepoRoot("apps", "backend", "src", "entrypoints", "lambda.ts"),
    baseDomain: props.baseDomain,
    publicApiOrigin,
    publicAppOrigin: props.publicAppOrigin,
    publicSiteOrigin,
    publicAppAdditionalOrigin,
    publicAuthAlternateOrigin,
    vpc: props.vpc,
    lambdaSg: props.lambdaSg,
    db: props.db,
    backendDbSecret: props.backendDbSecret,
    reportingDbSecret: props.reportingDbSecret,
    backendCsrfSecret,
    backendChatLiveAuthSecret,
    allowedOrigins,
    userPoolId: props.userPoolId,
    userPoolArn: props.userPoolArn,
    userPoolClientId: props.userPoolClientId,
    openAiApiKeySecretArn: props.openAiApiKeySecretArn,
    sentryConfig: {
      dsnSecretArn: props.sentryDsnSecretArn,
      environment: props.sentryEnvironment,
      release: props.sentryRelease,
      tracesSampleRate: props.sentryTracesSampleRate,
    },
    resendApiKeySecretArn: props.resendApiKeySecretArn,
    resendSenderEmail: props.resendSenderEmail,
    demoEmailDostip: props.demoEmailDostip,
    globalMetricsConfig: {
      visible: props.globalMetricsVisible,
      snapshotBucket: props.globalMetricsSnapshotBucket,
      snapshotObjectKey: props.globalMetricsSnapshotObjectKey,
      levelOneDashboardObjectKey: props.levelOneDashboardObjectKey,
      adminFirstLaunchObjectKeys: props.adminFirstLaunchObjectKeys,
    },
    mediaAssetsBucket: props.mediaAssetsBucket,
    catalogDumpFunction: props.catalogDumpFunction,
    catalogDumpArtifactConfig: props.catalogDumpArtifact,
    memorySize: 2048,
    architecture: lambda.Architecture.ARM_64,
    timeout: cdk.Duration.minutes(15),
    reservedConcurrentExecutions: backendHandlerReservedConcurrency,
    bundling: createLambdaBundling({
      nodeModules: ["sharp"],
      forceDockerBundling: true,
    }),
  });
  if (backendFn.role === undefined) {
    throw new Error("BackendHandler must have an execution role for self-invocation");
  }
  // An inline policy would make the role depend on its own Lambda.
  new cdk.aws_iam.Policy(scope, "BackendHandlerSelfInvokePolicy", {
    roles: [backendFn.role],
    statements: [new cdk.aws_iam.PolicyStatement({
      actions: ["lambda:InvokeFunction"],
      resources: [backendFn.functionArn],
    })],
  });
  // The analytics visitor cookie is published on one domain, so the app origin, this API and
  // the auth origin all read one visitor (apps/backend/src/analyticsVisitor/cookie.ts). The value is
  // an unsigned random UUID, so no secret is involved and only the HTTP handler needs the domain;
  // the workers never see a browser request.
  backendFn.addEnvironment("COOKIE_DOMAIN", buildCookieDomains(props));
  new events.Rule(scope, "GoogleSubscriptionReconciliation", {
    schedule: events.Schedule.rate(cdk.Duration.minutes(15)),
    targets: [new targets.LambdaFunction(backendFn, {
      event: events.RuleTargetInput.fromObject({
        source: "nibomo.billing.google", task: "reconcile-subscriptions", version: 1,
      }),
      retryAttempts: 2,
      maxEventAge: cdk.Duration.minutes(15),
    })],
  });
  if (hasConfiguredValue(props.googlePlayBillingConfig)) {
    const googleBillingSecret = new cdk.aws_secretsmanager.Secret(scope, "GooglePlayBillingConfigSecret", {
      secretName: `${cdk.Stack.of(scope).stackName}/google-play-billing-config`,
      secretStringValue: cdk.SecretValue.unsafePlainText(props.googlePlayBillingConfig),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    googleBillingSecret.grantRead(backendFn);
    backendFn.addEnvironment("GOOGLE_PLAY_BILLING_SECRET_ARN", googleBillingSecret.secretArn);
    // Updating the JSON must also replace warm processes that cached the previous identity.
    backendFn.addEnvironment("GOOGLE_PLAY_BILLING_CONFIG_REVISION",
      createHash("sha256").update(props.googlePlayBillingConfig).digest("hex").slice(0, 16));
  }
  if (hasConfiguredValue(props.appleIapSecretArn)) {
    const appleIapSecret = cdk.aws_secretsmanager.Secret.fromSecretCompleteArn(
      scope, "AppleIapSecret", props.appleIapSecretArn,
    );
    appleIapSecret.grantRead(backendFn);
    backendFn.addEnvironment("APPLE_IAP_SECRET_ARN", appleIapSecret.secretArn);
  }
  backendFn.addEnvironment("STRIPE_CHECKOUT_LIVE_ENABLED", String(props.stripeCheckoutLiveEnabled));
  if (hasConfiguredValue(props.stripeBillingSecretArn)) {
    const stripeBillingSecret = cdk.aws_secretsmanager.Secret.fromSecretCompleteArn(
      scope, "StripeBillingSecret", props.stripeBillingSecretArn,
    );
    stripeBillingSecret.grantRead(backendFn);
    backendFn.addEnvironment("STRIPE_BILLING_SECRET_ARN", stripeBillingSecret.secretArn);
  }
  if (hasConfiguredValue(props.guestChallengeSecretName)) {
    cdk.aws_secretsmanager.Secret.fromSecretNameV2(
      scope, "GuestChallengeSecret", props.guestChallengeSecretName,
    ).grantRead(backendFn);
    // The Lambda environment is capped at 4 KB and this function measured ~3.9 KB without this
    // value: put new configuration into a secret, not another env var.
    backendFn.addEnvironment("GUEST_CHALLENGE_SECRET", props.guestChallengeSecretName);
  }
  const directImageIngestionFn = createDirectImageIngestionFunction(scope, {
    baseDomain: props.baseDomain,
    publicApiOrigin,
    publicSiteOrigin,
    vpc: props.vpc,
    lambdaSg: props.lambdaSg,
    db: props.db,
    backendDbSecret: props.backendDbSecret,
    backendCsrfSecret,
    allowedOrigins,
    userPoolId: props.userPoolId,
    userPoolClientId: props.userPoolClientId,
    demoEmailDostip: props.demoEmailDostip,
    mediaAssetsBucket: props.mediaAssetsBucket,
    catalogDumpFunction: props.catalogDumpFunction,
  });
  // No dead-letter queue or onFailure destination may be added while the person's own OpenAI key travels in
  // this function's async invoke payload (apps/backend/src/chat/worker/invoke.ts): either would store it.
  const chatWorkerFn = createBackendFunction(scope, {
    constructId: "ChatRunWorkerHandler",
    entry: resolveFromRepoRoot("apps", "backend", "src", "entrypoints", "lambda-chat-worker.ts"),
    baseDomain: props.baseDomain,
    publicApiOrigin,
    publicAppOrigin: props.publicAppOrigin,
    publicSiteOrigin,
    publicAppAdditionalOrigin,
    publicAuthAlternateOrigin,
    vpc: props.vpc,
    lambdaSg: props.lambdaSg,
    db: props.db,
    backendDbSecret: props.backendDbSecret,
    reportingDbSecret: props.reportingDbSecret,
    backendCsrfSecret,
    backendChatLiveAuthSecret,
    allowedOrigins,
    userPoolId: props.userPoolId,
    userPoolArn: props.userPoolArn,
    userPoolClientId: props.userPoolClientId,
    openAiApiKeySecretArn: props.openAiApiKeySecretArn,
    sentryConfig: {
      dsnSecretArn: props.sentryDsnSecretArn,
      environment: props.sentryEnvironment,
      release: props.sentryRelease,
      tracesSampleRate: props.sentryTracesSampleRate,
    },
    resendApiKeySecretArn: undefined,
    resendSenderEmail: undefined,
    demoEmailDostip: props.demoEmailDostip,
    globalMetricsConfig: undefined,
    mediaAssetsBucket: props.mediaAssetsBucket,
    catalogDumpFunction: undefined,
    catalogDumpArtifactConfig: undefined,
    memorySize: 1024,
    architecture: lambda.Architecture.ARM_64,
    timeout: cdk.Duration.minutes(30),
    reservedConcurrentExecutions: chatRunWorkerHandlerReservedConcurrency,
    bundling: createLambdaBundling({
      nodeModules: ["sharp"],
      forceDockerBundling: true,
    }),
  });
  const chatLiveFn = createBackendFunction(scope, {
    constructId: "ChatLiveHandler",
    entry: resolveFromRepoRoot("apps", "backend", "src", "entrypoints", "lambda-chat-live.ts"),
    baseDomain: props.baseDomain,
    publicApiOrigin,
    publicAppOrigin: props.publicAppOrigin,
    publicSiteOrigin,
    publicAppAdditionalOrigin,
    publicAuthAlternateOrigin,
    vpc: props.vpc,
    lambdaSg: props.lambdaSg,
    db: props.db,
    backendDbSecret: props.backendDbSecret,
    reportingDbSecret: props.reportingDbSecret,
    backendCsrfSecret,
    backendChatLiveAuthSecret,
    allowedOrigins,
    userPoolId: props.userPoolId,
    userPoolArn: props.userPoolArn,
    userPoolClientId: props.userPoolClientId,
    openAiApiKeySecretArn: props.openAiApiKeySecretArn,
    sentryConfig: {
      dsnSecretArn: props.sentryDsnSecretArn,
      environment: props.sentryEnvironment,
      release: props.sentryRelease,
      tracesSampleRate: props.sentryTracesSampleRate,
    },
    resendApiKeySecretArn: undefined,
    resendSenderEmail: undefined,
    demoEmailDostip: props.demoEmailDostip,
    globalMetricsConfig: undefined,
    mediaAssetsBucket: undefined,
    catalogDumpFunction: undefined,
    catalogDumpArtifactConfig: undefined,
    memorySize: 256,
    architecture: lambda.Architecture.X86_64,
    timeout: cdk.Duration.minutes(15),
    reservedConcurrentExecutions: chatLiveHandlerReservedConcurrency,
    bundling: createLambdaBundling({
      nodeModules: [],
      forceDockerBundling: false,
    }),
  });
  const chatLiveFunctionUrl = chatLiveFn.addFunctionUrl({
    authType: lambda.FunctionUrlAuthType.NONE,
    invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
    cors: createChatLiveFunctionUrlCorsOptions(allowedOrigins),
  });

  // Update the worker before the API can persist runs with a new model
  // configuration. The worker resolves execution settings from the stable
  // ai_cost_mode role, so it can claim runs prepared by the previous API build.
  backendFn.addToRolePolicy(createChatFilesObjectPolicyStatement(props.mediaAssetsBucket));
  backendFn.addToRolePolicy(new cdk.aws_iam.PolicyStatement({
    actions: ["s3:GetObject", "s3:PutObject"],
    resources: [props.mediaAssetsBucket.arnForObjects(workspaceExportsPrefix + "*")],
  }));
  chatWorkerFn.addToRolePolicy(createChatFilesObjectPolicyStatement(props.mediaAssetsBucket));
  backendFn.node.addDependency(chatWorkerFn);
  backendFn.addEnvironment("CHAT_WORKER_FUNCTION_NAME", chatWorkerFn.functionName);
  backendFn.addEnvironment("CHAT_LIVE_URL", chatLiveFunctionUrl.url);
  chatWorkerFn.grantInvoke(backendFn);
  // The worker pre-signs every object URL the sandbox uses, under its chat-files grant above.
  const chatSandboxFn = createChatSandboxFunction(scope);
  chatSandboxFn.grantInvoke(chatWorkerFn);
  chatWorkerFn.addEnvironment("CHAT_SANDBOX_FUNCTION_NAME", chatSandboxFn.functionName);
  const accessLogGroup = new logs.LogGroup(scope, "ApiAccessLogGroup", {
    retention: logs.RetentionDays.ONE_WEEK,
  });

  const restApi = new apigw.RestApi(scope, "Api", {
    restApiName: "flashcards-open-source-app-api",
    description: "Public API for flashcards mobile clients",
    binaryMediaTypes: ["*/*"],
    deployOptions: {
      stageName: "v1",
      throttlingRateLimit: 50,
      throttlingBurstLimit: 100,
      methodOptions: {
        [browserGuestCreationMethodPath]: {
          metricsEnabled: true,
          throttlingRateLimit: 1,
          throttlingBurstLimit: 5,
        },
        // A per-method entry overrides the stage-wide `*/*` settings for this method instead of
        // merging with them, so metrics are restated here. Without it the method falls back to the
        // service default of no detailed metrics, and the analytics alarms in
        // infra/aws/lib/product-analytics-monitoring.ts read exactly the per-method dimensions this
        // enables.
        [productAnalyticsIngestMethodPath]: {
          metricsEnabled: true,
          throttlingRateLimit: productAnalyticsIngestThrottlingRateLimit,
          throttlingBurstLimit: productAnalyticsIngestThrottlingBurstLimit,
        },
        [anonymousAnalyticsMethodPath]: {
          metricsEnabled: true,
          throttlingRateLimit: productAnalyticsIngestThrottlingRateLimit,
          throttlingBurstLimit: productAnalyticsIngestThrottlingBurstLimit,
        },
        [legacyCatalogInstallAnalyticsMethodPath]: {
          metricsEnabled: true,
          throttlingRateLimit: productAnalyticsIngestThrottlingRateLimit,
          throttlingBurstLimit: productAnalyticsIngestThrottlingBurstLimit,
        },
      },
      metricsEnabled: true,
      dataTraceEnabled: false,
      tracingEnabled: false,
      accessLogDestination: new apigw.LogGroupLogDestination(accessLogGroup),
      accessLogFormat: createSafeApiGatewayAccessLogFormat(),
    },
    defaultCorsPreflightOptions: createBrowserCorsPreflightOptions(allowedOrigins),
  });
  const gatewayErrorResponseHeaders = createGatewayErrorResponseHeaders();

  new apigw.GatewayResponse(scope, "ApiDefault4xxGatewayResponse", {
    restApi,
    type: apigw.ResponseType.DEFAULT_4XX,
    responseHeaders: gatewayErrorResponseHeaders,
  });

  new apigw.GatewayResponse(scope, "ApiDefault5xxGatewayResponse", {
    restApi,
    type: apigw.ResponseType.DEFAULT_5XX,
    responseHeaders: gatewayErrorResponseHeaders,
  });

  /**
   * Keeps the existing buffered Lambda proxy behavior for JSON-style endpoints.
   * Those routes only return complete payloads, so streaming would add no value
   * and would widen the blast radius of the chat-specific transport change.
   *
   * Permission scoping is intentionally API-wide instead of method-wide, here and
   * on the direct image integration below. Per-method Lambda permissions exceed
   * the backend's Lambda resource-policy size limit during deployment, and each
   * method would add two permission resources toward the stack's 500-resource
   * CloudFormation limit.
   */
  const integration = new apigw.LambdaIntegration(backendFn, {
    scopePermissionToMethod: false,
  });
  const directImageIngestionIntegration = new apigw.LambdaIntegration(
    directImageIngestionFn,
    {
      scopePermissionToMethod: false,
      timeout: cdk.Duration.seconds(
        publicRestApiDefaultIntegrationTimeoutSeconds,
      ),
    },
  );

  const notFoundIntegration = createLegacyAuthNotFoundIntegration();
  const notFoundMethodOptions: apigw.MethodOptions = {
    methodResponses: [
      {
        statusCode: "404",
      },
    ],
  };

  const global = restApi.root.addResource("global");
  const globalSnapshot = global.addResource("snapshot", {
    defaultCorsPreflightOptions: globalMetricsCorsPreflightOptions,
  });
  globalSnapshot.addMethod("GET", integration);

  const catalog = restApi.root.addResource("catalog", {
    defaultCorsPreflightOptions: createPublicCatalogCorsPreflightOptions(publicCatalogAllowedOrigins),
  });
  catalog.addMethod("GET", integration);
  catalog
    .addResource("{proxy+}", {
      defaultCorsPreflightOptions: createPublicCatalogCorsPreflightOptions(publicCatalogAllowedOrigins),
    })
    .addMethod("GET", integration);
  // The one /catalog route that reads the caller's session, so its preflight must allow credentials.
  // The public GET /catalog/package-versions/{packageVersionId} matches the concrete resource below,
  // not catalog/{proxy+}, so it needs its own method there; deeper public paths such as /cards fall
  // back to catalog/{proxy+}.
  const catalogPackageVersion = catalog
    .addResource("package-versions")
    .addResource("{packageVersionId}");
  catalogPackageVersion.addMethod("GET", integration);
  const catalogPackageInstallContext = catalogPackageVersion.addResource("install-context", {
    defaultCorsPreflightOptions: createBrowserCorsPreflightOptions(allowedOrigins),
  });
  catalogPackageInstallContext.addMethod("GET", integration);

  const legacyAuth = restApi.root.addResource("auth");
  legacyAuth.addMethod("ANY", notFoundIntegration, notFoundMethodOptions);
  legacyAuth.addResource("{proxy+}").addMethod("ANY", notFoundIntegration, notFoundMethodOptions);

  // The root {proxy+} below already forwards this path, so this resource exists to name the method
  // the stage throttles by path. The greedy
  // ancestor still wins for everything these entries do not name: a deeper unmatched segment under
  // a concrete leaf resource reaches the backend's own 404 rather than a gateway 403, which the
  // deployed /workspaces/{workspaceId}/media-assets/images subtree, shaped exactly like this one,
  // answers today. The subtree fallbacks below are restated the way the workspace and admin subtrees
  // restate theirs, so this subtree keeps forwarding on its own if the root proxy ever narrows.
  //
  // POST /analytics/events/ is one such deeper path: the trailing slash misses the concrete resource
  // and reaches the backend through {proxy+}, outside this method's throttle and outside the
  // ProductAnalyticsIngest* alarm dimensions. The route refuses that form with a 404 in
  // apps/backend/src/routes/productAnalytics.ts, which is the only layer that sees the raw path.
  const analytics = restApi.root.addResource("analytics");
  analytics.addMethod("ANY", integration);
  analytics.addResource("{proxy+}").addMethod("ANY", integration);
  const analyticsEvents = analytics.addResource("events");
  analyticsEvents.addMethod("ANY", integration);
  analyticsEvents.addMethod("POST", integration);
  // GET and POST /analytics/visitor, the browser's analytics visitor cookie and the consent answer
  // its jurisdiction needs (apps/backend/src/routes/analyticsVisitor.ts).
  const analyticsVisitor = analytics.addResource("visitor", {
    defaultCorsPreflightOptions: createBrowserCorsPreflightOptions(
      analyticsVisitorAllowedOrigins,
    ),
  });
  analyticsVisitor.addMethod("ANY", integration);
  analyticsVisitor.addMethod("GET", integration);
  analyticsVisitor.addMethod("POST", integration);
  // POST /analytics/anonymous-events, the credential-free client event collector
  // (apps/backend/src/routes/anonymousAnalytics.ts), and the catalog-install-events path the same
  // collector still answers for released clients.
  const anonymousAnalyticsEvents = analytics.addResource("anonymous-events", {
    defaultCorsPreflightOptions: createAnonymousAnalyticsCorsPreflightOptions(
      anonymousAnalyticsAllowedOrigins,
    ),
  });
  anonymousAnalyticsEvents.addMethod("ANY", integration);
  anonymousAnalyticsEvents.addMethod("POST", integration);
  const catalogInstallAnalyticsEvents = analytics.addResource("catalog-install-events", {
    defaultCorsPreflightOptions: createAnonymousAnalyticsCorsPreflightOptions(
      anonymousAnalyticsAllowedOrigins,
    ),
  });
  catalogInstallAnalyticsEvents.addMethod("ANY", integration);
  catalogInstallAnalyticsEvents.addMethod("POST", integration);

  // POST /guest-auth/identity/link, which lets a freshly signed-in browser or install claim the
  // analytics history of the guest identity it held. The root {proxy+} already forwards it. The
  // subtree fallbacks are restated the way the analytics, workspace and admin subtrees restate
  // theirs, so /guest-auth/session, /guest-auth/session/delete and the upgrade routes keep being
  // forwarded here if the root proxy ever narrows.
  const guestAuth = restApi.root.addResource("guest-auth");
  guestAuth.addMethod("ANY", integration);
  guestAuth.addResource("{proxy+}").addMethod("ANY", integration);
  // Aggregate method throttle, independent of client-supplied network headers.
  const guestAuthBrowser = guestAuth.addResource("browser");
  const guestAuthBrowserSession = guestAuthBrowser.addResource("session");
  guestAuthBrowserSession.addMethod("ANY", integration);
  guestAuthBrowserSession.addMethod("POST", integration);

  const guestAuthIdentity = guestAuth.addResource("identity");
  guestAuthIdentity.addMethod("ANY", integration);
  const guestAuthIdentityLink = guestAuthIdentity.addResource("link");
  guestAuthIdentityLink.addMethod("ANY", integration);
  guestAuthIdentityLink.addMethod("POST", integration);

  addDirectImageIngestionApiRoutes(
    restApi,
    integration,
    directImageIngestionIntegration,
  );

  restApi.root.addMethod("GET", integration);
  // Forwards every backend path, so add a resource only for distinct gateway behavior (throttle,
  // CORS origins, integration, auth): each resource, method and Lambda permission counts toward the
  // stack's 500-resource CloudFormation limit.
  // Includes the authenticated POST /agent/reviews/{next,reveal,submit} routes.
  // Keep these on the existing greedy integration, like the agent SQL routes.
  restApi.root.addResource("{proxy+}").addMethod("ANY", integration);
  const rootProxy = restApi.root.getResource("{proxy+}")!;
  const rootProxyAny = rootProxy.node.findChild("ANY").node.defaultChild;
  const rootProxyOptions = rootProxy.node.findChild("OPTIONS").node.defaultChild;
  if (!apigw.CfnMethod.isCfnMethod(rootProxyAny)
    || !apigw.CfnMethod.isCfnMethod(rootProxyOptions)) {
    throw new Error("Root proxy ANY and OPTIONS must be API Gateway methods.");
  }
  // Lambda selects the exact public-route CORS policy without another gateway resource hierarchy.
  rootProxyOptions.integration = rootProxyAny.integration;
  rootProxyOptions.methodResponses = undefined;
  restApi.latestDeployment!.addToLogicalId({
    rootProxyOptionsIntegration: rootProxyOptions.integration,
  });
  addTextContentHandlingToMockOptionsMethods(restApi);

  // Every API custom domain maps the same robots.txt API, so it is created once
  // by whichever domain comes first.
  let primaryRobotsApi: apigw.RestApi | undefined;

  if (props.apiCertificateArn) {
    const apiDomainName = `api.${props.baseDomain}`;
    const certificate = cdk.aws_certificatemanager.Certificate.fromCertificateArn(
      scope,
      "ApiCertificate",
      props.apiCertificateArn,
    );

    const domain = restApi.addDomainName("ApiCustomDomain", {
      domainName: apiDomainName,
      certificate,
      endpointType: apigw.EndpointType.REGIONAL,
      basePath: "v1",
    });

    primaryRobotsApi = createApiRobotsApi(scope);
    domain.addBasePathMapping(primaryRobotsApi, {
      basePath: "robots.txt",
    });

    new cdk.CfnOutput(scope, "ApiCustomDomainTarget", {
      value: domain.domainNameAliasDomainName,
      description: "Create a Cloudflare CNAME for api.<domain> to this target",
    });
  }

  // Additive second host for the same API: the primary domain above is created
  // and mapped regardless of this block.
  if (props.apiAlternateHost !== undefined && hasConfiguredValue(props.apiAlternateCertificateArn)) {
    const alternateCertificate = cdk.aws_certificatemanager.Certificate.fromCertificateArn(
      scope,
      "ApiAlternateCertificate",
      props.apiAlternateCertificateArn,
    );

    const alternateDomain = restApi.addDomainName("ApiAlternateCustomDomain", {
      domainName: props.apiAlternateHost,
      certificate: alternateCertificate,
      endpointType: apigw.EndpointType.REGIONAL,
      basePath: "v1",
    });

    const robotsApi = primaryRobotsApi ?? createApiRobotsApi(scope);
    alternateDomain.addBasePathMapping(robotsApi, {
      basePath: "robots.txt",
    });

    new cdk.CfnOutput(scope, "ApiAlternateCustomDomainTarget", {
      value: alternateDomain.domainNameAliasDomainName,
      description: "Create a CNAME for the alternate API host to this target",
    });
  }

  new cdk.CfnOutput(scope, "ChatLiveFunctionUrl", {
    value: chatLiveFunctionUrl.url,
    description: "Lambda Function URL for the SSE live chat stream",
  });

  return {
    restApi,
    accessLogGroup,
    backendFn,
    directImageIngestionFn,
    chatWorkerFn,
    chatLiveFn,
    chatLiveFunctionUrl,
  };
}
