# AI on a self-hosted server

## Provider settings

Edit `infra/selfhost/.env` and apply the settings with `make selfhost-up`.
When you add, change, or clear `OPENAI_API_KEY`, run `make selfhost-down` first to
recreate the backend on startup. Allow brief downtime. The data volumes stay in place.

- `OPENAI_API_KEY` supplies a shared key for signed-in users. Leave it blank to
  turn off the shared key.
- `OPENAI_BASE_URL` changes the endpoint for both shared and personal keys. The
  endpoint must support the OpenAI Responses API for chat. The instance-only operator relay uses
  `NIBOMO_AI_PROXY_BASE_URL` and refuses calls with personal keys. Use HTTPS for remote
  endpoints, or leave the setting unset to use OpenAI. [Provider settings](../../apps/backend/src/chat/openai/client.ts)
- `OPENAI_MODEL` changes the chat model. Dictation and card images use the same
  endpoint with their built-in model IDs. Those features require the corresponding
  endpoints and models. [Dictation model](../../apps/backend/src/chat/transcriptions.ts), [card image model](../../apps/backend/src/chat/cardImages/provider/openaiAdapter.ts)
- `NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES` sets a monthly chat message cap per
  signed-in account using the shared key. The default is 100 messages. [Limit rules](../../apps/backend/src/billing/limits.ts)

## Guests and attachments

Personal keys (**Settings → Your OpenAI key**) run in the backend process and have no Nibomo
monthly chat cap. If the backend restarts before it claims the turn, resend the original request
with the same request ID and a personal key before the pending turn expires. An expired turn or
one that might have reached the provider ends as interrupted.

The chat code sandbox is off. Bash, PDF rendering, and attachment conversion
through the sandbox are unavailable. [Sandbox availability](../../apps/backend/src/chatSandbox/availability.ts)
