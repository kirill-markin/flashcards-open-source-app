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

SELFHOST_DIR = infra/selfhost
SELFHOST_COMPOSE = --project-name $(SELFHOST_PROJECT) --env-file $(SELFHOST_DIR)/env.example -f $(SELFHOST_DIR)/compose.yml

ifeq ($(SELFHOST_SMOKE),1)
override SELFHOST_PROJECT := nibomo-selfhost-smoke
SELFHOST_COMPOSE += -f $(SELFHOST_DIR)/compose.smoke.yml
SELFHOST_COMMAND = env -u OPENAI_BASE_URL -u OPENAI_MODEL -u NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES \
	-u PUBLIC_SITE_BASE_URL \
	NIBOMO_BASE_DOMAIN=nibomo.localhost SMTP_URL='smtp://mailpit:1025/?requireTLS=false' \
	SMTP_FROM=smoke@nibomo.internal LOCAL_AUTH_ALLOWED_EMAILS= LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS=smoke.nibomo.internal \
	ADMIN_EMAILS= OPENAI_API_KEY= AUTH_IDENTITY_PROVIDER=local
else
override SELFHOST_PROJECT := nibomo-selfhost
SELFHOST_COMPOSE += --env-file $(SELFHOST_DIR)/.env
SELFHOST_COMMAND = env -u NIBOMO_BASE_DOMAIN -u SMTP_URL -u SMTP_FROM -u LOCAL_AUTH_ALLOWED_EMAILS \
	-u LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS -u ADMIN_EMAILS -u AUTH_IDENTITY_PROVIDER -u OPENAI_API_KEY \
	-u OPENAI_BASE_URL -u OPENAI_MODEL -u NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES -u PUBLIC_SITE_BASE_URL
endif

.PHONY: selfhost-setup selfhost-up selfhost-down selfhost-smoke
selfhost-setup:
	sh $(SELFHOST_DIR)/setup.sh

selfhost-up:
ifneq ($(SELFHOST_SMOKE),1)
	sh $(SELFHOST_DIR)/setup.sh --check
endif
	$(SELFHOST_COMMAND) docker compose $(SELFHOST_COMPOSE) up --build --wait --wait-timeout 180

selfhost-down:
	$(SELFHOST_COMMAND) docker compose $(SELFHOST_COMPOSE) down $(SELFHOST_DOWN_ARGS)

selfhost-smoke:
ifeq ($(SELFHOST_SMOKE),1)
	$(SELFHOST_COMMAND) node $(SELFHOST_DIR)/smoke.mjs $(SELFHOST_COMPOSE)
else
	@printf '%s\n' 'Run selfhost-smoke with SELFHOST_SMOKE=1.' >&2
	@exit 1
endif
