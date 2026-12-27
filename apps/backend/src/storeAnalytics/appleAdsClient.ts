import { sign } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

export const appleAdsId = z.union([z.int().positive(), z.string().regex(/^[1-9][0-9]*$/)]).transform(String);
export const appleAdsCredentials = z.object({
  clientId: z.string().min(1), teamId: z.string().min(1), keyId: z.string().min(1),
  privateKey: z.string().min(1), adAccountId: appleAdsId, appId: appleAdsId,
});
type Credentials = z.infer<typeof appleAdsCredentials>;

function encode(value: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function clientSecret(credentials: Credentials): string {
  const iat = Math.floor(Date.now() / 1000);
  const header = encode({ alg: "ES256", kid: credentials.keyId, typ: "JWT" });
  const payload = encode({ iss: credentials.teamId, sub: credentials.clientId,
    aud: "https://appleid.apple.com", iat, exp: iat + 600 });
  const input = header + "." + payload;
  return input + "." + sign("sha256", Buffer.from(input), {
    key: credentials.privateKey, dsaEncoding: "ieee-p1363",
  }).toString("base64url");
}

async function request(url: string, init: RequestInit, signal: AbortSignal): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, { ...init, redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) }).catch((error: Error) => {
      if (attempt === 3 || signal.aborted) throw error;
      return null;
    });
    if (response?.ok) {
      // JSON syntax errors can quote part of the OAuth token.
      const data: unknown = await response.json().catch(() => {
        throw new Error(`Apple Ads ${url} returned invalid JSON`);
      });
      if (!z.object({ error: z.null().optional() }).safeParse(data).success) {
        throw new Error(`Apple Ads ${url} returned an error or invalid response envelope`);
      }
      return data;
    }
    if (response && (attempt === 3 || (response.status < 500 && response.status !== 429))) {
      // Neither OAuth responses nor request bodies may enter the error reporter.
      throw new Error(`Apple Ads ${url} failed with HTTP ${response.status} (attempt ${attempt})`);
    }
    console.warn({ action: "apple_ads_retry", url, attempt, status: response?.status });
    await delay(Math.max(2 ** attempt, Math.min(60, Number(response?.headers.get("retry-after")) || 0)) * 1000,
      undefined, { signal });
  }
}

const pageSchema = z.union([
  z.object({
    result: z.object({ rows: z.array(z.json()) }),
    pagination: z.object({ totalCount: z.int().nonnegative(), offset: z.int().nonnegative() }),
  }),
  // A new ad account returns result: {} on campaign reports, but rows: [] on insights.
  z.object({
    result: z.strictObject({}).transform(() => ({ rows: [] })),
    pagination: z.object({ totalCount: z.literal(0), offset: z.literal(0), pageSize: z.literal(0) }),
  }),
]);

export class AppleAdsClient {
  private constructor(private readonly account: string, private readonly token: string,
    private readonly signal: AbortSignal) {}

  static async connect(credentials: Credentials, signal: AbortSignal): Promise<AppleAdsClient> {
    const body = new URLSearchParams({ grant_type: "client_credentials", scope: "searchadsorg",
      client_id: credentials.clientId, client_secret: clientSecret(credentials) });
    const data = await request("https://appleid.apple.com/auth/oauth2/token", { method: "POST", body }, signal);
    const token = z.object({ access_token: z.string().min(1) }).parse(data);
    const client = new AppleAdsClient(credentials.adAccountId, token.access_token, signal);
    const account = await client.get("ad-accounts/" + credentials.adAccountId);
    z.object({ id: appleAdsId.refine(id => id === credentials.adAccountId), currency: z.literal("USD"),
      timezone: z.enum(["UTC", "Etc/UTC"]), productFeatures: z.array(z.string())
        .refine(features => features.includes("APPSTORE_APP_MANUAL")) }).parse(account);
    return client;
  }

  private send(path: string, body: object | null): Promise<unknown> {
    return request("https://api.ads.apple.com/v1/" + path, {
      method: body === null ? "GET" : "POST",
      headers: { Authorization: "Bearer " + this.token, "X-AP-Context": "adAccountId=" + this.account,
        "Content-Type": "application/json" },
      body: body === null ? undefined : JSON.stringify(body),
    }, this.signal);
  }

  async get(path: string): Promise<unknown> {
    return z.object({ result: z.json() }).parse(await this.send(path, null)).result;
  }

  async *rows(path: string, query: object): AsyncGenerator<unknown> {
    let offset = 0;
    let total: number | undefined;
    do {
      const page = pageSchema.parse(await this.send(path, { ...query, pagination: { offset, pageSize: 100 } }));
      total ??= page.pagination.totalCount;
      if (page.pagination.offset !== offset || page.pagination.totalCount !== total
        || offset + page.result.rows.length > total || (offset < total && !page.result.rows.length)) {
        throw new Error(`Inconsistent Apple Ads pagination at ${path}, offset ${offset}`);
      }
      yield* page.result.rows;
      offset += page.result.rows.length;
    } while (offset < total);
  }
}
