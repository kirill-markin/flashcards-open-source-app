-- Schemas touched/read explicitly: org.

ALTER TABLE org.user_settings
  ADD COLUMN ai_chat_suggestions_enabled BOOLEAN NOT NULL DEFAULT TRUE;
