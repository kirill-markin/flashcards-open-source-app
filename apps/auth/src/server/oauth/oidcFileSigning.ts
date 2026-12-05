import { createPublicKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { readRsaSigningKeyFile, rsaPublicJwkFromKey, type RsaSigningKey } from "../rsaKeyFile.js";
import type { OidcClaims, OidcPublicKey } from "./oidcSigning.js";

/**
 * Standalone signer for MCP OAuth id_tokens: the RSA private key PEM at OIDC_SIGNING_KEY_FILE. It must
 * differ from the session identity key (LOCAL_AUTH_SIGNING_KEY_FILE), so an MCP id_token never verifies
 * as a first-party session token. Rotation: put the new key in OIDC_SIGNING_KEY_FILE and the retired
 * public keys in OIDC_VERIFICATION_KEYS_FILE (PEM bundle) until every token they signed has expired.
 */
type FileSigningMaterial = Readonly<{ active: RsaSigningKey; publicKeys: ReadonlyArray<OidcPublicKey> }>;

let material: FileSigningMaterial | undefined;

const pemBlockPattern = /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/g;
const minimumModulusBits = 2048;

function readRetiredPublicKeys(): ReadonlyArray<OidcPublicKey> {
  const path = (process.env.OIDC_VERIFICATION_KEYS_FILE ?? "").trim();
  if (path === "") return [];
  const blocks = readFileSync(path, "utf8").match(pemBlockPattern) ?? [];
  if (blocks.length === 0) throw new Error(`OIDC_VERIFICATION_KEYS_FILE names ${path}, which holds no PEM public key.`);
  return blocks.map((block) => {
    const key = createPublicKey(block);
    if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < minimumModulusBits) {
      throw new Error(`OIDC_VERIFICATION_KEYS_FILE must hold RSA public keys of at least ${minimumModulusBits} bits.`);
    }
    return rsaPublicJwkFromKey(key);
  });
}

function loadMaterial(): FileSigningMaterial {
  if (material !== undefined) return material;
  const active = readRsaSigningKeyFile("OIDC_SIGNING_KEY_FILE");
  if ((process.env.LOCAL_AUTH_SIGNING_KEY_FILE ?? "").trim() !== ""
      && readRsaSigningKeyFile("LOCAL_AUTH_SIGNING_KEY_FILE").publicJwk.kid === active.publicJwk.kid) {
    throw new Error("OIDC_SIGNING_KEY_FILE must not reuse the LOCAL_AUTH_SIGNING_KEY_FILE key.");
  }
  const publicKeys: Array<OidcPublicKey> = [active.publicJwk];
  for (const retired of readRetiredPublicKeys()) {
    if (!publicKeys.some((key) => key.kid === retired.kid)) publicKeys.push(retired);
  }
  material = { active, publicKeys };
  return material;
}

export function getFileOidcPublicKeys(): ReadonlyArray<OidcPublicKey> {
  return loadMaterial().publicKeys;
}

export function signFileOidcIdToken(claims: OidcClaims): string {
  const { privateKey, publicJwk: publicKey } = loadMaterial().active;
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: publicKey.kid })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signingInput = `${header}.${payload}`;
  return `${signingInput}.${sign("RSA-SHA256", Buffer.from(signingInput), privateKey).toString("base64url")}`;
}
