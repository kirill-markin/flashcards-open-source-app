# The self-hosted .env is a single-line literal subset of Compose's dotenv syntax.
function fail(message) {
  print ".env: " message > "/dev/stderr"
  failed = 1
  exit 2
}

function dotenv_value(value, key, quote, tail, pattern) {
  sub(/^[ \t]+/, "", value)
  if (value ~ /^[[:space:]]/ || value ~ unicode_space)
    fail("unsupported whitespace before value on line " NR "; use spaces or tabs after =.")
  sub(/[[:space:]]+$/, "", value)
  quote = substr(value, 1, 1)
  if (quote == single_quote || quote == "\"") {
    tail = substr(value, 2)
    pattern = "^([^" quote "\\\\]|\\\\.)*" quote
    if (!match(tail, pattern) || substr(tail, RLENGTH + 1) !~ /^[[:space:]]*(#.*)?$/)
      fail("invalid quoted value on line " NR ".")
    value = substr(tail, 1, RLENGTH - 1)
  } else {
    sub(/ +#.*$/, "", value)
    sub(/[[:space:]]+$/, "", value)
  }
  if (quote != single_quote && index(value, "$") > 0)
    fail("single-quote " key " to keep dollar signs literal.")
  if (quote == "\"" && index(value, "\\") > 0)
    fail("single-quote " key " to keep backslashes literal.")
  if (quote == single_quote)
    gsub("\\\\" single_quote, single_quote, value)
  return value
}

BEGIN {
  single_quote = sprintf("%c", 39)
  # Non-ASCII Unicode White_Space in UTF-8. Quote recognition must not depend on the awk locale.
  unicode_space = "^(\302\205|\302\240|\341\232\200|" \
    "\342\200\200|\342\200\201|\342\200\202|\342\200\203|\342\200\204|\342\200\205|" \
    "\342\200\206|\342\200\207|\342\200\210|\342\200\211|\342\200\212|" \
    "\342\200\250|\342\200\251|\342\200\257|\342\201\237|\343\200\200)"
}

/^[[:space:]]*(#|$)/ { next }
{
  line = $0
  sub(/\r$/, "", line)
  if (line !~ /^[A-Z][A-Z0-9_]*=/) fail("expected KEY=VALUE on line " NR ".")
  key = substr(line, 1, index(line, "=") - 1)
  if (key in settings) fail("duplicate setting " key " on line " NR ".")
  settings[key] = dotenv_value(substr(line, length(key) + 2), key)
}

function check_mailbox(mailbox, port, project) {
  mailbox = ("NIBOMO_DEV_MAILBOX" in settings) ? settings["NIBOMO_DEV_MAILBOX"] : ""
  if (mailbox != "" && mailbox != "true" && mailbox != "false")
    fail("NIBOMO_DEV_MAILBOX must be true or false.")
  if ("NIBOMO_DEVMAIL_UI_PORT" in settings) {
    port = settings["NIBOMO_DEVMAIL_UI_PORT"]
    if (mailbox != "true") fail("NIBOMO_DEVMAIL_UI_PORT needs NIBOMO_DEV_MAILBOX=true.")
    if (port !~ /^[1-9][0-9]{0,4}$/ || port + 0 > 65535)
      fail("NIBOMO_DEVMAIL_UI_PORT must be a TCP port from 1 to 65535.")
  }
  if (mailbox == "true") {
    project = settings["NIBOMO_COMPOSE_PROJECT"]
    if (project == "" || project == "nibomo" || project == "nibomo-selfhost")
      fail("NIBOMO_DEV_MAILBOX=true needs its own NIBOMO_COMPOSE_PROJECT.")
    if (settings["SMTP_URL"] != "smtp://mailpit:1025/?requireTLS=false")
      fail("NIBOMO_DEV_MAILBOX=true needs SMTP_URL=smtp://mailpit:1025/?requireTLS=false (no login or extra parameters).")
    if (settings["NIBOMO_GATEWAY_BIND"] != "127.0.0.1")
      fail("NIBOMO_DEV_MAILBOX=true needs NIBOMO_GATEWAY_BIND=127.0.0.1.")
  }
}

END {
  if (failed) exit 2
  check_mailbox()
}
