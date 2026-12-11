import { createHash } from "node:crypto";
import { unsafeQuery } from "../database/unsafe";
import { HttpError } from "../shared/errors";
import { normalizeCrockfordToken } from "../agent/crockford";
import { authenticateAgentApiKey } from "../agent/apiKeys";
import { ensureMcpConnectionWorkspaceSelection } from "../workspaces/selection";
import { isStandaloneDeployment } from "../deployment/standalone";
import { getAuthConfig } from "./config";

const AGENT_API_KEY_PREFIX = "FCA_";

const ACCESS_TOKEN_PREFIX = "FCO_";

export type AuthenticatedMcpAccessToken = Readonly<{
  userId: string;
  connectionId: string;
  selectedWorkspaceId: string | null;
  mcpFileTransferEnabled?: true;
}>;

type McpAccessTokenRow = Readonly<{
  user_id: string;
  connection_id: string;
  selected_workspace_id: string | null;
  expires_at: Date | string;
  resource: string;
  scope: string | null;
  connection_revoked_at: Date | string | null;
  mcp_file_transfer_enabled: boolean;
}>;

const MCP_TOKEN_INVALID_CODE = "MCP_ACCESS_TOKEN_INVALID";

/**
 * Hashes a presented Bearer access token to match the value the issuer stored.
 *
 * The issuer mints the access token with an `fco_` prefix
 * (apps/auth/src/server/oauth/oauthStore.ts `formatToken`) but stores only the
 * SHA-256 of the bare Crockford secret (`hashOpaqueToken`). This read path must
 * therefore strip the prefix and hash just the normalized secret, mirroring
 * `parseToken` in oauthStore.ts and `parseAgentApiKey` in
 * apps/backend/src/agent/apiKeys.ts. A missing prefix or a non-Crockford secret
 * is rejected with the same opaque 401 as any other invalid token.
 */
function hashAccessToken(token: string): string {
  const normalized = token.replace(/[\s-]/g, "").toUpperCase();
  if (!normalized.startsWith(ACCESS_TOKEN_PREFIX)) {
    throw new HttpError(401, "Invalid MCP access token", MCP_TOKEN_INVALID_CODE);
  }

  let secret: string;
  try {
    secret = normalizeCrockfordToken(
      normalized.slice(ACCESS_TOKEN_PREFIX.length),
      "MCP access token secret",
    );
  } catch {
    throw new HttpError(401, "Invalid MCP access token", MCP_TOKEN_INVALID_CODE);
  }

  return createHash("sha256").update(secret).digest("hex");
}

function toTimestampMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

/**
 * Authenticates an OAuth Bearer access token against `auth.oauth_access_tokens`
 * and resolves the owning connection.
 *
 * The `auth.oauth_*` tables carry no Row Level Security (see
 * db/migrations/0074_oauth_mcp_authorization.sql): isolation is enforced by the
 * hashed-secret point lookup here, exactly like the guest-session sibling those
 * tables mirror. We therefore resolve with `unsafeQuery` (no request scope) and
 * the returned `userId` becomes the trusted scope for all downstream work.
 *
 * Validation rejects a token when it is missing, expired, issued for a different
 * resource than `expectedResource`, or backed by a revoked connection. Every
 * failure returns the same opaque 401 so callers cannot probe token state.
 *
 * The resource check is what makes a token host-bound. The MCP entrypoint passes
 * the resource identifier of the host the request arrived on
 * (apps/backend/src/mcp/hosts.ts), so a token minted for `mcp.<domain>` keeps
 * working there and is refused on the alternate MCP host, and the reverse. A
 * user who moves their client to the other host authorizes once more; nothing
 * migrates an already-issued token across hosts.
 *
 */
export async function authenticateMcpAccessToken(
  token: string,
  expectedResource: string,
): Promise<AuthenticatedMcpAccessToken> {
  const trimmedToken = token.trim();
  if (trimmedToken === "") {
    throw new HttpError(401, "Invalid MCP access token", MCP_TOKEN_INVALID_CODE);
  }

  const result = await unsafeQuery<McpAccessTokenRow>(
    [
      "SELECT",
      "  c.user_id AS user_id,",
      "  t.connection_id AS connection_id,",
      "  c.selected_workspace_id AS selected_workspace_id,",
      "  t.expires_at AS expires_at,",
      "  t.resource AS resource,",
      "  t.scope AS scope,",
      "  c.revoked_at AS connection_revoked_at,",
      "  c.mcp_file_transfer_enabled",
      "FROM auth.oauth_access_tokens t",
      "JOIN auth.oauth_connections c ON c.connection_id = t.connection_id",
      "WHERE t.token_hash = $1",
    ].join(" "),
    [hashAccessToken(trimmedToken)],
  );

  const row = result.rows[0];
  if (row === undefined) {
    throw new HttpError(401, "Invalid MCP access token", MCP_TOKEN_INVALID_CODE);
  }

  if (row.connection_revoked_at !== null) {
    throw new HttpError(401, "Invalid MCP access token", MCP_TOKEN_INVALID_CODE);
  }

  if (toTimestampMs(row.expires_at) <= Date.now()) {
    throw new HttpError(401, "Invalid MCP access token", MCP_TOKEN_INVALID_CODE);
  }

  if (row.resource !== expectedResource) {
    throw new HttpError(401, "Invalid MCP access token", MCP_TOKEN_INVALID_CODE);
  }

  // A missing scope is the legacy full-access grant; explicit identity-only grants are not.
  if (row.scope !== null && !row.scope.split(/\s+/).includes("flashcards")) {
    throw new HttpError(403, "The flashcards OAuth scope is required for MCP tools", "MCP_INSUFFICIENT_SCOPE");
  }

  const selectedWorkspaceId = await ensureMcpConnectionWorkspaceSelection(
    row.user_id,
    row.connection_id,
    row.selected_workspace_id,
  );

  return {
    userId: row.user_id,
    connectionId: row.connection_id,
    selectedWorkspaceId,
    ...(row.mcp_file_transfer_enabled === true ? { mcpFileTransferEnabled: true } : {}),
  };
}

/**
 * Authenticates a `/mcp` Bearer token, dispatching by normalized prefix to the
 * matching resolver. Both resolvers return the same `{ userId, connectionId,
 * selectedWorkspaceId }` shape, so the request handler is agnostic to which
 * credential the caller presented.
 *
 * - `fca_` (agent API key) → `authenticateAgentApiKey`. This is a long-lived
 *   full-access PAT and is intentionally NOT audience-bound: the same key
 *   already grants identical `runSqlQuery`/`runSqlExecute` access on the REST `/agent`
 *   surface, so accepting it on MCP is no new privilege. `expectedResource` is
 *   therefore not consulted for this branch.
 * - everything else (the OAuth `fco_` access token) → `authenticateMcpAccessToken`,
 *   which is audience-bound and validates the token's `resource` against
 *   `expectedResource`, and itself 401s on a non-`fco_`/invalid token.
 *
 * An empty token is rejected with the same opaque 401 as any other invalid
 * token so callers cannot probe token state.
 */
export async function authenticateMcpBearerToken(
  token: string,
  expectedResource: string,
): Promise<AuthenticatedMcpAccessToken> {
  const trimmedToken = token.trim();
  // A guest-only standalone server accepts no agent key or OAuth token, as on REST. Checked
  // standalone-first: the AWS MCP Lambda sets no AUTH_MODE.
  if (trimmedToken === "" || (isStandaloneDeployment() && getAuthConfig().mode === "guest")) {
    throw new HttpError(401, "Invalid MCP access token", MCP_TOKEN_INVALID_CODE);
  }

  const normalizedPrefix = trimmedToken.replace(/[\s-]/g, "").toUpperCase();
  if (normalizedPrefix.startsWith(AGENT_API_KEY_PREFIX)) {
    return authenticateAgentApiKey(trimmedToken);
  }

  return authenticateMcpAccessToken(trimmedToken, expectedResource);
}
