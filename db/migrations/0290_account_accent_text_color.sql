-- Schemas touched/read explicitly: org.

ALTER TABLE org.user_settings
  ADD COLUMN accent_text_color TEXT NOT NULL DEFAULT 'automatic'
    CONSTRAINT user_settings_accent_text_color_value CHECK (accent_text_color IN ('automatic', 'black', 'white'));
