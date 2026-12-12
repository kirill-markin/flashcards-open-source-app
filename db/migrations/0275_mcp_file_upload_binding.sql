-- Schemas touched/read explicitly: content.

ALTER TABLE content.image_upload_sessions
  ADD COLUMN mcp_request_sha256 TEXT CHECK (mcp_request_sha256 ~ '^[0-9a-f]{64}$');
