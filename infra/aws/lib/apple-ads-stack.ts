import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import { Construct } from "constructs";
import { activatePatchedNodeRuntime } from "./patched-node-runtime";
import { appleAdsImport, type StoreImportInputs } from "./scheduled-jobs/store-analytics-import";

interface AppleAdsStackProps extends cdk.StackProps {
  readonly inputs: StoreImportInputs;
  readonly deployRole: iam.Role;
}

export class AppleAdsStack extends cdk.Stack {
  readonly logGroup: logs.ILogGroup;

  constructor(scope: Construct, id: string, props: AppleAdsStackProps) {
    super(scope, id, props);

    const importer = appleAdsImport(this, props.inputs);
    this.logGroup = importer.logGroup;
    const layers = activatePatchedNodeRuntime(this, ["x86_64"]);

    // Keep the rotating layer ARN local to this stack, including its release verification grant.
    new iam.ManagedPolicy(this, "AppleAdsRuntimeVerification", {
      roles: [props.deployRole],
      statements: [
        new iam.PolicyStatement({ actions: ["cloudformation:ListStackResources"], resources: [this.stackId] }),
        new iam.PolicyStatement({ actions: ["lambda:GetFunctionConfiguration"], resources: [importer.functionArn] }),
        new iam.PolicyStatement({ actions: ["lambda:GetLayerVersion"], resources: layers }),
        new iam.PolicyStatement({ actions: ["logs:FilterLogEvents"], resources: [this.logGroup.logGroupArn] }),
      ],
    });
  }
}
