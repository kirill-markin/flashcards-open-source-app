import type { LambdaContext, LambdaEvent } from "hono/aws-lambda";

export type AppEnv = {
  Bindings: {
    event?: LambdaEvent;
    lambdaContext?: LambdaContext;
  };
  Variables: {
    requestId: string;
    clientAppVersion: string | null;
    clientPlatform: string | null;
    clientOsName: string | null;
    clientDeviceType: string | null;
  };
};
