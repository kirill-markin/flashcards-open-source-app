# AI on a self-hosted server

## Provider settings

Edit `infra/selfhost/.env` and apply the settings with `make selfhost-up`.
When you add, change, or clear `OPENAI_API_KEY`, run `make selfhost-down` first to
recreate the backend on startup. Allow brief downtime. The data volumes stay in place.

- `OPENAI_API_KEY` supplies a shared key for signed-in users. Leave it blank to
  turn off the shared key.
- `OPENAI_BASE_URL` changes the endpoint for both shared and personal keys. The
  endpoint must support the OpenAI Responses API for chat. Use HTTPS for remote
  endpoints, or leave the setting unset to use OpenAI. [Provider settings](../../apps/backend/src/chat/openai/client.ts)
- `OPENAI_MODEL` changes the chat model. Dictation and card images use the same
  endpoint with their built-in model IDs. Those features require the corresponding
  endpoints and models. [Dictation model](../../apps/backend/src/chat/transcriptions.ts), [card image model](../../apps/backend/src/chat/cardImages/provider/openaiAdapter.ts)
- `NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES` sets a monthly chat message cap per
  signed-in account using the shared key. Use a positive integer or leave it
  unset for no cap. [Limit rules](../../apps/backend/src/billing/limits.ts)

## Guests and attachments

Guests need their own key. In guest-only mode that applies to everyone. Guests
can set a key on the phone under **Settings → Your OpenAI key**. The web app
requires sign-in to enter a new key. [Web key settings](../../apps/web/src/screens/settings/OwnOpenAIKeySettingsScreen.tsx)

The chat code sandbox is off. Bash, PDF rendering, and attachment conversion
through the sandbox are unavailable. [Sandbox availability](../../apps/backend/src/chatSandbox/availability.ts)
