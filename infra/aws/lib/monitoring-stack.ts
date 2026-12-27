import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import { monitoring, type MonitoringProps } from "./monitoring";

interface MonitoringStackProps extends cdk.StackProps {
  monitoringInputs: MonitoringProps;
}

// Monitoring reads log groups from application stacks. Keep dependencies one-way.
// For resource moves follow docs/aws-infrastructure-changes.md.
export class FlashcardsOpenSourceAppMonitoringStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: MonitoringStackProps) {
    super(scope, id, props);
    monitoring(this, props.monitoringInputs);
  }
}
