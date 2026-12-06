#!/usr/bin/env bash
# Check public custom-domain endpoints for backend, auth, web, and optional admin hosting.

set -euo pipefail

STACK_NAME="FlashcardsOpenSourceApp"
MAX_ATTEMPTS=30
SLEEP_SECONDS=5
SKIP_STATIC_SITES="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --stack-name) STACK_NAME="$2"; shift 2 ;;
    --max-attempts) MAX_ATTEMPTS="$2"; shift 2 ;;
    --sleep-seconds) SLEEP_SECONDS="$2"; shift 2 ;;
    --skip-static-sites) SKIP_STATIC_SITES="true"; shift 1 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

get_stack_output() {
  local output_key="$1"

  aws cloudformation describe-stacks \
    --stack-name "$STACK_NAME" \
    --query "Stacks[0].Outputs[?OutputKey=='${output_key}'].OutputValue" \
    --output text
}

get_stack_parameter() {
  local parameter_key="$1"

  aws cloudformation describe-stacks \
    --stack-name "$STACK_NAME" \
    --query "Stacks[0].Parameters[?ParameterKey=='${parameter_key}'].ParameterValue" \
    --output text
}

get_url_host() {
  local url="$1"

  python3 - "$url" <<'PY'
import sys
from urllib.parse import urlparse

print(urlparse(sys.argv[1]).hostname or "")
PY
}

resolve_host_ipv4() {
  local host="$1"

  dig +short "$host" | awk '/^[0-9.]+$/ { print; exit }'
}

curl_with_dns_resolution() {
  local url="$1"
  local response_file="$2"
  local host
  local resolved_ip

  host=$(get_url_host "$url")
  if [[ -z "$host" ]]; then
    echo "ERROR: Failed to parse hostname from URL: ${url}" >&2
    return 1
  fi

  resolved_ip=$(resolve_host_ipv4 "$host")
  if [[ -z "$resolved_ip" ]]; then
    echo "DNS not ready for ${host}" >&2
    return 2
  fi

  curl -sS --resolve "${host}:443:${resolved_ip}" -o "$response_file" -w "%{http_code}" "$url"
}

curl_with_dns_resolution_and_headers() {
  local url="$1"
  local response_file="$2"
  local headers_file="$3"
  local host
  local resolved_ip

  host=$(get_url_host "$url")
  if [[ -z "$host" ]]; then
    echo "ERROR: Failed to parse hostname from URL: ${url}" >&2
    return 1
  fi

  resolved_ip=$(resolve_host_ipv4 "$host")
  if [[ -z "$resolved_ip" ]]; then
    echo "DNS not ready for ${host}" >&2
    return 2
  fi

  curl -sS --resolve "${host}:443:${resolved_ip}" -D "$headers_file" -o "$response_file" -w "%{http_code}" "$url"
}

get_header_value() {
  local headers_file="$1"
  local header_name="$2"

  python3 - "$headers_file" "$header_name" <<'PY'
import sys

headers_path = sys.argv[1]
header_name = sys.argv[2].lower()

with open(headers_path, "r", encoding="utf-8", errors="replace") as handle:
    for raw_line in handle:
        line = raw_line.rstrip("\r\n")
        if ":" not in line:
            continue
        name, value = line.split(":", 1)
        if name.lower() == header_name:
            print(value.strip())
            break
PY
}

check_url() {
  local url="$1"
  local expected_status="$2"
  local description="$3"
  local response_file
  local http_status
  local attempt

  response_file=$(mktemp)
  trap 'rm -f "$response_file"' RETURN

  for ((attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1)); do
    http_status=$(curl_with_dns_resolution "$url" "$response_file" || true)
    if [[ "$http_status" == "$expected_status" ]]; then
      echo "Public endpoint check passed: ${description} (${url})"
      cat "$response_file"
      echo ""
      return 0
    fi

    echo "Public endpoint check attempt ${attempt}/${MAX_ATTEMPTS} failed for ${description}: status ${http_status}, url ${url}" >&2
    if [[ "$attempt" -lt "$MAX_ATTEMPTS" ]]; then
      sleep "$SLEEP_SECONDS"
    fi
  done

  echo "ERROR: Public endpoint check failed for ${description}: expected ${expected_status}, url ${url}" >&2
  cat "$response_file" >&2 || true
  return 1
}

check_url_not_ok() {
  local url="$1"
  local description="$2"
  local response_file
  local http_status

  response_file=$(mktemp)
  trap 'rm -f "$response_file"' RETURN

  http_status=$(curl_with_dns_resolution "$url" "$response_file" || true)
  if [[ "$http_status" == "200" ]]; then
    echo "ERROR: ${description} unexpectedly returned 200: ${url}" >&2
    cat "$response_file" >&2 || true
    return 1
  fi

  echo "Public endpoint absence check passed: ${description} (${url}) returned ${http_status}"
}

check_api_json_endpoint() {
  local url="$1"
  local origin="$2"
  local description="$3"
  local response_file
  local headers_file
  local http_status
  local content_type
  local allow_origin
  local allow_credentials
  local request_id

  response_file=$(mktemp)
  headers_file=$(mktemp)
  trap 'rm -f "$response_file" "$headers_file"' RETURN

  http_status=$(curl -sS -D "$headers_file" -o "$response_file" \
    -H "Origin: ${origin}" \
    "$url" \
    -w "%{http_code}")

  content_type=$(get_header_value "$headers_file" "content-type")
  allow_origin=$(get_header_value "$headers_file" "access-control-allow-origin")
  allow_credentials=$(get_header_value "$headers_file" "access-control-allow-credentials")
  request_id=$(get_header_value "$headers_file" "x-request-id")

  if [[ "$http_status" != "200" && "$http_status" != "401" ]]; then
    echo "ERROR: ${description} returned unexpected status ${http_status}: ${url}" >&2
    cat "$headers_file" >&2 || true
    cat "$response_file" >&2 || true
    return 1
  fi

  if [[ "$content_type" != application/json* ]]; then
    echo "ERROR: ${description} did not return JSON content: ${url}" >&2
    cat "$headers_file" >&2 || true
    cat "$response_file" >&2 || true
    return 1
  fi

  if [[ "$allow_origin" != "$origin" ]]; then
    echo "ERROR: ${description} did not return the expected CORS origin header: ${url}" >&2
    cat "$headers_file" >&2 || true
    cat "$response_file" >&2 || true
    return 1
  fi

  if [[ -z "$request_id" ]]; then
    echo "ERROR: ${description} did not return X-Request-Id: ${url}" >&2
    cat "$headers_file" >&2 || true
    cat "$response_file" >&2 || true
    return 1
  fi

  if grep -qi 'MissingAuthenticationToken' "$response_file"; then
    echo "ERROR: ${description} still points at an API Gateway tombstone route: ${url}" >&2
    cat "$response_file" >&2 || true
    return 1
  fi

  echo "Public API route check passed: ${description} (${url}) returned ${http_status}"
}

check_api_preflight() {
  local url="$1"
  local origin="$2"
  local method="$3"
  local request_headers="$4"
  local description="$5"
  local response_file
  local headers_file
  local http_status
  local allow_origin

  response_file=$(mktemp)
  headers_file=$(mktemp)
  trap 'rm -f "$response_file" "$headers_file"' RETURN

  http_status=$(curl -sS -D "$headers_file" -o "$response_file" \
    -X OPTIONS \
    -H "Origin: ${origin}" \
    -H "Access-Control-Request-Method: ${method}" \
    -H "Access-Control-Request-Headers: ${request_headers}" \
    "$url" \
    -w "%{http_code}")

  allow_origin=$(get_header_value "$headers_file" "access-control-allow-origin")

  if [[ "$http_status" != "200" && "$http_status" != "204" ]]; then
    echo "ERROR: ${description} preflight returned unexpected status ${http_status}: ${url}" >&2
    cat "$headers_file" >&2 || true
    cat "$response_file" >&2 || true
    return 1
  fi

  if [[ "$allow_origin" != "$origin" ]]; then
    echo "ERROR: ${description} preflight did not return the expected CORS origin header: ${url}" >&2
    cat "$headers_file" >&2 || true
    cat "$response_file" >&2 || true
    return 1
  fi

  if grep -qi 'MissingAuthenticationToken' "$response_file"; then
    echo "ERROR: ${description} preflight still points at an API Gateway tombstone route: ${url}" >&2
    cat "$response_file" >&2 || true
    return 1
  fi

  echo "Public API preflight check passed: ${description} (${url}) returned ${http_status}"
}

check_public_global_metrics_snapshot_preflight() {
  local url="$1"
  local origin="$2"
  local description="$3"
  local response_file
  local headers_file
  local http_status
  local allow_origin
  local allow_credentials
  local allow_methods

  response_file=$(mktemp)
  headers_file=$(mktemp)
  trap 'rm -f "$response_file" "$headers_file"' RETURN

  http_status=$(curl -sS -D "$headers_file" -o "$response_file" \
    -X OPTIONS \
    -H "Origin: ${origin}" \
    -H "Access-Control-Request-Method: GET" \
    "$url" \
    -w "%{http_code}")

  allow_origin=$(get_header_value "$headers_file" "access-control-allow-origin")
  allow_credentials=$(get_header_value "$headers_file" "access-control-allow-credentials")
  allow_methods=$(get_header_value "$headers_file" "access-control-allow-methods")

  if [[ "$http_status" != "200" && "$http_status" != "204" ]]; then
    echo "ERROR: ${description} preflight returned unexpected status ${http_status}: ${url}" >&2
    cat "$headers_file" >&2 || true
    return 1
  fi

  if [[ "$allow_origin" != "*" ]]; then
    echo "ERROR: ${description} preflight did not return a public-safe CORS origin: ${url}" >&2
    cat "$headers_file" >&2 || true
    return 1
  fi

  if [[ -n "$allow_credentials" ]]; then
    echo "ERROR: ${description} preflight unexpectedly allows credentials: ${url}" >&2
    cat "$headers_file" >&2 || true
    return 1
  fi

  if [[ "$allow_methods" != *GET* ]]; then
    echo "ERROR: ${description} preflight does not advertise GET: ${url}" >&2
    cat "$headers_file" >&2 || true
    return 1
  fi

  if grep -qi 'MissingAuthenticationToken' "$response_file"; then
    echo "ERROR: ${description} preflight still points at an API Gateway tombstone route: ${url}" >&2
    return 1
  fi

  echo "Public global metrics snapshot preflight check passed: ${description} (${url}) returned ${http_status}"
}

validate_global_metrics_snapshot_payload() {
  local response_file="$1"
  local schema_version="$2"

  python3 - "$response_file" "$schema_version" <<'PY'
import datetime
import json
import pathlib
import sys

response_path = pathlib.Path(sys.argv[1])
payload = json.loads(response_path.read_text())

required_top_level_keys = ["schemaVersion", "generatedAtUtc", "asOfUtc", "from", "to", "totals", "days"]
required_total_keys = ["uniqueReviewingUsers", "reviewEvents"]
required_review_event_keys = ["total", "byPlatform"]
schema_version = int(sys.argv[2])
expected_platform_keys = ["web", "android", "ios"] + (["agent", "unattributed"] if schema_version == 3 else [])


def require(condition: bool, message: str) -> None:
    if not condition:
        raise SystemExit(f"ERROR: {message}")


def require_non_negative_int(value: object, label: str) -> int:
    require(isinstance(value, int), f"{label} must be an integer, received {value!r}")
    require(value >= 0, f"{label} must be non-negative, received {value!r}")
    return value


def validate_platform_totals(node: object, label: str) -> dict[str, int]:
    require(isinstance(node, dict), f"{label} must be an object")
    require(set(node) == set(expected_platform_keys), f"{label} must include {expected_platform_keys!r}")
    return {
        platform: require_non_negative_int(node[platform], f"{label}.{platform}")
        for platform in expected_platform_keys
    }


def validate_review_events(node: object, label: str) -> None:
    require(isinstance(node, dict), f"{label} must be an object")
    require(all(key in node for key in required_review_event_keys), f"{label} is missing one of {required_review_event_keys!r}")
    total = require_non_negative_int(node["total"], f"{label}.total")
    by_platform = validate_platform_totals(node["byPlatform"], f"{label}.byPlatform")
    require(total == sum(by_platform.values()), f"{label}.total must equal the sum of platform totals")


require(isinstance(payload, dict), "global metrics snapshot response must be a JSON object")
require(all(key in payload for key in required_top_level_keys), f"snapshot payload is missing one of {required_top_level_keys!r}")
require(payload["schemaVersion"] == schema_version, f"schemaVersion must be {schema_version}, received {payload['schemaVersion']!r}")
require(isinstance(payload["generatedAtUtc"], str), "generatedAtUtc must be a string")
generated_at = datetime.datetime.fromisoformat(payload["generatedAtUtc"].replace("Z", "+00:00"))
require(isinstance(payload["asOfUtc"], str), "asOfUtc must be a string")
as_of = datetime.datetime.fromisoformat(payload["asOfUtc"].replace("Z", "+00:00"))
require(as_of.hour == 0 and as_of.minute == 0 and as_of.second == 0 and as_of.microsecond == 0, "asOfUtc must be a UTC midnight boundary")
require(generated_at >= as_of, "generatedAtUtc must be greater than or equal to asOfUtc")
require(isinstance(payload["from"], str), "from must be a string")
from_date = datetime.date.fromisoformat(payload["from"])
require(isinstance(payload["to"], str), "to must be a string")
to_date = datetime.date.fromisoformat(payload["to"])
require(from_date <= to_date, "from must be less than or equal to to")
require(to_date == (as_of.date() - datetime.timedelta(days=1)), "to must be the UTC day immediately before asOfUtc")
expected_day_count = (to_date - from_date).days + 1

totals = payload["totals"]
require(isinstance(totals, dict), "totals must be an object")
require(all(key in totals for key in required_total_keys), f"totals is missing one of {required_total_keys!r}")
require_non_negative_int(totals["uniqueReviewingUsers"], "totals.uniqueReviewingUsers")
validate_review_events(totals["reviewEvents"], "totals.reviewEvents")

days = payload["days"]
require(isinstance(days, list), "days must be an array")
require(len(days) == expected_day_count, f"days must contain exactly {expected_day_count} entries")

seen_dates: set[str] = set()
previous_date: datetime.date | None = None
day_review_total = 0
day_platform_totals = dict.fromkeys(expected_platform_keys, 0)
new_user_total = 0
required_day_keys = ["date", "uniqueReviewingUsers", "newReviewingUsers", "returningReviewingUsers", "reviewEvents"]
for index, entry in enumerate(days):
    label = f"days[{index}]"
    require(isinstance(entry, dict), f"{label} must be an object")
    require(all(key in entry for key in required_day_keys), f"{label} must contain {required_day_keys!r}")
    require(isinstance(entry["date"], str), f"{label}.date must be a string")
    current_date = datetime.date.fromisoformat(entry["date"])
    require(entry["date"] not in seen_dates, f"{label}.date must be unique")
    if previous_date is not None:
        require(previous_date <= current_date, "days must be ordered by ascending date")
    expected_date = from_date + datetime.timedelta(days=index)
    require(current_date == expected_date, f"{label}.date must equal {expected_date.isoformat()}")
    seen_dates.add(entry["date"])
    previous_date = current_date
    unique_count = require_non_negative_int(entry["uniqueReviewingUsers"], f"{label}.uniqueReviewingUsers")
    new_count = require_non_negative_int(entry["newReviewingUsers"], f"{label}.newReviewingUsers")
    returning_count = require_non_negative_int(entry["returningReviewingUsers"], f"{label}.returningReviewingUsers")
    require(unique_count == new_count + returning_count, f"{label}.uniqueReviewingUsers must equal newReviewingUsers + returningReviewingUsers")
    if index == 0:
        require(returning_count == 0, f"{label}.returningReviewingUsers must be 0 for the first day")
    validate_review_events(entry["reviewEvents"], f"{label}.reviewEvents")
    day_review_total += entry["reviewEvents"]["total"]
    new_user_total += new_count
    for platform in expected_platform_keys:
        day_platform_totals[platform] += entry["reviewEvents"]["byPlatform"][platform]

require(day_review_total == totals["reviewEvents"]["total"], "totals.reviewEvents.total must equal the sum of day review events")
for platform in expected_platform_keys:
    require(day_platform_totals[platform] == totals["reviewEvents"]["byPlatform"][platform], f"{platform} total must equal its day series")
if schema_version == 3:
    require(new_user_total == totals["uniqueReviewingUsers"], "all-time reviewers must equal summed first-review cohorts")

PY
}

validate_level_one_dashboard_payload() {
  local response_file="$1"
  local schema_version="$2"

  python3 - "$response_file" "$schema_version" <<'PYTHON'
import datetime as dt
import json
import pathlib
import sys

schema_version = int(sys.argv[2])
rounded = schema_version == 1
numeric = schema_version == 3
series = {
    "whoPaidUs": {"payers"} if schema_version == 2 else {"trial", "first", "recurring", "cancellations"},
    "whoStudied": {"new", "returning"},
    "whoOpenedTheApp": {"new", "returning"},
    "whoSawUs": {"web-engaged", "app-store", "google-play"},
}
step_ids = [
    "first-launch", "review-screen", "revealed", "one-review", "review-and-card-added",
    "two-reviews", "two-review-days", "engaged-returning",
]


def require(condition, message):
    if not condition:
        raise SystemExit(f"ERROR: Public Level 1 dashboard {message}.")


def exact_keys(obj, keys, label):
    require(isinstance(obj, dict) and obj.keys() == keys, f"has unexpected {label} fields")


def validate_count(count, increment, label, hidden=False):
    if numeric:
        require(count is None or (type(count) is int and 0 <= count <= 2**53 - 1),
                f"has an invalid {label} count")
        return
    exact_keys(count, {"status", "value"}, label)
    status, value = count["status"], count["value"]
    if status == "unavailable" or (status == "withheld" and rounded):
        require(value is None, f"exposes a {label} count with a non-visible status")
    else:
        require(status in ("provisional", "final") and not hidden, f"has unexpected {label} visibility")
        require(type(value) is int and 0 <= value <= 2**53 - 1, f"has an invalid {label} count")
        if rounded:
            require(value >= increment and value % increment == 0, f"has a non-coarse {label} count")


try:
    snapshot = json.loads(pathlib.Path(sys.argv[1]).read_text())
    exact_keys(snapshot, {"schemaVersion", "generatedAtUtc", "from", "to", "period", "firstLaunch"} | series.keys(),
               "root")
    require(type(snapshot["schemaVersion"]) is int and snapshot["schemaVersion"] == schema_version
            and snapshot["period"] == "week", "has an unexpected version or period")
    start = dt.date.fromisoformat(snapshot["from"])
    end = dt.date.fromisoformat(snapshot["to"])
    timestamp = snapshot["generatedAtUtc"]
    require(isinstance(timestamp, str) and timestamp.endswith("Z"), "has an invalid UTC generation timestamp")
    generated_at = dt.datetime.fromisoformat(timestamp[:-1] + "+00:00")
except (TypeError, ValueError):
    raise SystemExit("ERROR: Public Level 1 dashboard has invalid JSON or UTC dates.") from None

age = dt.datetime.now(dt.timezone.utc) - generated_at if generated_at.tzinfo else None
last_complete_day = generated_at.date() - dt.timedelta(days=1)
last_complete_sunday = last_complete_day - dt.timedelta(days=(last_complete_day.weekday() + 1) % 7)
require(start.isoformat() == snapshot["from"] and end.isoformat() == snapshot["to"] and end.weekday() == 6
        and (end - start).days == 129, "does not cover 130 UTC dates through a Sunday")
require(age is not None
        and dt.timedelta(minutes=-5) <= age <= dt.timedelta(hours=30)
        and end == last_complete_sunday, "has a stale seed or reporting cutoff")

funnel = snapshot["firstLaunch"]
funnel_keys = {"from", "to", "steps"}
exact_keys(funnel, funnel_keys if numeric else funnel_keys | {"isProvisional"}, "funnel")
require(funnel["from"] == snapshot["from"] and funnel["to"] == snapshot["to"], "has inconsistent funnel dates")
if not numeric:
    require(type(funnel["isProvisional"]) is bool, "has invalid funnel maturity")
if schema_version == 2:
    require(funnel["isProvisional"] == (generated_at.date() < end + dt.timedelta(days=8)),
            "has inconsistent seven-day funnel maturity")
require(isinstance(funnel["steps"], list) and len(funnel["steps"]) == len(step_ids), "has an invalid funnel length")
for step, step_id in zip(funnel["steps"], step_ids):
    exact_keys(step, {"id", "count"}, "funnel step")
    require(step["id"] == step_id, "has unexpected funnel step order")
    validate_count(step["count"], 50, "funnel")

for name, series_keys in series.items():
    rows = snapshot[name]
    require(isinstance(rows, list) and len(rows) == 19, f"has an invalid {name} row count")
    day = start
    for row in rows:
        last_day = min(end, day + dt.timedelta(days=6 - day.weekday()))
        exact_keys(row, {"from", "to", "counts"}, name)
        require(row["from"] == day.isoformat() and row["to"] == last_day.isoformat(),
                f"has inconsistent {name} week boundaries")
        exact_keys(row["counts"], series_keys, name)
        hidden = rounded and (day.weekday() != 0
                              or (name == "whoPaidUs" and (generated_at.date() - last_day).days < 14))
        for count in row["counts"].values():
            validate_count(count, 25, name, hidden)
        day = last_day + dt.timedelta(days=1)
    require(day > end, f"is missing a {name} week")
PYTHON
}

validate_hidden_global_metrics_snapshot_payload() {
  local response_file="$1"

  python3 - "$response_file" <<'PY'
import json
import pathlib
import sys

response_path = pathlib.Path(sys.argv[1])
payload = json.loads(response_path.read_text())

if (
    not isinstance(payload, dict)
    or payload.get("error") != "Global metrics snapshot is not visible."
    or payload.get("code") != "GLOBAL_METRICS_NOT_VISIBLE"
    or not isinstance(payload.get("requestId"), str)
    or payload["requestId"] == ""
):
    raise SystemExit("ERROR: Unexpected hidden global metrics payload.")
PY
}

check_public_global_metrics_snapshot() {
  local url="$1"
  local origin="$2"
  local description="$3"
  local schema_version="$4"
  local response_file
  local headers_file
  local http_status
  local content_type
  local allow_origin
  local allow_credentials
  local request_id

  response_file=$(mktemp)
  headers_file=$(mktemp)
  trap 'rm -f "$response_file" "$headers_file"' RETURN

  http_status=$(curl -sS -D "$headers_file" -o "$response_file" \
    -H "Origin: ${origin}" \
    "$url" \
    -w "%{http_code}")

  content_type=$(get_header_value "$headers_file" "content-type")
  allow_origin=$(get_header_value "$headers_file" "access-control-allow-origin")
  allow_credentials=$(get_header_value "$headers_file" "access-control-allow-credentials")
  request_id=$(get_header_value "$headers_file" "x-request-id")

  if [[ "$http_status" != "200" ]]; then
    echo "ERROR: ${description} returned unexpected status ${http_status}: ${url}" >&2
    cat "$headers_file" >&2 || true
    return 1
  fi

  if [[ "$content_type" != application/json* ]]; then
    echo "ERROR: ${description} did not return JSON content: ${url}" >&2
    cat "$headers_file" >&2 || true
    return 1
  fi

  if [[ "$allow_origin" != "*" ]]; then
    echo "ERROR: ${description} did not return the expected CORS origin header: ${url}" >&2
    cat "$headers_file" >&2 || true
    return 1
  fi

  if [[ -n "$allow_credentials" ]]; then
    echo "ERROR: ${description} unexpectedly allows credentials: ${url}" >&2
    cat "$headers_file" >&2 || true
    return 1
  fi

  if [[ -z "$request_id" ]]; then
    echo "ERROR: ${description} did not return X-Request-Id: ${url}" >&2
    cat "$headers_file" >&2 || true
    return 1
  fi

  if grep -qi 'MissingAuthenticationToken' "$response_file"; then
    echo "ERROR: ${description} still points at an API Gateway tombstone route: ${url}" >&2
    return 1
  fi

  if [[ "$schema_version" == level-1-v* ]]; then
    validate_level_one_dashboard_payload "$response_file" "${schema_version#level-1-v}"
  else
    validate_global_metrics_snapshot_payload "$response_file" "$schema_version"
  fi
  echo "Public global metrics snapshot check passed: ${description} (${url})"
}

check_hidden_global_metrics_snapshot() {
  local url="$1"
  local origin="$2"
  local description="$3"
  local response_file
  local headers_file
  local http_status
  local content_type
  local allow_origin
  local allow_credentials
  local request_id

  response_file=$(mktemp)
  headers_file=$(mktemp)
  trap 'rm -f "$response_file" "$headers_file"' RETURN

  http_status=$(curl -sS -D "$headers_file" -o "$response_file" \
    -H "Origin: ${origin}" \
    "$url" \
    -w "%{http_code}")

  content_type=$(get_header_value "$headers_file" "content-type")
  allow_origin=$(get_header_value "$headers_file" "access-control-allow-origin")
  allow_credentials=$(get_header_value "$headers_file" "access-control-allow-credentials")
  request_id=$(get_header_value "$headers_file" "x-request-id")

  if [[ "$http_status" != "404" ]]; then
    echo "ERROR: ${description} returned unexpected status ${http_status}: ${url}" >&2
    cat "$headers_file" >&2 || true
    return 1
  fi

  if [[ "$content_type" != application/json* ]]; then
    echo "ERROR: ${description} did not return JSON content: ${url}" >&2
    cat "$headers_file" >&2 || true
    return 1
  fi

  if [[ "$allow_origin" != "*" ]]; then
    echo "ERROR: ${description} did not return the expected CORS origin header: ${url}" >&2
    cat "$headers_file" >&2 || true
    return 1
  fi

  if [[ -n "$allow_credentials" ]]; then
    echo "ERROR: ${description} unexpectedly allows credentials: ${url}" >&2
    cat "$headers_file" >&2 || true
    return 1
  fi

  if [[ -z "$request_id" ]]; then
    echo "ERROR: ${description} did not return X-Request-Id: ${url}" >&2
    cat "$headers_file" >&2 || true
    return 1
  fi

  if grep -qi 'MissingAuthenticationToken' "$response_file"; then
    echo "ERROR: ${description} unexpectedly behaves like a missing API Gateway route: ${url}" >&2
    return 1
  fi

  validate_hidden_global_metrics_snapshot_payload "$response_file"
  echo "Hidden global metrics snapshot check passed: ${description} (${url})"
}

check_api_route_absent() {
  local url="$1"
  local origin="$2"
  local description="$3"
  local response_file
  local headers_file
  local http_status
  local allow_origin
  local request_id

  response_file=$(mktemp)
  headers_file=$(mktemp)
  trap 'rm -f "$response_file" "$headers_file"' RETURN

  http_status=$(curl -sS -D "$headers_file" -o "$response_file" \
    -H "Origin: ${origin}" \
    "$url" \
    -w "%{http_code}")

  allow_origin=$(get_header_value "$headers_file" "access-control-allow-origin")
  request_id=$(get_header_value "$headers_file" "x-request-id")

  if [[ "$http_status" == "200" ]]; then
    echo "ERROR: ${description} unexpectedly returned 200: ${url}" >&2
    cat "$headers_file" >&2 || true
    cat "$response_file" >&2 || true
    return 1
  fi

  if grep -q 'GLOBAL_METRICS_NOT_VISIBLE' "$response_file"; then
    echo "ERROR: ${description} unexpectedly behaved like the live hidden endpoint: ${url}" >&2
    cat "$response_file" >&2 || true
    return 1
  fi

  if [[ "$http_status" != "404" ]]; then
    echo "ERROR: ${description} returned unexpected status ${http_status}: ${url}" >&2
    cat "$headers_file" >&2 || true
    cat "$response_file" >&2 || true
    return 1
  fi

  if [[ "$allow_origin" != "$origin" ]]; then
    echo "ERROR: ${description} did not return the expected CORS origin header: ${url}" >&2
    cat "$headers_file" >&2 || true
    cat "$response_file" >&2 || true
    return 1
  fi

  if [[ -z "$request_id" ]]; then
    echo "ERROR: ${description} did not return X-Request-Id: ${url}" >&2
    cat "$headers_file" >&2 || true
    cat "$response_file" >&2 || true
    return 1
  fi

  echo "Public API route absence check passed: ${description} (${url}) returned ${http_status}"
}

# GET /v1/catalog answers 302 to the immutable catalog artifact on the CDN. The
# artifact is content-addressed, so the Location target changes on every rebuild
# and only its shape can be asserted: an https URL under the `catalog/` key
# prefix the builder writes, naming a `.json` object. This is the one place the
# 3xx pass-through is proven against the real API Gateway.
check_catalog_snapshot_redirect() {
  local url="$1"
  local description="$2"
  local response_file
  local headers_file
  local http_status
  local attempt
  local location

  response_file=$(mktemp)
  headers_file=$(mktemp)
  trap 'rm -f "$response_file" "$headers_file"' RETURN

  for ((attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1)); do
    http_status=$(curl_with_dns_resolution_and_headers "$url" "$response_file" "$headers_file" || true)
    location=$(get_header_value "$headers_file" "location")

    if [[ "$http_status" == "302" && "$location" == https://*/catalog/*.json ]]; then
      echo "Public catalog redirect check passed: ${description} (${url}) -> ${location}"
      return 0
    fi

    echo "Public catalog redirect check attempt ${attempt}/${MAX_ATTEMPTS} failed for ${description}: status ${http_status}, location ${location}, url ${url}" >&2
    if [[ "$attempt" -lt "$MAX_ATTEMPTS" ]]; then
      sleep "$SLEEP_SECONDS"
    fi
  done

  echo "ERROR: Public catalog redirect check failed for ${description}: expected 302 with an https Location matching https://*/catalog/*.json, url ${url}" >&2
  cat "$headers_file" >&2 || true
  return 1
}

validate_catalog_browse_index_payload() {
  local response_file="$1"

  python3 - "$response_file" <<'PY'
import json
import pathlib
import re
import sys

payload = json.loads(pathlib.Path(sys.argv[1]).read_text())

if not isinstance(payload, dict):
    raise SystemExit(f"ERROR: browse index pointer must be a JSON object, received {payload!r}")

url = payload.get("url")
sha256 = payload.get("sha256")
generated_at = payload.get("generatedAt")
url_match = re.fullmatch(r"https://[^/]+/catalog/browse-index/([0-9a-f]{64})\.json", url) if isinstance(url, str) else None

if url_match is None:
    raise SystemExit(f"ERROR: browse index url must match https://*/catalog/browse-index/<64 hex>.json, received {url!r}")
if sha256 != url_match.group(1):
    raise SystemExit(f"ERROR: browse index sha256 {sha256!r} must equal the url hash {url_match.group(1)!r}")
if not isinstance(generated_at, str) or generated_at == "":
    raise SystemExit(f"ERROR: browse index generatedAt must be a non-empty string, received {generated_at!r}")
PY
}

# GET /v1/catalog/browse-index answers 200 with an uncached pointer to the
# content-addressed browse index on the CDN; native clients follow it.
check_catalog_browse_index() {
  local url="$1"
  local description="$2"
  local response_file
  local headers_file
  local http_status
  local attempt
  local cache_control

  response_file=$(mktemp)
  headers_file=$(mktemp)
  trap 'rm -f "$response_file" "$headers_file"' RETURN

  for ((attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1)); do
    http_status=$(curl_with_dns_resolution_and_headers "$url" "$response_file" "$headers_file" || true)
    cache_control=$(get_header_value "$headers_file" "cache-control")

    if [[ "$http_status" == "200" && "$cache_control" == "no-store" ]] && validate_catalog_browse_index_payload "$response_file"; then
      echo "Public catalog browse index check passed: ${description} (${url})"
      cat "$response_file"
      echo ""
      return 0
    fi

    echo "Public catalog browse index check attempt ${attempt}/${MAX_ATTEMPTS} failed for ${description}: status ${http_status}, cache-control ${cache_control}, url ${url}" >&2
    if [[ "$attempt" -lt "$MAX_ATTEMPTS" ]]; then
      sleep "$SLEEP_SECONDS"
    fi
  done

  echo "ERROR: Public catalog browse index check failed for ${description}: expected 200, Cache-Control no-store, and a well-formed {url, sha256, generatedAt} pointer, url ${url}" >&2
  cat "$headers_file" >&2 || true
  cat "$response_file" >&2 || true
  return 1
}

check_redirect_url() {
  local url="$1"
  local expected_status="$2"
  local expected_location="$3"
  local description="$4"
  local response_file
  local headers_file
  local http_status
  local attempt
  local location

  response_file=$(mktemp)
  headers_file=$(mktemp)
  trap 'rm -f "$response_file" "$headers_file"' RETURN

  for ((attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1)); do
    http_status=$(curl_with_dns_resolution_and_headers "$url" "$response_file" "$headers_file" || true)
    location=$(awk 'BEGIN { IGNORECASE=1 } /^Location:/ { sub(/\r$/, "", $2); print $2; exit }' "$headers_file")

    if [[ "$http_status" == "$expected_status" && "$location" == "$expected_location" ]]; then
      echo "Public redirect check passed: ${description} (${url}) -> ${location}"
      return 0
    fi

    echo "Public redirect check attempt ${attempt}/${MAX_ATTEMPTS} failed for ${description}: status ${http_status}, location ${location}, url ${url}" >&2
    if [[ "$attempt" -lt "$MAX_ATTEMPTS" ]]; then
      sleep "$SLEEP_SECONDS"
    fi
  done

  echo "ERROR: Public redirect check failed for ${description}: expected ${expected_status} + ${expected_location}, url ${url}" >&2
  cat "$headers_file" >&2 || true
  return 1
}

API_PUBLIC_BASE=$(get_stack_output "ApiPublicBase")
PUBLISHED_API_BASE=$(get_stack_output "PublishedApiBase")
AUTH_PUBLIC_BASE=$(get_stack_output "AuthPublicBase")
WEB_PUBLIC_BASE=$(get_stack_output "WebPublicBase")
WEB_PRIMARY_HOST_REDIRECT_TARGET=$(get_stack_output "WebPrimaryHostRedirectTarget")
APEX_REDIRECT_TARGET=$(get_stack_output "ApexRedirectCustomDomainTarget")
GLOBAL_METRICS_VISIBLE=$(get_stack_output "GlobalMetricsVisible")
BASE_DOMAIN=$(get_stack_parameter "domainName")

if [[ -z "$API_PUBLIC_BASE" || "$API_PUBLIC_BASE" == "None" ]]; then
  echo "ERROR: ApiPublicBase output not found. Deploy the CDK stack first." >&2
  exit 1
fi

if [[ -z "$PUBLISHED_API_BASE" || "$PUBLISHED_API_BASE" == "None" ]]; then
  echo "ERROR: PublishedApiBase output not found. Deploy the CDK stack first." >&2
  exit 1
fi

if [[ -z "$WEB_PUBLIC_BASE" || "$WEB_PUBLIC_BASE" == "None" ]]; then
  echo "ERROR: WebPublicBase output not found. Deploy the CDK stack first." >&2
  exit 1
fi

if [[ -z "$AUTH_PUBLIC_BASE" || "$AUTH_PUBLIC_BASE" == "None" ]]; then
  echo "ERROR: AuthPublicBase output not found. Deploy the CDK stack first." >&2
  exit 1
fi

# This script runs on every deploy: before the cutover that retires
# app.<domain>, on the deploy that performs it, and on a rollback. The host the
# app is served from and the host the apex points at both move with that switch,
# so both expectations are derived from the stack output the switch itself
# produces rather than pinned to a hostname. A pinned expectation is what made
# the cutover deploy fail its own verification: the retired host answered 308
# while the check still demanded 200.
if [[ -n "$WEB_PRIMARY_HOST_REDIRECT_TARGET" && "$WEB_PRIMARY_HOST_REDIRECT_TARGET" != "None" ]]; then
  APP_PUBLIC_BASE="https://${WEB_PRIMARY_HOST_REDIRECT_TARGET}"
else
  APP_PUBLIC_BASE="$WEB_PUBLIC_BASE"
fi

WORKSPACES_URL="${API_PUBLIC_BASE%/}/workspaces"
ME_URL="${API_PUBLIC_BASE%/}/me"
GLOBAL_SNAPSHOT_URL="${PUBLISHED_API_BASE%/}/global/snapshot"
LEVEL_ONE_DASHBOARD_URL="${PUBLISHED_API_BASE%/}/global/level-1-dashboard"
LEVEL_ONE_DASHBOARD_V2_URL="${LEVEL_ONE_DASHBOARD_URL}?schemaVersion=2"
LEVEL_ONE_DASHBOARD_V3_URL="${LEVEL_ONE_DASHBOARD_URL}?schemaVersion=3"
ADMIN_FIRST_LAUNCH_SNAPSHOT_URL="${PUBLISHED_API_BASE%/}/admin/reports/first-launch-snapshot"
LEGACY_GLOBAL_SNAPSHOT_URL="${API_PUBLIC_BASE%/}/public/global/snapshot"
CATALOG_SNAPSHOT_URL="${API_PUBLIC_BASE%/}/catalog"
CATALOG_BROWSE_INDEX_URL="${API_PUBLIC_BASE%/}/catalog/browse-index"

check_url "${API_PUBLIC_BASE}/health" "200" "public API health"
check_url "${AUTH_PUBLIC_BASE}/health" "200" "public auth health"
check_url "${API_PUBLIC_BASE}/auth/health" "404" "legacy public auth tombstone"
check_api_json_endpoint "$ME_URL" "$WEB_PUBLIC_BASE" "public API session endpoint"
check_api_json_endpoint "$WORKSPACES_URL" "$WEB_PUBLIC_BASE" "public API workspaces endpoint"
check_api_preflight "$WORKSPACES_URL" "$WEB_PUBLIC_BASE" "GET" "content-type" "public API workspaces endpoint"
check_public_global_metrics_snapshot_preflight "$GLOBAL_SNAPSHOT_URL" "$WEB_PUBLIC_BASE" "public global metrics snapshot endpoint"
check_public_global_metrics_snapshot_preflight "$LEVEL_ONE_DASHBOARD_URL" "$WEB_PUBLIC_BASE" "public Level 1 dashboard endpoint"
check_public_global_metrics_snapshot_preflight "$LEVEL_ONE_DASHBOARD_V2_URL" "$WEB_PUBLIC_BASE" "public Level 1 dashboard v2 endpoint"
check_public_global_metrics_snapshot_preflight "$LEVEL_ONE_DASHBOARD_V3_URL" "$WEB_PUBLIC_BASE" "public Level 1 dashboard v3 endpoint"

if [[ "$GLOBAL_METRICS_VISIBLE" == "true" ]]; then
  check_public_global_metrics_snapshot \
    "$GLOBAL_SNAPSHOT_URL" \
    "$WEB_PUBLIC_BASE" \
    "public global metrics snapshot endpoint" \
    "2"
  check_public_global_metrics_snapshot \
    "${GLOBAL_SNAPSHOT_URL}?schemaVersion=3" \
    "$WEB_PUBLIC_BASE" \
    "public global metrics v3 snapshot endpoint" \
    "3"
  check_public_global_metrics_snapshot \
    "$LEVEL_ONE_DASHBOARD_URL" \
    "$WEB_PUBLIC_BASE" \
    "public Level 1 dashboard endpoint" \
    "level-1-v1"
  check_public_global_metrics_snapshot \
    "$LEVEL_ONE_DASHBOARD_V2_URL" \
    "$WEB_PUBLIC_BASE" \
    "public Level 1 dashboard v2 endpoint" \
    "level-1-v2"
  check_public_global_metrics_snapshot \
    "$LEVEL_ONE_DASHBOARD_V3_URL" \
    "$WEB_PUBLIC_BASE" \
    "public Level 1 dashboard v3 endpoint" \
    "level-1-v3"
  check_url "${LEVEL_ONE_DASHBOARD_URL}?schemaVersion=1" "400" "unsupported Level 1 dashboard schema version"
  check_url "${LEVEL_ONE_DASHBOARD_URL}?schemaVersion=4" "400" "unsupported Level 1 dashboard schema version"
  check_url "${LEVEL_ONE_DASHBOARD_V2_URL}&schemaVersion=2" "400" "duplicate Level 1 dashboard schema version"
  check_url "${LEVEL_ONE_DASHBOARD_V2_URL}&period=day" "400" "unsupported Level 1 dashboard filter"
  check_url "${LEVEL_ONE_DASHBOARD_V3_URL}&schemaVersion=3" "400" "duplicate Level 1 dashboard v3 schema version"
  check_url "${LEVEL_ONE_DASHBOARD_V3_URL}&period=day" "400" "unsupported Level 1 dashboard v3 filter"
  check_url "${GLOBAL_SNAPSHOT_URL}?schemaVersion=invalid" "400" "invalid global metrics schema version"
else
  check_hidden_global_metrics_snapshot \
    "$GLOBAL_SNAPSHOT_URL" \
    "$WEB_PUBLIC_BASE" \
    "hidden global metrics snapshot endpoint"
  check_hidden_global_metrics_snapshot \
    "${GLOBAL_SNAPSHOT_URL}?schemaVersion=3" \
    "$WEB_PUBLIC_BASE" \
    "hidden global metrics v3 snapshot endpoint"
  check_hidden_global_metrics_snapshot \
    "$LEVEL_ONE_DASHBOARD_URL" \
    "$WEB_PUBLIC_BASE" \
    "hidden Level 1 dashboard endpoint"
  check_hidden_global_metrics_snapshot \
    "$LEVEL_ONE_DASHBOARD_V2_URL" \
    "$WEB_PUBLIC_BASE" \
    "hidden Level 1 dashboard v2 endpoint"
  check_hidden_global_metrics_snapshot \
    "$LEVEL_ONE_DASHBOARD_V3_URL" \
    "$WEB_PUBLIC_BASE" \
    "hidden Level 1 dashboard v3 endpoint"
fi

admin_snapshot_status=$(curl -sS -o /dev/null -w '%{http_code}' "$ADMIN_FIRST_LAUNCH_SNAPSHOT_URL")
if [[ "$admin_snapshot_status" != "401" ]]; then
  echo "ERROR: Private Admin First launch snapshot returned ${admin_snapshot_status} without credentials." >&2
  exit 1
fi
echo "Private Admin First launch snapshot rejected unauthenticated access."

check_api_route_absent "$LEGACY_GLOBAL_SNAPSHOT_URL" "$WEB_PUBLIC_BASE" "legacy public global metrics snapshot endpoint"
check_catalog_snapshot_redirect "$CATALOG_SNAPSHOT_URL" "public catalog snapshot endpoint"
check_catalog_browse_index "$CATALOG_BROWSE_INDEX_URL" "public catalog browse index endpoint"

if [[ "$SKIP_STATIC_SITES" != "true" ]]; then
  check_url "${APP_PUBLIC_BASE}" "200" "public web root"
  if [[ "$APP_PUBLIC_BASE" != "$WEB_PUBLIC_BASE" ]]; then
    check_redirect_url "${WEB_PUBLIC_BASE}" "308" "${APP_PUBLIC_BASE}/" "retired primary web host redirect"
  fi
  ADMIN_PUBLIC_BASE=$(get_stack_output "AdminPublicBase")

  if [[ -z "$ADMIN_PUBLIC_BASE" || "$ADMIN_PUBLIC_BASE" == "None" ]]; then
    echo "ERROR: AdminPublicBase output not found. The supported admin public URL must be configured before release." >&2
    exit 1
  else
    check_api_json_endpoint "$ME_URL" "$ADMIN_PUBLIC_BASE" "public API session endpoint from admin origin"
    check_api_preflight "$WORKSPACES_URL" "$ADMIN_PUBLIC_BASE" "GET" "content-type" "public API workspaces endpoint from admin origin"
    check_public_global_metrics_snapshot_preflight "$GLOBAL_SNAPSHOT_URL" "$ADMIN_PUBLIC_BASE" "public global metrics snapshot endpoint from admin origin"
    check_url "${ADMIN_PUBLIC_BASE}" "200" "public admin root"
  fi
fi

if [[ -n "$APEX_REDIRECT_TARGET" && "$APEX_REDIRECT_TARGET" != "None" && -n "$BASE_DOMAIN" && "$BASE_DOMAIN" != "None" ]]; then
  # Mirrors web.ts: the apex points at the retirement target when there is one and at
  # app.<base domain> otherwise - not at WebPublicBase, which is the CloudFront name when the
  # stack serves no primary web certificate while the apex still redirects to app.<base domain>.
  if [[ -n "$WEB_PRIMARY_HOST_REDIRECT_TARGET" && "$WEB_PRIMARY_HOST_REDIRECT_TARGET" != "None" ]]; then
    APEX_EXPECTED_LOCATION="https://${WEB_PRIMARY_HOST_REDIRECT_TARGET}/"
  else
    APEX_EXPECTED_LOCATION="https://app.${BASE_DOMAIN}/"
  fi
  check_redirect_url "https://${BASE_DOMAIN}" "308" "${APEX_EXPECTED_LOCATION}" "public apex redirect"
fi
