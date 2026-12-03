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

The shared key serves signed-in users only. Personal keys (**Settings → Your
OpenAI key**) work only in an [instance directory](../self-hosting.md#instance-directory-operator-mode)
with `NIBOMO_AI_PERSONAL_KEYS=sealed` next to `OPENAI_API_KEY`, or with
`NIBOMO_AI_PROVIDER=user-key`; the server seals each key for the chat worker.
This checkout setup refuses chat turns sent with a personal key, so guests, and
everyone in guest-only mode, have no AI chat here. [Personal key rules](../../apps/backend/src/chat/deployment.ts)

The chat code sandbox is off. Bash, PDF rendering, and attachment conversion
through the sandbox are unavailable. [Sandbox availability](../../apps/backend/src/chatSandbox/availability.ts)
