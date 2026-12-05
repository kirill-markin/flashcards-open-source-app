COMPOSE_FILE=infra/docker/compose.yml

up:
	docker compose -f $(COMPOSE_FILE) up -d --build

db-up:
	docker compose -f $(COMPOSE_FILE) up -d postgres migrate

down:
	docker compose -f $(COMPOSE_FILE) down

db-down:
	docker compose -f $(COMPOSE_FILE) down

dev:
	docker compose -f $(COMPOSE_FILE) up --build

build:
	npm ci --prefix apps/auth
	npm run build --prefix apps/auth
	npm ci --prefix apps/backend
	npm run build --prefix apps/backend
	npm ci --prefix apps/web
	npm run build --prefix apps/web
	npm ci --prefix apps/admin
	npm run build --prefix apps/admin
	npm ci --prefix infra/aws
	npm run build --prefix infra/aws

lint:
	npm run build --prefix apps/auth
	npm run lint --prefix apps/backend
	npm run build --prefix apps/web
	npm run build --prefix apps/admin
	npm run build --prefix infra/aws

migrate:
	bash scripts/deploy/migrate.sh

migrate-aws:
	bash scripts/deploy/migrate-aws.sh

check-api-health:
	bash scripts/checks/check-api-health.sh

check-public-endpoints:
	bash scripts/checks/check-public-endpoints.sh

auth-dev:
	cd apps/auth && node --env-file=../../.env ./node_modules/tsx/dist/cli.mjs watch src/index.ts

backend-dev:
	npm run dev --prefix apps/backend

web-dev:
	cd apps/web && node --env-file=../../.env ./node_modules/vite/bin/vite.js

admin-dev:
	cd apps/admin && node --env-file=../../.env ./node_modules/vite/bin/vite.js

local-admin:
	bash scripts/local/admin-prod-readonly.sh

local-app:
	bash scripts/local/app.sh

# --- Standalone self-hosting (docs/self-hosting.md; not the AWS deployment) -----------------------
# Checkout mode (default): infra/selfhost/.env and secrets/, Compose project nibomo-selfhost.
# Instance mode: INSTANCE=/abs/dir on the make command line (an INSTANCE environment variable is
#   refused). The .env and secrets/ live there and every Docker call goes through
#   infra/selfhost/compose.sh, which holds the binding guards; works from any directory:
#   make -f <checkout>/Makefile selfhost-help INSTANCE=/opt/docker/containers/nibomo
# SELFHOST_SMOKE=1: the disposable CI smoke project, run from the repository root.
SELFHOST_CHECKOUT := $(patsubst %/,%,$(dir $(abspath $(lastword $(MAKEFILE_LIST)))))
SELFHOST_TARGETS := selfhost-help selfhost-setup selfhost-check selfhost-up selfhost-status selfhost-logs \
	selfhost-down selfhost-smoke
.PHONY: $(SELFHOST_TARGETS)

ifeq ($(SELFHOST_SMOKE),1)
SELFHOST_DIR = infra/selfhost
else
SELFHOST_DIR = $(SELFHOST_CHECKOUT)/infra/selfhost
endif
SELFHOST_COMPOSE = --project-name $(SELFHOST_PROJECT) --env-file $(SELFHOST_DIR)/env.example -f $(SELFHOST_DIR)/compose.yml
# Shell settings Compose would prefer over the .env.
SELFHOST_UNSET = -u COMPOSE_PROFILES -u COMPOSE_FILE -u COMPOSE_PROJECT_NAME -u NIBOMO_INSTANCE_DIR \
	-u NIBOMO_GATEWAY_BIND -u NIBOMO_GATEWAY_HTTP_PORT -u NIBOMO_GATEWAY_PORT

ifeq ($(SELFHOST_SMOKE),1)
override SELFHOST_PROJECT := nibomo-selfhost-smoke
SELFHOST_COMPOSE += -f $(SELFHOST_DIR)/compose.smoke.yml
SELFHOST_COMMAND = env $(SELFHOST_UNSET) -u OPENAI_BASE_URL -u OPENAI_MODEL -u NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES \
	-u PUBLIC_SITE_BASE_URL \
	NIBOMO_BASE_DOMAIN=nibomo.localhost SMTP_URL='smtp://mailpit:1025/?requireTLS=false' \
	SMTP_FROM=smoke@nibomo.internal LOCAL_AUTH_ALLOWED_EMAILS= LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS=smoke.nibomo.internal \
	ADMIN_EMAILS= OPENAI_API_KEY= AUTH_IDENTITY_PROVIDER=local
else
override SELFHOST_PROJECT := nibomo-selfhost
SELFHOST_COMPOSE += --env-file $(SELFHOST_DIR)/.env
SELFHOST_COMMAND = env $(SELFHOST_UNSET) -u NIBOMO_BASE_DOMAIN -u SMTP_URL -u SMTP_FROM -u LOCAL_AUTH_ALLOWED_EMAILS \
	-u LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS -u ADMIN_EMAILS -u AUTH_IDENTITY_PROVIDER -u OPENAI_API_KEY \
	-u OPENAI_BASE_URL -u OPENAI_MODEL -u NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES -u PUBLIC_SITE_BASE_URL
endif

ifeq ($(origin INSTANCE),command line)
SELFHOST_MODE := instance
else ifeq ($(origin INSTANCE),undefined)
SELFHOST_MODE := checkout
else
SELFHOST_MODE := refused
endif

# Values reach the recipes as environment variables, never spliced into shell text.
$(SELFHOST_TARGETS): export SELFHOST_INSTANCE := $(INSTANCE)
$(SELFHOST_TARGETS): export SELFHOST_MODE := $(SELFHOST_MODE)
$(SELFHOST_TARGETS): export SELFHOST_SMOKE_MODE := $(SELFHOST_SMOKE)
$(SELFHOST_TARGETS): export SELFHOST_CHECKOUT := $(SELFHOST_CHECKOUT)
$(SELFHOST_TARGETS): export SELFHOST_SERVICES := $(SERVICES)
$(SELFHOST_TARGETS): export SELFHOST_FOLLOW := $(FOLLOW)
$(SELFHOST_TARGETS): export SELFHOST_DOWN := $(SELFHOST_DOWN_ARGS)

# Sets I (instance directory; empty in checkout mode) and S (this checkout's infra/selfhost).
SELFHOST_GUARD = fail() { echo "ERROR: $$*" >&2; exit 2; }; \
	S="$$SELFHOST_CHECKOUT/infra/selfhost"; I=; \
	case "$$SELFHOST_MODE" in \
	  refused) fail "INSTANCE must be passed on the make command line (INSTANCE=/abs/dir), not from the environment";; \
	  instance) \
	    case "$$SELFHOST_INSTANCE" in /*) ;; *) fail "INSTANCE must be an absolute path";; esac; \
	    case "$$SELFHOST_INSTANCE" in *[!A-Za-z0-9/._-]* | *..* | *//*) fail "INSTANCE must use only letters, digits, / . _ - (no .., no //)";; esac; \
	    [ "$$SELFHOST_SMOKE_MODE" != 1 ] || fail "SELFHOST_SMOKE=1 runs in checkout mode; drop INSTANCE"; \
	    I="$${SELFHOST_INSTANCE%/}";; \
	esac
SELFHOST_LOGS_ARGS = if printf '%s' "$$SELFHOST_SERVICES" | grep -q '[^a-z0-9 _-]'; then fail "SERVICES must be service names separated by spaces"; fi; \
	case "$$SELFHOST_FOLLOW" in "" | 0) f="";; 1) f="-f";; *) fail "FOLLOW must be 1 or empty";; esac
# Checkout mode shares the project name nibomo-selfhost with a default instance (compose.sh): refuse
# to change a project whose containers Compose created with another env file (an instance .env).
SELFHOST_OWNED = if [ "$$SELFHOST_SMOKE_MODE" != 1 ]; then \
	  owners="$$($(SELFHOST_COMMAND) docker ps -a --filter label=com.docker.compose.project=$(SELFHOST_PROJECT) \
	    --format '{{.Label "com.docker.compose.project.environment_file"}}')" || exit 1; \
	  here="$$(cd "$$S" && pwd -P)"; \
	  for o in $$owners; do [ "$$o" = "$$S/env.example,$$S/.env" ] || [ "$$o" = "$$here/env.example,$$here/.env" ] || \
	    fail "project $(SELFHOST_PROJECT) was created with env file $$o, not this checkout; use make ... INSTANCE=<dir> for it"; done; fi
# Checkout mode: the worker's `ai` profile follows the validated .env (setup.sh --profiles).
SELFHOST_PROFILES = if [ "$$SELFHOST_SMOKE_MODE" = 1 ]; then p=; else p="$$(sh "$$S/setup.sh" --profiles)" || exit 1; fi

selfhost-help:
	@echo "Standalone self-hosting (docs/self-hosting.md)."
	@echo "Mode: $(SELFHOST_MODE)  $(if $(filter instance,$(SELFHOST_MODE)),$(INSTANCE),$(SELFHOST_DIR))"
	@echo ""
	@echo "  selfhost-setup   create .env and secrets/ if missing (never overwrites)"
	@echo "  selfhost-check   validate .env (setup.sh --check; no Docker)"
	@echo "  selfhost-up      selfhost-check, then build and start the stack and wait for health"
	@echo "  selfhost-status  docker compose ps"
	@echo "  selfhost-logs    docker compose logs --tail=200 [SERVICES='auth backend'] [FOLLOW=1]"
	@echo "  selfhost-down    stop and remove containers (checkout mode: SELFHOST_DOWN_ARGS=-v also drops data)"
	@echo "  selfhost-smoke   SELFHOST_SMOKE=1 only: the local HTTPS smoke test"
	@echo ""
	@echo "Instance mode: add INSTANCE=/abs/dir on the command line; Docker runs through compose.sh."

selfhost-setup:
	@$(SELFHOST_GUARD); \
	if [ -z "$$I" ]; then set -x; sh "$$S/setup.sh"; exit; fi; \
	case "$$SELFHOST_CHECKOUT" in *[!A-Za-z0-9/._-]*) fail "checkout path $$SELFHOST_CHECKOUT has characters outside A-Z a-z 0-9 / . _ -";; esac; \
	if [ -e "$$I/.env" ] && ! grep -q '^NIBOMO_INSTANCE_ID=' "$$I/.env"; then \
	  fail "$$I/.env lacks NIBOMO_INSTANCE_ID and this target never edits an existing .env (docs/self-hosting.md)"; fi; \
	set -x; sh "$$S/setup.sh" "$$I" || exit 1; { set +x; } 2>/dev/null; \
	t="$$I/Makefile"; \
	if [ -e "$$t" ] || [ -L "$$t" ]; then echo "Kept existing $$t"; exit 0; fi; \
	tmp="$$(mktemp "$$I/.Makefile.XXXXXX")" || exit 1; \
	if ! sed -e "s#@INSTANCE@#$$I#g" -e "s#@SOURCE_MAKEFILE@#$$SELFHOST_CHECKOUT/Makefile#g" \
	  "$$S/Makefile.deployment" > "$$tmp" || ! chmod 0644 "$$tmp"; then rm -f "$$tmp"; exit 1; fi; \
	if ln "$$tmp" "$$t" 2>/dev/null; then echo "Created $$t (run make selfhost-help there)"; \
	elif [ -e "$$t" ]; then echo "Kept existing $$t"; \
	else rm -f "$$tmp"; fail "could not create $$t"; fi; \
	rm -f "$$tmp"

selfhost-check:
	@$(SELFHOST_GUARD); set -x; sh "$$S/setup.sh" --check $${I:+"$$I"}

selfhost-up:
	@$(SELFHOST_GUARD); \
	if [ -n "$$I" ]; then set -x; sh "$$S/setup.sh" --check "$$I" && \
	  bash "$$S/compose.sh" "$$I" up -d --build --wait --wait-timeout 180; exit; fi; \
	if [ "$$SELFHOST_SMOKE_MODE" != 1 ]; then sh "$$S/setup.sh" --check || exit 1; fi; \
	$(SELFHOST_PROFILES); $(SELFHOST_OWNED); \
	if [ -z "$$p" ] && [ "$$SELFHOST_SMOKE_MODE" != 1 ]; then $(SELFHOST_COMMAND) COMPOSE_PROFILES=ai docker compose $(SELFHOST_COMPOSE) rm --stop --force worker || exit 1; fi; \
	set -x; $(SELFHOST_COMMAND) COMPOSE_PROFILES="$$p" docker compose $(SELFHOST_COMPOSE) up --build --wait --wait-timeout 180

selfhost-status:
	@$(SELFHOST_GUARD); \
	if [ -n "$$I" ]; then set -x; bash "$$S/compose.sh" "$$I" ps; exit; fi; \
	set -x; $(SELFHOST_COMMAND) COMPOSE_PROFILES=ai docker compose $(SELFHOST_COMPOSE) ps

selfhost-logs:
	@$(SELFHOST_GUARD); $(SELFHOST_LOGS_ARGS); \
	if [ -n "$$I" ]; then set -x; bash "$$S/compose.sh" "$$I" logs --tail=200 $$f $$SELFHOST_SERVICES; exit; fi; \
	set -x; $(SELFHOST_COMMAND) COMPOSE_PROFILES=ai docker compose $(SELFHOST_COMPOSE) logs --tail=200 $$f $$SELFHOST_SERVICES

selfhost-down:
	@$(SELFHOST_GUARD); \
	case "$$SELFHOST_DOWN" in "" | -v) ;; *) fail "SELFHOST_DOWN_ARGS must be empty or -v";; esac; \
	if [ -n "$$I" ]; then \
	  [ -z "$$SELFHOST_DOWN" ] || fail "instance mode never removes volumes; back them up and remove them explicitly"; \
	  set -x; bash "$$S/compose.sh" "$$I" down; exit; fi; \
	$(SELFHOST_OWNED); \
	set -x; $(SELFHOST_COMMAND) COMPOSE_PROFILES=ai docker compose $(SELFHOST_COMPOSE) down $$SELFHOST_DOWN

selfhost-smoke:
	@$(SELFHOST_GUARD); \
	[ "$$SELFHOST_SMOKE_MODE" = 1 ] || fail "Run selfhost-smoke with SELFHOST_SMOKE=1."; \
	set -x; $(SELFHOST_COMMAND) node $(SELFHOST_DIR)/smoke.mjs $(SELFHOST_COMPOSE)
