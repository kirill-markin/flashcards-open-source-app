# Auth incident response

## Diagnose the failing layer

1. Verify the AWS account and use the alert's UTC window in Frankfurt
   (`eu-central-1`). Open the CloudWatch access log group configured on the
   `v1` stage of `flashcards-open-source-app-auth`. Both permanent hosts,
   `auth.nibomo.com` and `auth.flashcards-open-source-app.com`, use that stage.
   Compare errors and request volume by `domainName`, `httpMethod` and `status`
   across both hosts. Check `integrationStatus`, `integrationError` and
   `errorMessage`. The gateway throttling alarm starts the investigation.
   [Gateway configuration](../infra/aws/lib/gateways/auth-gateway.ts),
   [AWS access log fields](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-variables-for-access-logging.html).
2. Identify the affected operation. Use the access log's `resourcePath` when
   it names a concrete route. For proxy paths such as `/{proxy+}`, use the
   client-visible method and path or the auth Lambda's `route` field where
   available. Match `x-amz-apigw-id` to the gateway's
   `extendedRequestId`. On a gateway-generated error, `X-Request-Id` is the
   gateway `requestId`. On an auth application response, match it to the auth
   Lambda's application `requestId`. A gateway throttle creates no Lambda
   invocation. Leave a proxy route unclassified when client and Lambda evidence
   cannot resolve it. Capture the UTC time, host, route, status and error code.
   - Email login uses `POST /api/send-code` and `POST /api/verify-code` on
     browser and mobile, and `POST /api/agent/send-code` and
     `POST /api/agent/verify-code` for agent API keys.
   - Session renewal uses `POST /api/refresh-session` in the browser,
     `POST /api/refresh-token` on mobile, and `POST /token` with the
     `refresh_token` grant for OAuth clients. A browser `401` with
     `REFRESH_TOKEN_MISSING` also occurs on signed-out visits.
3. Compare the client response (`status`) with the Lambda service response
   (`integrationStatus`) to identify the failing layer.

   | Signal | What to check |
   | --- | --- |
   | Gateway `429` with no integration attempt | Look for a gateway throttle message. Compare the burst and scope across the auth stage and other APIs in the same account and Region. [API Gateway throttling](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-request-throttling.html). |
   | Integration rejection or client `5xx` | Check auth Lambda `Throttles`, `ConcurrentExecutions`, `Errors` and timeouts in the same window. Lambda invocation throttles can surface as gateway `5xx`. For a completed invocation, check the auth log and application error code for a handled `5xx`. [Lambda metrics](https://docs.aws.amazon.com/lambda/latest/dg/monitoring-metrics-types.html), [gateway integration errors](https://docs.aws.amazon.com/lambda/latest/dg/services-apigateway-errors.html). |
   | Client `429` after a successful Lambda integration | Check the auth response and route logs for app-side limits such as `RATE_LIMITED` on code sends or `OTP_TOO_MANY_ATTEMPTS` on verification. Email limits can also reuse an existing challenge without sending a new message. |
   | Code send fails, or a successful response produces no email | For `OTP_SEND_FAILED`, check `send_code_error` or `agent_send_code_error` for the logged error message. Typed Cognito `5xx` errors include structured provider fields. If those fields are absent, the logged message can still show the upstream HTTP status. Corroborate suspected quota errors with Cognito's `CallCount` and `ThrottleCount` for the relevant API category in the same account and Region. Check the Cognito custom email sender Lambda for `custom_email_sender_send` or `custom_email_sender_send_error`, plus invocation errors and throttles. Then check the message's delivery, delay or bounce in Resend and the recipient's spam folder. Resend API acceptance confirms submission. [Cognito quotas](https://docs.aws.amazon.com/cognito/latest/developerguide/quotas.html), [email delivery setup](resend-setup.md). |

## Conditional AWS WAF mitigation

1. Consider a WAF change only if diagnosis attributes the overload to abusive
   email-code send traffic. Use [AWS infrastructure change handling](aws-infrastructure-changes.md)
   and the normal CI/CD deployment path. Attach a Regional WAFv2 web ACL in
   Frankfurt only to the auth REST API's `v1` stage, with default Allow for
   traffic outside the incident rule. [AWS WAF for REST APIs](https://docs.aws.amazon.com/apigateway/latest/developerguide/apigateway-control-access-aws-waf.html).
2. Start with a rate-based rule in **Count** scoped to `POST` and the exact
   dedicated send paths, `/api/send-code` and `/api/agent/send-code`.
   Confirm the URI as seen by WAF on both hostnames and the execute-api URL if
   enabled. Include only the exact equivalents if a stage prefix is present.
   Leave verification, refresh, consent, provider continuations and preflight
   outside the rule. [AWS rate-based rules](https://docs.aws.amazon.com/waf/latest/developerguide/waf-rule-statement-type-rate-based.html).
3. Use WAF logs for the scoped send traffic to measure peak request counts
   for each aggregation key over the rule's evaluation window. Verify that the
   key identifies the intended client population behind proxies. Set the
   threshold above observed legitimate peaks with headroom for resends and
   shared networks. Switch only this rule to **Block** when the per-key
   evidence distinguishes abusive traffic from legitimate peaks. Keep the
   rule in **Count** when the evidence is inconclusive. The web ACL,
   rules, processed requests and applicable logging charges still apply in
   Count. [WAF metrics](https://docs.aws.amazon.com/waf/latest/developerguide/waf-metrics.html),
   [AWS WAF pricing](https://aws.amazon.com/waf/pricing/).
4. During observation and immediately after switching, use authorized accounts
   and real mailboxes to verify code receipt, verification and authenticated
   access. Check browser sign-in and the agent email-to-API-key flow on both
   permanent hosts. Check shipped iOS and Android clients on their configured
   hosts. Verify browser and mobile session renewal, OAuth consent and OAuth
   token refresh. Watch gateway throttling, WAF matches and reports from
   legitimate users. [Auth acceptance procedures](auth-service.md),
   [agent sign-in procedure](connector-directory-submission.md#obtain-access-email-otp-flow).
5. If legitimate traffic is affected or the evidence no longer supports
   blocking, immediately revert the rule to **Count** or remove the incident
   rule through the same infrastructure change path. Confirm the effective
   rule action, watch for blocks to stop and repeat the affected sign-in and
   renewal checks.
