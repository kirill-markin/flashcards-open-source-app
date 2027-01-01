# Resend delivery monitoring

Export `RESEND_ADMIN_API_KEY` in the operator process only. From the repository root, run a read-only check with Python 3.9+ on macOS or Linux.

```sh
python3 scripts/monitor-resend.py --domain nibomo.com --domain mail.nibomo.com
```

The check compares the combined sending domains and the whole account against the same thresholds. It divides each event count by sent messages over the rolling 28 days ending now in UTC. This is our early warning proxy. Resend may use a different window or calculation for enforcement.

| Metric | Warning | Critical |
| --- | ---: | ---: |
| Bounces | 3% | 4% |
| Complaints | 0.06% | 0.08% |

To enable notifications, set `AWS_PROFILE` and `SNS_TOPIC_ARN` for the existing alert topic and run with the AWS CLI installed.

```sh
python3 scripts/monitor-resend.py --domain nibomo.com --domain mail.nibomo.com \
  --notify --topic-arn "$SNS_TOPIC_ARN" --state-file "$HOME/.local/state/nibomo/resend.json"
```

Use a dedicated state file per account, domain set and topic. One SNS message covers all new or changed severities. Unchanged alerts stay silent. A successful check clears obsolete severities before publication, including metrics that are healthy or have no traffic. New severities are recorded only after SNS confirms publication. Failed checks and failed publishes exit nonzero.
