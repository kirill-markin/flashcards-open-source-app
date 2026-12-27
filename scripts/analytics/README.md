# Historical tool calls

Use Node from the repository’s `.nvmrc` and an AWS CLI v2 with Logs Insights
`get-query-results --next-token`. Set `AWS_PROFILE` and the deployment region.
Check `aws sts get-caller-identity` against the intended account before supplying
its ID. From the repository root, run a counts-only read first.

```bash
node scripts/analytics/extract-tool-history.mts --account "$EXPECTED_AWS_ACCOUNT" \
  --from 2026-08-21T00:00:00Z --until 2026-08-25T00:00:00Z
```

- The default stack is `FlashcardsOpenSourceApp`. Override with `--stack NAME`.
  The extractor discovers deployed and retained worker logs. Use
  `--from 1970-01-01T00:00:00Z` to begin at the earliest available group.
  Supply a fixed UTC `--until` before live collection, allowing logs to settle.
  The interval includes the start and excludes the end. Milliseconds are optional.
- Add `--jsonl` for one record per line on stdout and the summary on stderr.
  Pipe privately to the importer. These are personal data. Do not log them,
  commit them, or treat a failed run’s partial stream as complete. Use
  `set -o pipefail` and reconcile the successful summary’s `records` count.
  Order is unspecified. The script writes no files or database rows.
- Counts describe extraction before identity, erasure and audience checks.
  The importer must verify identities, exclude live overlap and handle erasure.
  Apply the [audience rule](../../docs/admin-app.md#who-counts-as-a-person)
  before reporting usage.

## Import contract

[ToolHistoryRecord](tool-history.mts) defines the JSONL keys. Unavailable
optional values are JSON null. For full caller evidence import
[`extractToolHistory`](extract-tool-history.mts) and await
`extractToolHistory({ stack, account, from, until }, async (record, privateCaller) => { … })`.
The first argument to the callback is identical to a JSONL row. Pass the second
only to the client classifier in memory and discard it. JSONL carries just an
allowlisted leading product token in `callerSignal`. Neither signal proves
installation or OAuth identity.

- Deduplicate by `sourceEventId`, derived from the CloudWatch group, stream,
  Lambda invocation, timestamp and action. A fixed field list and ordinal
  distinguish ties, including recovered SQL direction and recorded platform.
  `sourceLogGroup`, `sourceAction` and `occurredAt` identify the primary log.
  Joined SQL contributes `sqlSourceEventId`, never another call.
- `userId` is required. `connectionId` is external only. SQL execution proves
  the target workspace. For MCP reviews, a successful handler with intact
  arguments identifies the override or the selected default. Other MCP
  wrappers alone leave `workspaceId` null. A successful sandbox batch-status
  check proves the claim workspace even with an explicit workspace argument.
- Pass only a verified `agentToolCallId` to the importer’s `requestId`.
  `transportRequestId` holds the originating chat or HTTP request UUID, even
  when only one tool is visible. It can span multiple calls and never proves
  an effect link. Lambda IDs stay internal to extraction.
- `surface` is `mcp`, `agent_rest` or `ai_chat`. For chat, `clientPlatform` carries
  a recorded `ios`, `android` or `web` value. It is null otherwise.
- `tool` uses canonical names or `unknown` when direction is unproven.
  Omitted rows prove a write. A wrong-tool rejection identifies the tool
  opposite to the rejected statement type. Neither adds a SQL operation.
  `outcome` is `success`, `error`, `refused` or `unknown`. HTTP status alone
  proves no tool outcome. `durationMs`, `errorCode`, `sqlOperation`,
  `sqlResource`, `rowCount` and `guideTopic` come from structured telemetry.

## Coverage

[SQL and MCP telemetry](../../docs/agent-sql-telemetry.md) covers different
periods. Named MCP calls include documented pre-handler refusals. Unnamed
traffic and protocol methods are excluded. MCP logs name the last handler
started but report the last outcome finished. For visible batches or conflicting
outcomes or error codes, keep executor facts and discard the wrapper outcome,
error code and duration. Count the named handler separately only when no
execution could match it. Other handlers may be invisible.

REST history covers SQL only. An exact SQL POST error in the same Lambda
invocation can recover the direction and transport UUID of a single failed
execution. An error alone never counts as a call.

Chat includes direct SQL, `bash`, `view_file`, `sandbox_sql_query`,
`sandbox_sql_execute` and `sql_batch_status`. The bridge outcome takes
precedence over executor success. Search logs prove failures only for
`search_web` and `find_web_images`. A terminal image provider failure proves
an `add_generated_image_to_card` error. Provider completion leaves the tool
outcome unknown because card processing can still fail. Provider retries
and attempt timings are excluded.

Non-SQL coverage is partial, including before MCP request logging. No plugin,
platform or historical effect link is inferred.
