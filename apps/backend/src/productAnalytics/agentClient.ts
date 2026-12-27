export const agentClients = [
  "unknown", "openai", "chatgpt", "codex", "claude", "claude_code", "claude_desktop", "claude_sdk",
  "google", "gemini", "antigravity", "cursor", "grok", "executor", "opencode", "mistral", "perplexity",
  "omp", "python_httpx2", "python_urllib", "undici",
] as const;
export type AgentClient = typeof agentClients[number];

export const agentPlugins = ["claude", "portable", "gemini", "antigravity"] as const;
export type AgentPlugin = typeof agentPlugins[number];
export type AgentRequestIdentity = Readonly<{ client: AgentClient; plugin?: AgentPlugin }>;

// OAuth connections carry the registered client_name as their label. API key labels are user text.
// OpenAI connections can be shared. Require a per-request marker for ChatGPT.
const registeredClients: ReadonlyMap<string, AgentClient> = new Map([
  ["openai", "openai"],
  ["chatgpt", "openai"],
  ["codex", "codex"],
  ["openai codex", "codex"],
  ["claude", "claude"],
  ["claude.ai", "claude"],
  ["claude code", "claude_code"],
  ["claude desktop", "claude_desktop"],
  ["claude agent sdk", "claude_sdk"],
  ["google", "google"],
  ["gemini", "gemini"],
  ["gemini cli", "gemini"],
  ["antigravity", "antigravity"],
  ["google antigravity", "antigravity"],
  ["cursor", "cursor"],
  ["grok", "grok"],
  ["executor", "executor"],
  ["opencode", "opencode"],
  ["mistral", "mistral"],
  ["perplexity", "perplexity"],
  ["omp", "omp"],
]);

export function classifyRegisteredAgentClient(label: string | null): AgentClient {
  return registeredClients.get(label?.trim().toLowerCase() ?? "") ?? "unknown";
}

const userAgentProducts: ReadonlyMap<string, AgentClient> = new Map([
  ["codex-mcp-client", "codex"],
  ["claude-user", "claude"],
  ["google", "google"],
  ["antigravity-client", "antigravity"],
  ["cursor", "cursor"],
  ["grok-connectors-manager", "grok"],
  ["executor", "executor"],
  ["opencode", "opencode"],
  ["mistralai-mcpclient", "mistral"],
  ["perplexity-mcp", "perplexity"],
  ["omp", "omp"],
  ["python-httpx2", "python_httpx2"],
  ["python-urllib", "python_urllib"],
  ["undici", "undici"],
]);

export function classifyAgentUserAgent(userAgent: string | null): AgentClient {
  const value = userAgent?.trim().toLowerCase() ?? "";
  const product = value.split(/[\/\s]/u, 1)[0];
  if (product === "openai-mcp") {
    if (/^openai-mcp\/\S+\s+\(codex\)$/u.test(value)) return "codex";
    if (/^openai-mcp\/\S+\s+\(chatgpt\)$/u.test(value)) return "chatgpt";
    return "openai";
  }
  if (product === "claude-code") {
    const tags = /^claude-code\/\S+\s+\(([^)]*)/u.exec(value)?.[1].split(/,\s*/u) ?? [];
    if (tags.includes("claude-desktop")) return "claude_desktop";
    if (tags.some((tag) => /^(?:sdk-ts|sdk-py|agent-sdk)(?:\/|$)/u.test(tag))) return "claude_sdk";
    if (tags.includes("cli")) return "claude_code";
    return "claude";
  }
  return userAgentProducts.get(product) ?? "unknown";
}

// Specific request evidence takes precedence over a connection shared by multiple clients.
export function resolveAgentClient(observed: AgentClient, registered: AgentClient | undefined): AgentClient {
  if (registered === undefined || registered === "unknown") return observed;
  switch (observed) {
    case "unknown":
    case "python_httpx2":
    case "python_urllib":
    case "undici":
      return registered;
    case "openai":
      return registered === "codex" ? registered : observed;
    case "claude":
      return registered === "claude_code" || registered === "claude_desktop" || registered === "claude_sdk"
        ? registered : observed;
    case "google":
      return registered === "gemini" || registered === "antigravity" ? registered : observed;
    default:
      return observed;
  }
}

export function classifyAgentRequest(headers: Headers, registered: AgentClient | undefined): AgentRequestIdentity {
  const client = resolveAgentClient(classifyAgentUserAgent(headers.get("user-agent")), registered);
  const declaredPackage = headers.get("x-nibomo-plugin");
  const plugin = agentPlugins.find((name) => name === declaredPackage);
  return plugin === undefined ? { client } : { client, plugin };
}
