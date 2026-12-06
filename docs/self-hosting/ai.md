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

Operator-sponsored guest text chat is off by default.
To offer it to native guests and first-party browser guests, configure the operator key
(`NIBOMO_AI_PROVIDER=openai` in instance mode) and add both message caps. For example:

```dotenv
NIBOMO_STANDALONE_GUEST_CHAT_ENABLED=true
NIBOMO_STANDALONE_GUEST_CHAT_MONTHLY_MESSAGES=10
NIBOMO_STANDALONE_GUEST_CHAT_SHARED_DAILY_MESSAGES=100
```

The personal cap renews each calendar month and the installation-wide cap renews daily, both
at midnight UTC. Each accepted new turn spends one message from both caps, even if the provider
later fails. Retrying the same turn uses its original funding and spends no additional message.
Guest dictation, generated images, and chat attachments require a personal key.
Authenticated guest API calls can supply a personal OpenAI key where the deployment supports
personal keys. In the browser, **Settings → Your OpenAI key** requires signing in, so the editor
is unavailable in guest-only mode.

These quotas count turns. Use a dedicated API project and key for this installation, and set
provider-side spend limits and alerts separately. OpenAI supports project hard enforcement and
per-key hard limits where available, with a delay before enforcement takes effect.
[OpenAI project and key settings](https://help.openai.com/en/articles/9186755-managing-projects-in-the-api-platform)

Personal keys run in the backend process and have no Nibomo monthly chat cap. If the backend
restarts before it claims the turn, resend the original request
with the same request ID and a personal key before the pending turn expires. An expired turn or
one that might have reached the provider ends as interrupted.

The chat code sandbox is off. Bash, PDF rendering, and attachment conversion
through the sandbox are unavailable. [Sandbox availability](../../apps/backend/src/chatSandbox/availability.ts)
