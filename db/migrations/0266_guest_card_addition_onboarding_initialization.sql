-- Schemas touched/read explicitly: org.

SET LOCAL lock_timeout = '30s';

ALTER TABLE org.card_addition_onboarding
  ADD COLUMN guest_initialization_closed BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN server_reset_at TIMESTAMPTZ;

GRANT UPDATE (guest_initialization_closed, server_reset_at) ON org.card_addition_onboarding TO backend_app;
