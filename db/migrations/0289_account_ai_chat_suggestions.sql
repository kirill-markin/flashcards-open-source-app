-- Schemas touched/read explicitly: org.

-- NULL is no answer, which reads as on. Clients that kept this choice on the device upload it as a
-- reconciliation, and only a NULL row takes one, so an old device cannot undo a choice the account holds.
ALTER TABLE org.user_settings
  ADD COLUMN ai_chat_suggestions_enabled BOOLEAN;
