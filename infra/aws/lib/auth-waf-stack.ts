import * as cdk from "aws-cdk-lib";
import * as waf from "aws-cdk-lib/aws-wafv2";
import { readFileSync } from "node:fs";
import { Construct } from "constructs";
import { resolveFromRepoRoot } from "./nodejs-project-paths";

interface AuthWafStackProps extends cdk.StackProps {
  readonly authStageArn: string;
}

const aclName = "nibomo-auth";
const countMetric = "UnknownAuthGet";
const blockUnknownAuthGet = true;
const observation = JSON.parse(
  readFileSync(resolveFromRepoRoot("apps", "auth", "src", "wafObservation.json"), "utf8"),
) as Readonly<{
  headerName: string;
  candidateMarker: string;
  plainPathPattern: string;
  excludedPathPatterns: ReadonlyArray<string>;
}>;
const markerHeaderName = `x-amzn-waf-${observation.headerName}`;
const getMethodMatch: waf.CfnWebACL.StatementProperty = {
  byteMatchStatement: {
    fieldToMatch: { method: {} },
    positionalConstraint: "EXACTLY",
    searchString: "GET",
    textTransformations: [{ priority: 0, type: "NONE" }],
  },
};

function uriMatch(regexString: string): waf.CfnWebACL.StatementProperty {
  return {
    regexMatchStatement: {
      fieldToMatch: { uriPath: {} },
      regexString,
      textTransformations: [{ priority: 0, type: "NONE" }],
    },
  };
}

export class AuthWafStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: AuthWafStackProps) {
    super(scope, id, props);

    const acl = new waf.CfnWebACL(this, "AuthWebAcl", {
      name: aclName,
      scope: "REGIONAL",
      defaultAction: { allow: {} },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: aclName,
        sampledRequestsEnabled: false,
      },
      rules: [
        {
          // WAF inspects the original headers and the last matching insertion wins.
          name: "DiscardClientObservationMarker",
          priority: 0,
          statement: {
            andStatement: {
              statements: [
                getMethodMatch,
                {
                  byteMatchStatement: {
                    fieldToMatch: {
                      headers: {
                        matchPattern: { all: {} },
                        matchScope: "KEY",
                        oversizeHandling: "MATCH",
                      },
                    },
                    positionalConstraint: "EXACTLY",
                    searchString: markerHeaderName,
                    textTransformations: [{ priority: 0, type: "LOWERCASE" }],
                  },
                },
              ],
            },
          },
          action: {
            count: {
              customRequestHandling: {
                insertHeaders: [{ name: observation.headerName, value: "discard" }],
              },
            },
          },
          visibilityConfig: {
            cloudWatchMetricsEnabled: false,
            metricName: "DiscardClientObservationMarker",
            sampledRequestsEnabled: false,
          },
        },
        {
          name: countMetric,
          priority: 1,
          statement: {
            andStatement: {
              statements: [
                getMethodMatch,
                uriMatch(observation.plainPathPattern),
                {
                  notStatement: {
                    statement: {
                      orStatement: { statements: observation.excludedPathPatterns.map(uriMatch) },
                    },
                  },
                },
              ],
            },
          },
          action: blockUnknownAuthGet
            ? { block: { customResponse: { responseCode: 404 } } }
            : {
              count: {
                customRequestHandling: {
                  insertHeaders: [{ name: observation.headerName, value: observation.candidateMarker }],
                },
              },
            },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: countMetric,
            sampledRequestsEnabled: false,
          },
        },
      ],
    });

    new waf.CfnWebACLAssociation(this, "AuthStageAssociation", {
      resourceArn: props.authStageArn,
      webAclArn: acl.attrArn,
    });
  }
}
