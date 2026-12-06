import { sign } from "node:crypto";
import { getIdentityProvider } from "../identity/identityProvider.js";
import { getLocalIdentityConfig } from "../local/localConfig.js";
import { readRsaSigningKeyFile, type RsaSigningKey } from "../rsaKeyFile.js";
import type { OidcClaims, OidcPublicKey } from "./oidcSigning.js";

let material: RsaSigningKey | undefined;

function loadMaterial(): RsaSigningKey {
  if (material !== undefined) return material;
  const active = readRsaSigningKeyFile("OIDC_SIGNING_KEY_FILE");
  if (getIdentityProvider() === "local" && getLocalIdentityConfig().signingKey.publicJwk.kid === active.publicJwk.kid) {
    throw new Error("OIDC_SIGNING_KEY_FILE must not reuse the LOCAL_AUTH_SIGNING_KEY_FILE key.");
  }
  material = active;
  return material;
}

export function getFileOidcPublicKey(): OidcPublicKey {
  return loadMaterial().publicJwk;
}

export function signFileOidcIdToken(claims: OidcClaims): string {
  const { privateKey, publicJwk: publicKey } = loadMaterial();
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: publicKey.kid })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signingInput = `${header}.${payload}`;
  return `${signingInput}.${sign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url")}`;
}
