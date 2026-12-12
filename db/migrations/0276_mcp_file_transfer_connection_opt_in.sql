-- Schemas touched/read explicitly: auth.

ALTER TABLE auth.oauth_connections
  ADD COLUMN mcp_file_transfer_enabled BOOLEAN NOT NULL DEFAULT FALSE;
