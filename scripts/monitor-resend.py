#!/usr/bin/env python3
import argparse
from collections import Counter
from datetime import datetime, timedelta, timezone
import fcntl
from http.client import HTTPException, HTTPSConnection
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlencode


# Warning and critical thresholds in basis points.
LIMITS = {"bounced": (300, 400), "complained": (6, 8)}
LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
DOMAIN = re.compile(rf"{LABEL}(?:\.{LABEL})+")


def parse_json(raw: str, source: str) -> object:
    try:
        return json.loads(raw)
    except json.JSONDecodeError as error:
        raise ValueError(f"Invalid JSON from {source}: {error}") from error


def fetch_metrics(start: str, end: str) -> object:
    key = os.environ.get("RESEND_ADMIN_API_KEY", "")
    if not key or not key.isascii() or not key.isprintable() or " " in key:
        raise ValueError("Set RESEND_ADMIN_API_KEY to a valid local admin key")
    query = urlencode({
        "start_date": start, "end_date": end, "dimensions": "domain",
        "metrics": "sent,bounced,complained,bounce_rate,complaint_rate",
    })
    headers = {"Authorization": f"Bearer {key}", "User-Agent": "Nibomo-Resend-Monitor/1.0"}
    for attempt in range(1, 4):
        connection = HTTPSConnection("api.resend.com", timeout=15)
        try:
            connection.request("GET", f"/emails/metrics?{query}", headers=headers)
            response = connection.getresponse()
            if response.status == 200:
                return parse_json(response.read().decode(), "Resend /emails/metrics")
            reason = f"HTTP {response.status}"
            if response.status not in (408, 429) and response.status < 500:
                break
        except (HTTPException, OSError) as error:
            reason = type(error).__name__
        finally:
            connection.close()
        if attempt < 3:
            print(json.dumps({"resendMetricsRetry": attempt, "reason": reason}), file=sys.stderr)
            time.sleep(attempt)
    raise RuntimeError(f"Resend GET /emails/metrics failed for {start} to {end}: {reason}")


def counts(row: object, label: str) -> Counter[str]:
    if not isinstance(row, dict):
        raise ValueError(f"Expected an object at {label}")
    result = Counter()
    for field in ("sent", *LIMITS):
        value = row.get(field)
        if type(value) is not int or value < 0:
            raise ValueError(f"Expected a nonnegative integer at {label}.{field}")
        result[field] = value
    if any(result[field] > result["sent"] for field in LIMITS):
        raise ValueError(f"Event count exceeds sent at {label}")
    for field in ("bounce_rate", "complaint_rate"):
        rate = row.get(field)
        if type(rate) not in (int, float) or not 0 <= rate <= 100:
            raise ValueError(f"Expected a percentage at {label}.{field}")
    return result


def aggregate(payload: object, domains: set[str]) -> dict[str, Counter[str]]:
    if not isinstance(payload, dict) or not isinstance(payload.get("data"), list):
        raise ValueError("Expected a Resend metrics object with a data array")
    account = counts(payload.get("totals"), "totals")
    nibomo, combined = Counter(), Counter()
    seen = set()
    for index, row in enumerate(payload["data"]):
        values = counts(row, f"data[{index}]")
        name = row.get("domain_name")
        if not isinstance(name, str) or not DOMAIN.fullmatch(name.lower()) or name.lower() in seen:
            raise ValueError(f"Invalid or duplicate domain_name at data[{index}]")
        seen.add(name.lower())
        combined.update(values)
        if name.lower() in domains:
            nibomo.update(values)
    if any(combined[field] != account[field] for field in account):
        raise ValueError("Resend domain counts do not add up to account totals")
    return {"Nibomo": nibomo, "Account": account}


def check(domains: set[str]) -> tuple[str, dict[str, str]]:
    now = datetime.now(timezone.utc)
    start, end = [(now - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ") for days in (28, 0)]
    samples = aggregate(fetch_metrics(start, end), domains)
    lines = [f"Resend {start} to {end}", f"Nibomo domains: {', '.join(sorted(domains))}"]
    alerts = {}
    for scope, sample in samples.items():
        sent = sample["sent"]
        lines.append(f"{scope}: {sent} sent")
        for field, (warning, critical) in LIMITS.items():
            events = sample[field]
            if not sent:
                lines.append(f"  0 {field} (no traffic)")
                continue
            severity = "healthy"
            if events * 10000 >= critical * sent:
                severity = "critical"
            elif events * 10000 >= warning * sent:
                severity = "warning"
            if severity != "healthy":
                alerts[f"{scope}.{field}"] = severity
            lines.append(f"  {events} {field} ({events / sent:.4%}) {severity}")
    return "\n".join(lines), alerts


def publish(topic: str, message: str) -> None:
    env = os.environ.copy()
    del env["RESEND_ADMIN_API_KEY"]
    env.update(AWS_PAGER="", AWS_RETRY_MODE="standard", AWS_MAX_ATTEMPTS="3")
    result = subprocess.run([
        "aws", "sns", "publish", "--profile", env["AWS_PROFILE"], "--region", topic.split(":")[3],
        "--topic-arn", topic, "--subject", "Nibomo Resend delivery alert", "--message", message,
        "--output", "json",
    ], env=env, capture_output=True, text=True, timeout=60)
    if result.returncode:
        code = re.search(r"An error occurred \(([\w.-]+)\)", result.stderr)
        reason = code[1] if code else f"exit {result.returncode}"
        raise RuntimeError(f"aws sns publish failed ({reason}), check AWS_PROFILE and topic permissions")
    receipt = parse_json(result.stdout, "aws sns publish")
    message_id = receipt.get("MessageId") if isinstance(receipt, dict) else None
    if not isinstance(message_id, str) or not message_id.strip():
        raise RuntimeError("aws sns publish returned no MessageId")


def notify(path: Path, topic: str, domains: set[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.with_name(path.name + ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        previous = parse_json(path.read_text(), str(path)) if path.exists() else {}
        keys = {f"{scope}.{field}" for scope in ("Nibomo", "Account") for field in LIMITS}
        if not isinstance(previous, dict) or any(
            key not in keys or value not in ("warning", "critical") for key, value in previous.items()
        ):
            raise ValueError(f"Invalid alert state in {path}")
        message, alerts = check(domains)
        print(message, flush=True)
        if alerts == previous:
            return
        unchanged = {key: value for key, value in alerts.items() if previous.get(key) == value}
        with tempfile.TemporaryDirectory(dir=path.parent) as directory:
            pending = Path(directory) / "state.json"
            if unchanged != previous:
                pending.write_text(json.dumps(unchanged))
                pending.replace(path)
            if alerts != unchanged:
                pending.write_text(json.dumps(alerts))
                publish(topic, message)
                pending.replace(path)
                print("Published SNS alert")


def main() -> None:
    parser = argparse.ArgumentParser(
        allow_abbrev=False, description="Check rolling 28-day Resend metrics. Dry run by default."
    )
    parser.add_argument("--domain", action="append", required=True, help="Nibomo sending domain (repeatable)")
    parser.add_argument("--notify", action="store_true", help="Publish new or changed alerts via AWS_PROFILE")
    parser.add_argument("--topic-arn", help="SNS topic ARN for --notify")
    parser.add_argument("--state-file", type=Path, help="Local alert state for --notify")
    args = parser.parse_args()
    domains = {name.lower() for name in args.domain}
    if any(not DOMAIN.fullmatch(name) for name in domains):
        parser.error("provide each domain as a separate --domain hostname")
    if args.notify:
        if not args.state_file or not os.environ.get("AWS_PROFILE", "").strip():
            parser.error("--notify requires --state-file and AWS_PROFILE")
        if not re.fullmatch(r"arn:aws[\w-]*:sns:[a-z0-9-]+:\d{12}:[\w-]+", args.topic_arn or ""):
            parser.error("--notify requires --topic-arn for a standard SNS topic")
        notify(args.state_file, args.topic_arn, domains)
    else:
        if args.topic_arn or args.state_file:
            parser.error("--topic-arn and --state-file require --notify")
        message, _ = check(domains)
        print(message)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
        sys.exit(f"Resend monitor: {error}")
