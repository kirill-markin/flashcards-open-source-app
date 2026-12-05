#!/usr/bin/env bash
set -euo pipefail

STACK_NAME="FlashcardsOpenSourceApp"
SNAPSHOT_FUNCTION_NAME=""
FRESHNESS_FUNCTION_NAME=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --stack-name) STACK_NAME="$2"; shift 2 ;;
    --function-name) SNAPSHOT_FUNCTION_NAME="$2"; shift 2 ;;
    --freshness-function-name) FRESHNESS_FUNCTION_NAME="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

function resolve_stack_output() {
  local output_key="$1"

  local output_value
  output_value=$(aws cloudformation describe-stacks \
    --stack-name "$STACK_NAME" \
    --query "Stacks[0].Outputs[?OutputKey=='${output_key}'].OutputValue" \
    --output text)

  if [[ -z "$output_value" || "$output_value" == "None" ]]; then
    echo "ERROR: ${output_key} is not present on ${STACK_NAME}." >&2
    exit 1
  fi

  printf '%s\n' "$output_value"
}

function invoke_lambda_and_print_payload() (
  local function_name="$1"
  local success_message="$2"
  local event_payload="$3"
  local required_publication="$4"

  local response_file
  response_file=$(mktemp)
  trap 'rm -f "$response_file"' EXIT

  local invoke_metadata
  invoke_metadata=$(aws lambda invoke \
    --function-name "$function_name" \
    --cli-read-timeout 900 \
    --cli-binary-format raw-in-base64-out \
    --payload "$event_payload" \
    "$response_file")

  python3 - "$response_file" "$invoke_metadata" "$success_message" "$function_name" "$required_publication" <<'PY'
import json
import pathlib
import sys

response_path = pathlib.Path(sys.argv[1])
metadata = json.loads(sys.argv[2])
success_message = sys.argv[3]
function_name = sys.argv[4]
required_publication = sys.argv[5]
payload = json.loads(response_path.read_text())

function_error = metadata.get("FunctionError")
if function_error:
    raise SystemExit(
        f"ERROR: Lambda {function_name} failed ({function_error}): {json.dumps(payload)}"
    )

if not isinstance(payload, dict) or payload.get("ok") is not True:
    raise SystemExit(f"ERROR: Unexpected Lambda payload from {function_name}: {payload!r}")

if required_publication:
    publication = payload.get(required_publication)
    if not isinstance(publication, dict) or not all(
        isinstance(publication.get(field), str) and publication[field]
        for field in ("objectKey", "generatedAtUtc", "from", "to")
    ):
        raise SystemExit(f"ERROR: Lambda {function_name} did not confirm {required_publication} publication.")

print(success_message)
print(json.dumps(payload, indent=2, sort_keys=True))
PY
)

if [[ -z "$SNAPSHOT_FUNCTION_NAME" ]]; then
  SNAPSHOT_FUNCTION_NAME=$(resolve_stack_output "GlobalMetricsSnapshotFunctionName")
fi

if [[ -z "$FRESHNESS_FUNCTION_NAME" ]]; then
  FRESHNESS_FUNCTION_NAME=$(resolve_stack_output "GlobalMetricsSnapshotFreshnessCheckerFunctionName")
fi

invoke_lambda_and_print_payload "$SNAPSHOT_FUNCTION_NAME" "Global metrics snapshots generated." '{}' 'levelOneDashboardV2'
invoke_lambda_and_print_payload "$FRESHNESS_FUNCTION_NAME" "Global metrics snapshot freshness metric seeded." '{}' ''
invoke_lambda_and_print_payload "$SNAPSHOT_FUNCTION_NAME" "Admin First launch snapshot seeded." '{"kind":"admin-first-launch-snapshot"}' ''
