// Gemini models on Vertex AI (Gemini Enterprise Agent Platform), generateContent with a service account.
// Shapes checked 2026-12-23; the pages are listed in `provider-matrix.ts`. Requests and answers are those of
// the Gemini API, see `gemini.ts`.
import { createHash, createPrivateKey, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { ProviderAdapter, UpstreamContext } from '@muxai/contracts';
import { toUpstreamError, UpstreamError } from '../errors.ts';
import { geminiChat } from './gemini.ts';
import {
  checkHealth,
  classify,
  credentialOf,
  isRecord,
  malformed,
  MAX_JSON_BODY,
  notConfigured,
  openCall,
  parseJson,
  readLimited,
} from './http.ts';
import type { HttpAdapterConfig } from './http.ts';

const TOKEN_AUDIENCE = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const HOUR_S = 3_600;
/** A token is replaced while it is still good for the longest request. */
const RENEW_BEFORE_MS = 5 * 60_000;

export interface VertexConfig extends HttpAdapterConfig {
  /** Test seam. The address in the key file is never used: it could point anywhere. */
  tokenUrl?: string;
}

interface ServiceAccount {
  email: string;
  key: KeyObject;
  keyId: string | null;
  project: string | null;
  /** Identifies the key in the token cache without keeping it. */
  fingerprint: string;
}

export function createVertexAdapter(config: VertexConfig): ProviderAdapter {
  const tokens = new Map<string, { token: string; renewAt: number }>();

  async function headersFor(ctx: UpstreamContext): Promise<Record<string, string>> {
    const account = serviceAccountOf(ctx);
    const known = tokens.get(account.fingerprint);
    if (known && known.renewAt > Date.now()) return { authorization: `Bearer ${known.token}` };
    const { token, expiresInS } = await requestToken(account, ctx, config);
    for (const [name, entry] of tokens) if (entry.renewAt <= Date.now()) tokens.delete(name);
    tokens.set(account.fingerprint, {
      token,
      renewAt: Date.now() + expiresInS * 1_000 - RENEW_BEFORE_MS,
    });
    return { authorization: `Bearer ${token}` };
  }

  return {
    kind: 'vertex',
    async *chat(req, ctx) {
      let path: string;
      try {
        path = `${parentOf(ctx)}/publishers/google/models/${encodeURIComponent(ctx.upstreamModel)}`;
      } catch (error) {
        yield { type: 'error', error: toUpstreamError(error) };
        return;
      }
      for await (const event of geminiChat(req, ctx, config, {
        kind: 'vertex',
        path,
        headersFor,
      })) {
        // A revoked token must not be reused until it would have expired.
        if (event.type === 'error' && isUnauthorized(event.error)) {
          tokens.delete(serviceAccountOf(ctx).fingerprint);
        }
        yield event;
      }
    },
    async healthCheck(ctx) {
      try {
        const path = `${parentOf(ctx)}/endpoints?pageSize=1`;
        return await checkHealth(ctx, config, path, headersFor);
      } catch (error) {
        const { detail, code } = toUpstreamError(error);
        return { ok: false, latencyMs: 0, detail: detail ?? code };
      }
    },
  };
}

const isUnauthorized = (error: unknown): boolean =>
  error instanceof UpstreamError && error.detail?.startsWith('HTTP 401') === true;

/** `/projects/{project}/locations/{location}` */
function parentOf(ctx: UpstreamContext): string {
  const project = ctx.options.project ?? serviceAccountOf(ctx).project;
  const location = ctx.options.location ?? locationOf(ctx.baseUrl);
  if (typeof project !== 'string' || !/^[a-z0-9][a-z0-9.:-]{1,99}$/.test(project))
    throw notConfigured('missing project');
  if (typeof location !== 'string' || !/^[a-z0-9-]{1,50}$/.test(location))
    throw notConfigured('invalid location');
  return `/projects/${encodeURIComponent(project)}/locations/${location}`;
}

/** The documented hosts carry their location: `{region}-aiplatform`, `aiplatform.{us|eu}.rep`. */
function locationOf(baseUrl: string): string {
  const { hostname } = new URL(baseUrl);
  const match =
    /^([a-z0-9-]+)-aiplatform\.googleapis\.com$/.exec(hostname) ??
    /^aiplatform\.([a-z]+)\.rep\.googleapis\.com$/.exec(hostname);
  return match?.[1] ?? 'global';
}

function serviceAccountOf(ctx: UpstreamContext): ServiceAccount {
  const text = credentialOf(ctx, 'serviceAccountJson');
  try {
    const raw: unknown = JSON.parse(text);
    if (
      isRecord(raw) &&
      typeof raw.client_email === 'string' &&
      typeof raw.private_key === 'string'
    ) {
      return {
        email: raw.client_email,
        key: createPrivateKey(raw.private_key),
        keyId: typeof raw.private_key_id === 'string' ? raw.private_key_id : null,
        project: typeof raw.project_id === 'string' ? raw.project_id : null,
        fingerprint: createHash('sha256').update(text).digest('hex'),
      };
    }
  } catch {
    // Neither parser message may be passed on: both can quote the key.
  }
  throw notConfigured('serviceAccountJson is not a service account key');
}

/** https://developers.google.com/identity/protocols/oauth2/service-account */
async function requestToken(
  account: ServiceAccount,
  ctx: UpstreamContext,
  config: VertexConfig,
): Promise<{ token: string; expiresInS: number }> {
  const now = Math.floor(Date.now() / 1_000);
  const encode = (value: object): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    ...(account.keyId === null ? {} : { kid: account.keyId }),
  };
  const claims = {
    iss: account.email,
    scope: SCOPE,
    aud: TOKEN_AUDIENCE,
    iat: now,
    exp: now + HOUR_S,
  };
  const unsigned = `${encode(header)}.${encode(claims)}`;
  const signature = sign('sha256', Buffer.from(unsigned), account.key).toString('base64url');

  const assertion = `${unsigned}.${signature}`;
  const call = openCall(
    {
      ...ctx,
      baseUrl: config.tokenUrl ?? TOKEN_AUDIENCE,
      credentials: { ...ctx.credentials, assertion },
    },
    config,
  );
  try {
    const response = await call.send('', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    });
    const body = parseJson(await readLimited(response, MAX_JSON_BODY));
    if (!isRecord(body) || typeof body.access_token !== 'string' || !body.access_token)
      throw malformed('no access token');
    const expiresInS = typeof body.expires_in === 'number' ? body.expires_in : 0;
    return { token: body.access_token, expiresInS };
  } catch (error) {
    const cause = classify(error, call);
    if (cause.attemptResult === 'aborted') throw cause;
    // Never the customer's fault, and nothing was generated yet.
    throw new UpstreamError('upstream_error', 'The model provider could not be reached.', {
      reachedProvider: false,
      attemptResult: cause.attemptResult,
      detail: `token request failed: ${cause.detail ?? cause.code}`,
    });
  }
}
