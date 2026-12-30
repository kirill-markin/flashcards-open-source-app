# Analytical DB Access

Every analysis of people or their data (events, chats, cards, reviews) first drops the actors the shared exclusion rule names, exactly as the admin reports do: [Who counts as a person](admin-app.md#who-counts-as-a-person).

The persistent `reporting_readonly` role has two read-only access paths:

- manual/operator analytics through an SSM tunnel to a [bastion](../infra/aws/lib/analytics-access.ts), without making the production RDS instance publicly reachable
- server-side admin analytics, where the backend Lambda runs read-only admin reporting SQL inside the VPC ([admin reporting data path](admin-app.md#reporting-data-path))

The role and its password secret are part of the baseline schema and infrastructure in every environment; only the bastion is optional.

## How to enable it

Analytical access is enabled by default, so a normal deploy creates the bastion, and a stack never loses its only database path by forgetting a setting ([switch](../infra/aws/lib/stack.ts)). The optional root `.env` value `ANALYTICS_ACCESS_ENABLED` (`true` or `false`) reaches the GitHub Actions variable `CDK_ANALYTICS_ACCESS_ENABLED` through `bash scripts/setup/setup-github.sh`, which only adds missing variables and never overwrites one that exists.

An installation that predates the SSH removal deletes the stale variables nothing reads any more, and removes the matching `ANALYTICS_SSH_USERNAME`, `ANALYTICS_SSH_ALLOWED_CIDRS`, and `ANALYTICS_SSH_PUBLIC_KEYS` entries from root `.env`:

```bash
gh variable delete CDK_ANALYTICS_SSH_PUBLIC_KEYS --repo "${GITHUB_REPO:?}"
gh variable delete CDK_ANALYTICS_SSH_ALLOWED_CIDRS --repo "${GITHUB_REPO:?}"
gh variable delete CDK_ANALYTICS_SSH_USERNAME --repo "${GITHUB_REPO:?}"
```

An installation that never enabled analytical access gets the bastion, its instance role, and the `5432` ingress rule into the database security group on its next deploy. To keep it off, set `ANALYTICS_ACCESS_ENABLED=false` in root `.env` and `CDK_ANALYTICS_ACCESS_ENABLED=false` in GitHub before that deploy.

## How to disable it

1. Set the GitHub Actions variable to `false`:

```bash
gh variable set CDK_ANALYTICS_ACCESS_ENABLED --env production --body false --repo "${GITHUB_REPO:?}"
bash scripts/setup/sync-release-config.sh "$GITHUB_REPO"
```

2. Trigger the normal AWS deploy flow so CloudFormation removes the analytical access resources.
3. Confirm that the `AnalyticsSsmInstanceId` stack output is gone after deploy.

This removes the bastion and the operator tunnel only: the `reporting_readonly` role, its grants, and the reporting secret stay, because server-side admin analytics uses them.

## Operator path: SSM port forwarding

Session Manager port forwarding is the only operator path. It works from any network, and the bastion needs no inbound port because the SSM Agent establishes the tunnel outbound.

Set `GITHUB_REPO` to the target repository and `AWS_PROFILE` to the target deployment profile. Verify AWS access with `aws sts get-caller-identity` before interpreting an empty registration result; another account can also return an empty list.

Local prerequisite: the AWS CLI plus the `session-manager-plugin`, which the AWS CLI shells out to for `aws ssm start-session`. On macOS:

```bash
brew install --cask session-manager-plugin
```

Operator IAM prerequisite: credentials allowed to `ssm:StartSession` on the bastion instance and on `arn:aws:ssm:<region>::document/AWS-StartPortForwardingSessionToRemoteHost`, plus `ssm:TerminateSession` and `ssm:ResumeSession` on their own `arn:aws:ssm:*:*:session/*` sessions, plus `ssm:DescribeInstanceInformation` for the registration check below.

A deploy can change both the instance id and the database endpoint, so always re-read `<AnalyticsSsmInstanceId>` and `<DbEndpoint>` from the current stack outputs, which step 1 of the [Manual local workflow](#manual-local-workflow) prints as `ssmInstanceId` and `dbEndpoint`.

Verify that the bastion is registered with Systems Manager before opening a tunnel:

```bash
aws ssm describe-instance-information --profile "${AWS_PROFILE:?}" \
  --filters Key=InstanceIds,Values=<AnalyticsSsmInstanceId>
```

An empty result right after a deploy is normal: the SSM Agent takes a few minutes to register, and backs off for longer while it still has no credentials. Retry before investigating. If it still does not register after several minutes, reboot the bastion and re-run the check, because an agent that came up before its instance role was usable keeps backing off until it restarts:

```bash
aws ec2 reboot-instances --profile "${AWS_PROFILE:?}" --instance-ids <AnalyticsSsmInstanceId>
```

Open the tunnel:

```bash
aws ssm start-session --profile "${AWS_PROFILE:?}" \
  --target <AnalyticsSsmInstanceId> \
  --document-name AWS-StartPortForwardingSessionToRemoteHost \
  --parameters '{"host":["<DbEndpoint>"],"portNumber":["5432"],"localPortNumber":["15432"]}'
```

The session forwards `127.0.0.1:15432` to `<DbEndpoint>:5432` through the bastion, so local clients connect as if the database were local. Close it with the id from the `Starting session with SessionId:` line, because killing the CLI leaves the plugin process and the session running:

```bash
aws ssm terminate-session --profile "${AWS_PROFILE:?}" --session-id <SessionId>
```

`make local-admin` ([scripts/local/admin-prod-readonly.sh](../scripts/local/admin-prod-readonly.sh)) opens this same tunnel for the local admin app and terminates the session on exit.

The tunnel is not narrow: a principal holding `ssm:StartSession` on the bastion also gets an interactive shell on it and port forwarding to any host reachable from it. That is accepted because the only such principals in this account are already account administrators.

## Legacy card-addition reconciliation

The temporary [daily worker](../infra/aws/lib/scheduled-jobs/card-addition-reconciliation.ts) saves proven legacy additions as durable facts using the [shared recovery module](../apps/backend/src/productAnalytics/cardAdditionRecovery.ts). It also catches cards first synced by older offline clients after deployment. It does not infer an addition from an unproven snapshot.

After CI deploys the change, read the current core-stack outputs `CardAdditionReconciliationFunctionName`, `CardAdditionReconciliationLogGroupName`, `CardAdditionReconciliationScheduleName`, and `CardAdditionReconciliationScheduleArn`. Verify the target account with `aws sts get-caller-identity`, then check the live schedule and run one bounded catch-up:

```bash
aws scheduler get-schedule --name <CardAdditionReconciliationScheduleName>
aws lambda invoke --function-name <CardAdditionReconciliationFunctionName> \
  --cli-binary-format raw-in-base64-out --payload '{}' /tmp/card-addition-reconciliation.json
cat /tmp/card-addition-reconciliation.json
aws logs tail <CardAdditionReconciliationLogGroupName> --since 1h
```

Confirm the schedule is enabled, its UTC expression matches the worker definition, and its target is the deployed function. Require no `FunctionError` in invoke metadata and `ok: true` in the response. Repeat bounded invocations when `finished: false`; when it is true, repeat once and require `recoveredCount: 0`. A database or timeout failure needs diagnosis before increasing the request bounds. Check the next daily completion log as well: it includes scanned, recovered and batch counts without card or user IDs. Watch database connections during catch-up because this worker shares the existing pool budget.

Through the read-only analytics connection, verify the recoverable backlog and retained history without reproducing the proof rules:

```sql
SELECT count(*) FROM analytics.card_addition_recovery_candidates(NULL::uuid);
SELECT count(*) FROM analytics.product_events
WHERE event_name = 'card_addition_recovered'
  AND origin = 'backfill' AND trust_level = 'backfill_derived';
```

The first count must reach zero; the second confirms that saved facts remain available. The monitoring stack exposes `CardAdditionReconciliationErrorAlarmName`, `CardAdditionReconciliationStaleAlarmName`, and `CardAdditionReconciliationBacklogAlarmName`. Verify their live configuration and SNS actions after deploy, and their healthy state once daily completion data arrives. They detect Lambda errors, two consecutive days without a completed run, and a completed run with recoverable backlog remaining.

First fixed published native versions are **unset**: published `1.43.0` predates the November 17 fix. Record the actual first published iOS and Android builds containing the marker fix when available; neither a checked-in version nor a guessed `1.44` cutoff proves publication. Retire the schedule and report compatibility path only after those builds have verified adoption, delayed offline sync has caught up, repeat catch-up finds no recoverable backlog, and historical report counts stay stable from the permanently stored facts. Preserve those facts and their historical counts when removing the worker and fallback.

## Database role: `reporting_readonly`

[`0044_reporting_readonly_role.sql`](../db/migrations/0044_reporting_readonly_role.sql) owns the login role, its non-privileged attributes, session settings (read-only transactions and timeouts), and connection limit, which [`0046`](../db/migrations/0046_reporting_readonly_connection_limit.sql) raised on databases where 0044 had already been applied. It also grants the initial `SELECT` set, and later migrations add the rest, often column-scoped; each granted table with row-level security gets an explicit `USING (true)` `FOR SELECT` policy; no write access is ever granted. The deployed migration runner rotates the password through the reporting secret without changing the schema-owned role.

Read the current grants from the database rather than from a list:

```sql
SELECT table_schema, table_name
FROM information_schema.table_privileges
WHERE grantee = 'reporting_readonly' AND privilege_type = 'SELECT'
ORDER BY 1, 2;

SELECT table_schema, table_name, column_name
FROM information_schema.column_privileges
WHERE grantee = 'reporting_readonly' AND table_schema = '<schema>' AND table_name = '<table>'
ORDER BY 3;
```

The grants deliberately include hosted AI chat content, not metadata alone: `ai.chat_items.payload` (the stored transcript), `ai.chat_runs.turn_input` and `last_error_message`, `ai.chat_sessions.composer_suggestions`, and `ai.chat_composer_suggestion_generations.suggestions` ([grant](../db/migrations/0153_reporting_readonly_ai_chat_content.sql)). Answering how people actually use the AI features needs the content, and the privacy policy discloses it in its `Hosted AI and External AI Clients` section. Handle what you read as personal data belonging to the person who wrote it. Secret hashes, raw provider subjects, API key hashes and verbatim provider payloads stay hidden.

## Manual local workflow

1. Capture the current access bundle from [the helper](../scripts/setup/get-analytics-db-access.sh). Its JSON contains a password; keep it in process memory or protected operator storage, and display only the nonsecret fields needed to open the tunnel:

```bash
access_bundle_json="$(AWS_PROFILE="${AWS_PROFILE:?}" bash scripts/setup/get-analytics-db-access.sh --stack-name FlashcardsOpenSourceApp)"
printf '%s' "$access_bundle_json" | jq 'del(.password)'
```

2. Open the tunnel as in [Operator path: SSM port forwarding](#operator-path-ssm-port-forwarding), with the printed `ssmInstanceId` and `dbEndpoint`.

3. Connect locally with `psql`, or point DataGrip or DBeaver at `127.0.0.1:15432`. Supply the password through the client's protected credential store, an interactive prompt, or a [libpq password file](https://www.postgresql.org/docs/current/libpq-pgpass.html) with mode `600`; never embed it in a connection URL or command argument. Automation can populate a temporary password file from the captured bundle and remove it after use.

```bash
psql "host=127.0.0.1 port=15432 dbname=<dbName> user=<dbUsername> sslmode=require" --password
```

4. Unset `access_bundle_json`, then close the tunnel as in [Operator path: SSM port forwarding](#operator-path-ssm-port-forwarding).

## Usage guidance

Use `reporting_readonly` only for analytical queries and investigation. Before querying a table, read its table comment (`\dt+ <schema>.<table>` in `psql`) and column comments (`\d+ <schema>.<table>`): they say how to read it, for example why `community.friendships` holds two rows per friendship, how to price `ai.usage_events` against `ai.model_prices`, how to size `ai.chat_items` from `role` and `content_char_count` without reading `payload`, and why entitlement is resolved from purchases and grants rather than from `billing.entitlement_snapshots`. Where two `ai.model_prices` windows overlap for one usage row, price it with the later `effective_from`. Guest AI usage recorded before `ai.usage_events` metering began is gone. Provider periods, orders, payments, refunds, and import coverage follow the [native billing history contracts](billing-history.md).

### Guest upgrade reconstruction

Product analytics writes on the guest upgrade path are best effort: they run after the upgrade transaction committed, and on the merge path they are never retried, because that path revokes the guest session. `auth.guest_upgrade_history` is the reconstruction source for either loss on that path: `source_guest_user_id` and `target_user_id` rebuild a missing `analytics.identity_links` row, and together with `source_guest_session_id`, `target_workspace_id`, and `merged_at` rebuild a missing `guest_upgrade_completed` row, whose `event_id` is derived from the guest session id ([`serverEvents.ts`](../apps/backend/src/productAnalytics/serverFacts/serverEvents.ts)).

A bound completion, the ordinary first-time conversion, writes no history row and no identity link, because the guest user id is already the account id. It does not revoke the guest session either, so a repeated completion reaches the producer again, and the derived `event_id` keeps that conversion counted once.

### Auth origin sign-in rows

The auth origin writes its own web sign-in funnel rows into `analytics.product_events` ([Login facts](auth-service.md#login-facts)); [its catalog](../apps/auth/src/server/analytics/catalog.ts) states the caveats about each field it sends. Across sources:

- `trust_level` splits these rows into two permanent populations. Older `guest_client` rows were delivered on a `web` guest session the service minted per browser; current `anonymous_client` rows go to the credential-free collector. The [trusted-actor rule](../apps/admin/src/filters/filterSql.ts) excludes `anonymous_client`, so a cohort keyed on a person's first trusted event anywhere is discontinuous at that switch.
- `anonymous_client` rows resolve through `first_anonymous_link` to whichever account the browser's shared visitor id is linked to. `guest_client` rows resolve to the guest user id whenever that sign-in's best-effort link did not land, which a first-ever or slow sign-in usually missed; both carry the shared visitor id in `anonymous_id`, so joining on it still reaches the same browser's app-origin rows.
- The pair (`screen_viewed`, `screen = 'signin'`) has a second `platform = 'web'` producer, the web app's workspace-choice step after `signin_succeeded` (`resolveRootGateReport` in `apps/web/src/App.tsx`). Auth-origin rows are the ones with a null `app_version`. `device_locale`, `timezone` and `network_state` are null on both populations.
- The OAuth consent page (MCP and agent clients) reports its sign-in rows, `signin_failed` included, under `screen = 'oauth_consent'` and sends no `screen_viewed`; its rows from before that marker carry `signin`, and its failures a null `screen`.
- Web session counts are distorted both ways around the live `logged_in` cookie: without it, a signed-out visit goes out credential-free and contributes no session; with it, `canDeliverWithoutCredential` in `apps/web/src/analytics/deliveryRuntime.ts` keeps a public-route visit queued under its stamped `session_id` until the next confirmed account.
