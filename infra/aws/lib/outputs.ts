import * as cdk from "aws-cdk-lib";
import * as rds from "aws-cdk-lib/aws-rds";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as apigw from "aws-cdk-lib/aws-apigateway";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import * as sns from "aws-cdk-lib/aws-sns";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as s3 from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";

export interface OutputsProps {
  baseDomain: string;
  publishedApiOrigin: string;
  db: rds.DatabaseInstance;
  dbOwnerSecret: cdk.aws_secretsmanager.ISecret;
  backendDbSecret: cdk.aws_secretsmanager.Secret;
  authDbSecret: cdk.aws_secretsmanager.Secret;
  reportingDbSecret: cdk.aws_secretsmanager.ISecret;
  alertTopic: sns.Topic;
  restApi: apigw.RestApi;
  authRestApi: apigw.RestApi;
  mcpHttpApi: apigwv2.HttpApi;
  mcpHttpStage: apigwv2.HttpStage;
  backendFn: lambda.IFunction;
  chatWorkerFn: lambda.IFunction;
  chatLiveFn: lambda.IFunction;
  authFn: lambda.IFunction;
  mcpFn: lambda.IFunction;
  migrationFn: lambda.IFunction;
  globalMetricsSnapshotFunction: lambda.IFunction;
  globalMetricsSnapshotFreshnessCheckerFunction: lambda.IFunction;
  communityLeaderboardSnapshotFunction: lambda.IFunction;
  streakLeaderboardSnapshotFunction: lambda.IFunction;
  progressActiveDaysBackfillFunction: lambda.IFunction;
  cardAdditionReconciliationFunction: lambda.IFunction;
  cardAdditionReconciliationLogGroupName: string;
  cardAdditionReconciliationScheduleName: string;
  cardAdditionReconciliationScheduleArn: string;
  webGuestReaperFunction: lambda.IFunction;
  catalogDumpBucket: s3.IBucket;
  catalogDumpDistribution: cloudfront.Distribution;
  catalogDumpFunction: lambda.IFunction;
  globalMetricsVisible: boolean;
  userPoolId: string;
  userPoolClientId: string;
  webBucket: s3.IBucket;
  webDistribution: cloudfront.Distribution;
  webCustomDomain: string | undefined;
  webPrimaryHostRedirectTarget: string | undefined;
  adminBucket: s3.IBucket;
  adminDistribution: cloudfront.Distribution;
  adminCustomDomain: string | undefined;
  apexRedirectDistribution: cloudfront.Distribution | undefined;
  apexRedirectCustomDomain: string | undefined;
  mediaAssetsBucket: s3.IBucket;
  generatedMediaPromotionScheduleName: string;
  multipartCompletionReconciliationScheduleName: string;
  analyticsSsmInstanceId?: string;
}

export function outputs(scope: Construct, props: OutputsProps): void {
  new cdk.CfnOutput(scope, "ApiGatewayUrl", {
    value: props.restApi.url,
    description: "API Gateway invoke URL",
  });

  new cdk.CfnOutput(scope, "ApiPublicBase", {
    value: `https://api.${props.baseDomain}/v1`,
    description: "Expected public API base URL when custom domain is configured",
  });

  new cdk.CfnOutput(scope, "PublishedApiBase", {
    value: `${props.publishedApiOrigin}/v1`,
    description: "API base URL advertised to public consumers",
  });

  new cdk.CfnOutput(scope, "ApiGatewayId", {
    value: props.restApi.restApiId,
    description: "REST API ID",
  });

  new cdk.CfnOutput(scope, "AuthGatewayUrl", {
    value: props.authRestApi.url,
    description: "Auth API Gateway invoke URL",
  });

  new cdk.CfnOutput(scope, "AuthPublicBase", {
    value: `https://auth.${props.baseDomain}`,
    description: "Expected public auth base URL when custom domain is configured",
  });

  new cdk.CfnOutput(scope, "AuthGatewayId", {
    value: props.authRestApi.restApiId,
    description: "Auth REST API ID",
  });

  new cdk.CfnOutput(scope, "McpGatewayUrl", {
    value: props.mcpHttpStage.url,
    description: "MCP API Gateway invoke URL",
  });

  new cdk.CfnOutput(scope, "McpPublicBase", {
    value: `https://mcp.${props.baseDomain}`,
    description: "Expected public MCP base URL when custom domain is configured",
  });

  new cdk.CfnOutput(scope, "McpGatewayId", {
    value: props.mcpHttpApi.httpApiId,
    description: "MCP HTTP API ID",
  });

  new cdk.CfnOutput(scope, "McpFunctionName", {
    value: props.mcpFn.functionName,
    description: "Lambda function name for MCP backend",
  });

  new cdk.CfnOutput(scope, "DbEndpoint", {
    value: props.db.dbInstanceEndpointAddress,
    description: "RDS endpoint (private)",
  });

  new cdk.CfnOutput(scope, "DbOwnerSecretArn", {
    value: props.dbOwnerSecret.secretArn,
    description: "Secrets Manager ARN for DB owner credentials",
  });

  new cdk.CfnOutput(scope, "BackendDbSecretArn", {
    value: props.backendDbSecret.secretArn,
    description: "Secrets Manager ARN for backend database role credentials",
  });

  new cdk.CfnOutput(scope, "AuthDbSecretArn", {
    value: props.authDbSecret.secretArn,
    description: "Secrets Manager ARN for auth database role credentials",
  });

  new cdk.CfnOutput(scope, "BackendFunctionName", {
    value: props.backendFn.functionName,
    description: "Lambda function name for API backend",
  });

  new cdk.CfnOutput(scope, "ChatWorkerFunctionName", {
    value: props.chatWorkerFn.functionName,
    description: "Lambda function name for detached chat worker",
  });

  new cdk.CfnOutput(scope, "ChatLiveFunctionName", {
    value: props.chatLiveFn.functionName,
    description: "Lambda function name for SSE live chat stream",
  });

  new cdk.CfnOutput(scope, "AuthFunctionName", {
    value: props.authFn.functionName,
    description: "Lambda function name for auth backend",
  });

  new cdk.CfnOutput(scope, "DbMigrationFunctionName", {
    value: props.migrationFn.functionName,
    description: "Lambda function name for database migrations",
  });

  new cdk.CfnOutput(
    scope,
    "GeneratedMediaPromotionScheduleName",
    {
      value: props.generatedMediaPromotionScheduleName,
      description:
        "EventBridge Scheduler name for generated-media promotion and blob cleanup",
    },
  );

  new cdk.CfnOutput(
    scope,
    "MultipartCompletionReconciliationScheduleName",
    {
      value: props.multipartCompletionReconciliationScheduleName,
      description:
        "EventBridge Scheduler name for multipart completion reconciliation",
    },
  );

  new cdk.CfnOutput(scope, "GlobalMetricsSnapshotFunctionName", {
    value: props.globalMetricsSnapshotFunction.functionName,
    description: "Lambda function name for global metrics snapshot generation",
  });

  new cdk.CfnOutput(scope, "GlobalMetricsSnapshotFreshnessCheckerFunctionName", {
    value: props.globalMetricsSnapshotFreshnessCheckerFunction.functionName,
    description: "Lambda function name for global metrics snapshot freshness checks",
  });

  new cdk.CfnOutput(scope, "CommunityLeaderboardSnapshotFunctionName", {
    value: props.communityLeaderboardSnapshotFunction.functionName,
    description: "Lambda function name for community leaderboard snapshot generation",
  });

  new cdk.CfnOutput(scope, "StreakLeaderboardSnapshotFunctionName", {
    value: props.streakLeaderboardSnapshotFunction.functionName,
    description: "Lambda function name for streak leaderboard snapshot generation",
  });

  new cdk.CfnOutput(scope, "ProgressActiveDaysBackfillFunctionName", {
    value: props.progressActiveDaysBackfillFunction.functionName,
    description: "Lambda function name for Progress active review days backfill",
  });

  new cdk.CfnOutput(scope, "CardAdditionReconciliationFunctionName", {
    value: props.cardAdditionReconciliationFunction.functionName,
    description: "Lambda function name for legacy card-addition reconciliation",
  });

  new cdk.CfnOutput(scope, "CardAdditionReconciliationLogGroupName", {
    value: props.cardAdditionReconciliationLogGroupName,
    description: "Structured completion, retry, and error logs for legacy card-addition reconciliation",
  });

  new cdk.CfnOutput(scope, "CardAdditionReconciliationScheduleName", {
    value: props.cardAdditionReconciliationScheduleName,
    description: "EventBridge Scheduler name for daily legacy card-addition reconciliation",
  });

  new cdk.CfnOutput(scope, "CardAdditionReconciliationScheduleArn", {
    value: props.cardAdditionReconciliationScheduleArn,
    description: "EventBridge Scheduler ARN for daily legacy card-addition reconciliation",
  });

  new cdk.CfnOutput(scope, "WebGuestReaperFunctionName", {
    value: props.webGuestReaperFunction.functionName,
    description: "Lambda function name for the never-converted web guest reaper",
  });

  new cdk.CfnOutput(scope, "CatalogDumpBucketName", {
    value: props.catalogDumpBucket.bucketName,
    description: "Private S3 bucket for public catalog dump artifacts",
  });

  new cdk.CfnOutput(scope, "CatalogDumpDistributionId", {
    value: props.catalogDumpDistribution.distributionId,
    description: "CloudFront distribution ID for the public catalog dump",
  });

  new cdk.CfnOutput(scope, "CatalogDumpDistributionDomainName", {
    value: props.catalogDumpDistribution.domainName,
    description: "CloudFront distribution domain name for the public catalog dump",
  });

  new cdk.CfnOutput(scope, "CatalogDumpFunctionName", {
    value: props.catalogDumpFunction.functionName,
    description: "Lambda function name for public catalog dump generation",
  });

  new cdk.CfnOutput(scope, "GlobalMetricsVisible", {
    value: props.globalMetricsVisible ? "true" : "false",
    description: "Whether clients can access global metrics through the /v1/global/snapshot endpoint",
  });

  if (props.analyticsSsmInstanceId !== undefined) {
    new cdk.CfnOutput(scope, "AnalyticsSsmInstanceId", {
      value: props.analyticsSsmInstanceId,
      description: "EC2 instance id of the analytical bastion host for SSM Session Manager port forwarding",
    });
  }

  new cdk.CfnOutput(scope, "ReportingDbSecretArn", {
    value: props.reportingDbSecret.secretArn,
    description: "Secrets Manager ARN for reporting_readonly credentials",
  });

  new cdk.CfnOutput(scope, "AlertTopicArn", {
    value: props.alertTopic.topicArn,
    description: "SNS topic for alarms",
  });

  new cdk.CfnOutput(scope, "CognitoUserPoolId", {
    value: props.userPoolId,
    description: "Cognito User Pool ID",
  });

  new cdk.CfnOutput(scope, "CognitoClientId", {
    value: props.userPoolClientId,
    description: "Cognito App Client ID",
  });

  new cdk.CfnOutput(scope, "WebBucketName", {
    value: props.webBucket.bucketName,
    description: "S3 bucket for deployed web assets",
  });

  new cdk.CfnOutput(scope, "WebDistributionId", {
    value: props.webDistribution.distributionId,
    description: "CloudFront distribution ID for the web app",
  });

  new cdk.CfnOutput(scope, "WebDistributionDomainName", {
    value: props.webDistribution.domainName,
    description: "CloudFront distribution domain name for the web app",
  });

  new cdk.CfnOutput(scope, "WebPublicBase", {
    value: props.webCustomDomain === undefined
      ? `https://${props.webDistribution.domainName}`
      : `https://${props.webCustomDomain}`,
    description: "Public base URL for the web app",
  });

  if (props.webCustomDomain !== undefined) {
    new cdk.CfnOutput(scope, "WebCustomDomainTarget", {
      value: props.webDistribution.domainName,
      description: "Create a Cloudflare CNAME for app.<domain> to this target",
    });
  }

  // Present only while app.<domain> is retired, so a post-deploy check can tell
  // the two switch states apart from the stack itself rather than from a
  // hostname pinned in the check.
  if (props.webPrimaryHostRedirectTarget !== undefined) {
    new cdk.CfnOutput(scope, "WebPrimaryHostRedirectTarget", {
      value: props.webPrimaryHostRedirectTarget,
      description: "Host that app.<domain> redirects to while it is retired",
    });
  }

  new cdk.CfnOutput(scope, "AdminBucketName", {
    value: props.adminBucket.bucketName,
    description: "S3 bucket for deployed admin assets",
  });

  new cdk.CfnOutput(scope, "MediaAssetsBucketName", {
    value: props.mediaAssetsBucket.bucketName,
    description: "Private S3 bucket for media asset object bytes",
  });

  new cdk.CfnOutput(scope, "AdminDistributionId", {
    value: props.adminDistribution.distributionId,
    description: "CloudFront distribution ID for the admin app",
  });

  new cdk.CfnOutput(scope, "AdminDistributionDomainName", {
    value: props.adminDistribution.domainName,
    description: "CloudFront distribution domain name for the admin app",
  });

  if (props.adminCustomDomain !== undefined) {
    new cdk.CfnOutput(scope, "AdminPublicBase", {
      value: `https://${props.adminCustomDomain}`,
      description: "Supported public admin URL for the admin app",
    });

    new cdk.CfnOutput(scope, "AdminCustomDomainTarget", {
      value: props.adminDistribution.domainName,
      description: "Create a Cloudflare CNAME for admin.<domain> to this target",
    });
  }

  if (
    props.apexRedirectDistribution !== undefined &&
    props.apexRedirectCustomDomain !== undefined
  ) {
    new cdk.CfnOutput(scope, "ApexRedirectCustomDomainTarget", {
      value: props.apexRedirectDistribution.domainName,
      description: "Create a Cloudflare CNAME for the apex domain to this redirect target",
    });
  }
}
