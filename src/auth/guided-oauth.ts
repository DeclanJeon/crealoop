import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { BrowserDriver } from '../browser/driver.js';
import { getActiveProfile, loadConfig, saveConfig } from '../core/config.js';
import { loadCredentials, resolveSecretValue, saveCredentials } from '../core/credentials.js';
import { asRecord, pickString } from '../providers/network-dom-helpers.js';
import { extractYouTubeChannels, type YouTubeChannelInfo } from '../providers/youtube.js';
import type { CrealoopCredentials } from '../types.js';

/** Google OAuth 2.0 authorization endpoint. */
export const GOOGLE_OAUTH_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';

/** Google OAuth 2.0 token exchange endpoint. */
export const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** Read-only scopes requested for Guided YouTube OAuth setup. */
export const YOUTUBE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/yt-analytics.readonly'
] as const;

/** GCP Console deep links opened during Guided YouTube OAuth setup. */
export const GCP_YOUTUBE_DEEP_LINKS = {
  dataApi: 'https://console.cloud.google.com/apis/library/youtube.googleapis.com',
  analyticsApi: 'https://console.cloud.google.com/apis/library/youtubeanalytics.googleapis.com',
  credentials: 'https://console.cloud.google.com/apis/credentials'
} as const;

const CLIENT_SECRET_FILE_RE = /^client_secret_.*\.json$/i;

/** Cryptographically random RFC 7636 PKCE pair and CSRF state token. */
export interface PkcePair {
  verifier: string;
  challenge: string;
  state: string;
}

/** Parsed Google Cloud OAuth client credentials from `client_secret_*.json`. */
export interface OAuthClientCredentials {
  clientId: string;
  clientSecret: string;
}

/** Authorization code and bound redirect URI returned by `runLocalOAuthCallback()`. */
export interface LocalOAuthCallbackResult {
  code: string;
  redirectUri: string;
}

/** OAuth2 token response normalized from Google's `/token` endpoint. */
export interface GoogleOAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  tokenType?: string;
  scope?: string;
}

/** Options for `runGuidedYouTubeOAuth()`. */
export interface GuidedYouTubeOAuthOptions {
  credentialsPath: string;
  configPath?: string;
  profileName?: string;
  downloadsDir?: string;
  driver?: BrowserDriver;
  openUrl?: (url: string) => Promise<void>;
  callbackPort?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  clientId?: string;
  clientSecret?: string;
  channelId?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  onStatus?: (message: string) => void;
}

/** Structured result returned by `runGuidedYouTubeOAuth()`. */
export interface GuidedYouTubeOAuthResult {
  ok: boolean;
  clientId: string;
  channelId?: string;
  channels: YouTubeChannelInfo[];
  expiresAt?: string;
}

/**
 * Generate a cryptographically random PKCE `verifier`, SHA-256 `challenge` (`S256`),
 * and `state` token (>= 16 chars) for OAuth 2.0 authorization code flow.
 */
export function generatePkcePair(): PkcePair {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(24).toString('base64url');
  return { verifier, challenge, state };
}

/**
 * Parse a GCP `client_secret_*.json` payload supporting both `installed` and `web` shapes.
 * Returns `null` when malformed or missing required fields.
 */
export function parseGoogleClientSecret(raw: unknown): OAuthClientCredentials | null {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  const root = asRecord(parsed);
  if (!root) return null;

  for (const key of ['installed', 'web'] as const) {
    const section = asRecord(root[key]);
    if (!section) continue;
    const clientId = pickString(section.client_id);
    const clientSecret = pickString(section.client_secret);
    if (clientId && clientSecret) {
      return { clientId, clientSecret };
    }
  }

  return null;
}

interface FileFingerprint {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  sha256: string;
}

function fingerprintFile(filePath: string): FileFingerprint | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const buf = fs.readFileSync(filePath);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    return {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      sha256
    };
  } catch {
    return null;
  }
}

function captureClientSecretBaseline(downloadsDir: string): Map<string, FileFingerprint> {
  const baseline = new Map<string, FileFingerprint>();
  for (const name of fs.readdirSync(downloadsDir)) {
    if (!CLIENT_SECRET_FILE_RE.test(name)) continue;
    const fp = fingerprintFile(path.join(downloadsDir, name));
    if (fp) {
      baseline.set(name, fp);
    }
  }
  return baseline;
}

/**
 * Watch `downloadsDir` for a newly created or modified `client_secret_*.json` file
 * (supporting both `installed` and `web` GCP OAuth JSON shapes) until `timeoutMs` expires
 * or `signal` is aborted.
 */
export async function watchDownloadsClientSecret(
  downloadsDir: string,
  timeoutMs: number = 180_000,
  signal?: AbortSignal
): Promise<OAuthClientCredentials> {
  if (!fs.existsSync(downloadsDir) || !fs.statSync(downloadsDir).isDirectory()) {
    throw new Error(`Downloads directory does not exist: ${downloadsDir}`);
  }

  if (signal?.aborted) {
    throw new Error('Downloads client_secret watcher aborted');
  }

  const baseline = captureClientSecretBaseline(downloadsDir);

  return new Promise<OAuthClientCredentials>((resolve, reject) => {
    let settled = false;
    let watcher: fs.FSWatcher | undefined;
    let pollTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let abortListener: (() => void) | undefined;

    const cleanup = () => {
      if (signal && abortListener) {
        signal.removeEventListener('abort', abortListener);
        abortListener = undefined;
      }
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // Ignore watcher close errors.
        }
        watcher = undefined;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
    };

    const finishResolve = (creds: OAuthClientCredentials) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(creds);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const scanCandidate = (name: string) => {
      if (settled || !CLIENT_SECRET_FILE_RE.test(name)) return;
      const fullPath = path.join(downloadsDir, name);
      const current = fingerprintFile(fullPath);
      if (!current) return;

      const prev = baseline.get(name);
      const isNewOrModified =
        !prev ||
        current.mtimeMs > prev.mtimeMs ||
        current.ctimeMs > prev.ctimeMs ||
        current.size !== prev.size ||
        current.sha256 !== prev.sha256;

      if (!isNewOrModified) return;

      try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        const parsed = parseGoogleClientSecret(raw);
        if (parsed) {
          finishResolve(parsed);
        }
      } catch {
        // File write may still be flushing; retry on subsequent watch/poll event.
      }
    };

    const scanAll = () => {
      if (settled) return;
      try {
        for (const name of fs.readdirSync(downloadsDir)) {
          scanCandidate(name);
          if (settled) return;
        }
      } catch (err: unknown) {
        finishReject(err instanceof Error ? err : new Error(String(err)));
      }
    };

    try {
      watcher = fs.watch(downloadsDir, (_eventType, filename) => {
        if (filename) {
          scanCandidate(filename.toString());
        } else {
          scanAll();
        }
      });
      watcher.on('error', () => {
        // Fallback polling continues cleanly if native fs.watch fails.
      });
    } catch {
      // Rely on fallback polling when fs.watch is unavailable.
    }

    pollTimer = setInterval(scanAll, 50);
    timeoutTimer = setTimeout(() => {
      finishReject(
        new Error(`Timed out after ${timeoutMs}ms waiting for client_secret_*.json in ${downloadsDir}`)
      );
    }, Math.max(1, timeoutMs));

    if (signal) {
      abortListener = () => {
        finishReject(new Error('Downloads client_secret watcher aborted'));
      };
      if (signal.aborted) {
        abortListener();
      } else {
        signal.addEventListener('abort', abortListener, { once: true });
      }
    }
  });
}

function constantTimeStateMatch(actual: string | null, expected: string): boolean {
  if (!actual) return false;
  const aBuf = Buffer.from(actual, 'utf8');
  const bBuf = Buffer.from(expected, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function buildCallbackHtml(title: string, body: string): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>crealoop OAuth</title></head>',
    '<body>',
    `<h1>${title}</h1>`,
    `<p>${body}</p>`,
    '</body>',
    '</html>'
  ].join('');
}

async function closeHttpServer(server: http.Server): Promise<void> {
  server.closeIdleConnections?.();
  if (!server.listening) {
    return;
  }
  await new Promise<void>((resolve) => {
    const fallback = setTimeout(() => {
      server.closeAllConnections?.();
      resolve();
    }, 200);
    fallback.unref?.();
    server.close(() => {
      clearTimeout(fallback);
      resolve();
    });
  });
}

/**
 * Start a loopback HTTP callback server on `127.0.0.1` for OAuth 2.0 authorization code capture.
 * Validates `state === expectedState` (rejecting CSRF mismatches), rejects `error` parameters
 * (such as `access_denied`), responds with clean HTML, and closes the server in `finally`
 * without leaving open sockets or timers on the Node event loop.
 */
export async function runLocalOAuthCallback(
  expectedState: string,
  port: number = 0,
  timeoutMs: number = 120_000,
  onListening?: (redirectUri: string) => void,
  signal?: AbortSignal
): Promise<LocalOAuthCallbackResult> {
  if (!expectedState || expectedState.length === 0) {
    throw new Error('OAuth expectedState must be non-empty');
  }

  let settled = false;
  let forceCloseAll = false;
  let timer: NodeJS.Timeout | undefined;
  let abortListener: (() => void) | undefined;

  let resolvePromise!: (value: LocalOAuthCallbackResult) => void;
  let rejectPromise!: (reason: Error) => void;
  const callbackPromise = new Promise<LocalOAuthCallbackResult>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== '/callback' && reqUrl.pathname !== '/') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
      res.end('Not found');
      return;
    }

    if (settled) {
      res.writeHead(409, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
      res.end('OAuth callback already handled');
      return;
    }

    const sendHtmlAndSettle = (
      statusCode: number,
      title: string,
      message: string,
      outcome: { ok: true; value: LocalOAuthCallbackResult } | { ok: false; error: Error }
    ) => {
      settled = true;
      res.writeHead(statusCode, {
        'content-type': 'text/html; charset=utf-8',
        connection: 'close',
        'cache-control': 'no-store'
      });
      res.end(buildCallbackHtml(title, message), () => {
        if (outcome.ok) {
          resolvePromise(outcome.value);
        } else {
          rejectPromise(outcome.error);
        }
      });
    };

    const actualState = reqUrl.searchParams.get('state');
    if (!constantTimeStateMatch(actualState, expectedState)) {
      sendHtmlAndSettle(
        400,
        'Authentication failed',
        'Invalid OAuth state parameter. Return to the crealoop CLI and retry.',
        { ok: false, error: new Error('OAuth callback state mismatch (CSRF check failed)') }
      );
      return;
    }

    const errorParam = reqUrl.searchParams.get('error');
    if (errorParam) {
      const errorDesc = reqUrl.searchParams.get('error_description');
      const detail = errorDesc ? `${errorParam}: ${errorDesc}` : errorParam;
      sendHtmlAndSettle(
        400,
        'Authentication declined',
        'Authorization was declined or failed. You may close this browser tab.',
        { ok: false, error: new Error(`OAuth callback returned error: ${detail}`) }
      );
      return;
    }

    const code = reqUrl.searchParams.get('code');
    if (!code) {
      sendHtmlAndSettle(
        400,
        'Authentication failed',
        'Missing authorization code in OAuth callback.',
        { ok: false, error: new Error('OAuth callback missing authorization code') }
      );
      return;
    }

    const address = server.address() as AddressInfo | null;
    const boundPort = address?.port ?? port;
    const redirectUri = `http://127.0.0.1:${boundPort}/callback`;

    sendHtmlAndSettle(
      200,
      'Authentication complete',
      'You may close this browser tab and return to the crealoop CLI.',
      { ok: true, value: { code, redirectUri } }
    );
  });

  server.on('error', (err) => {
    if (!settled) {
      settled = true;
      forceCloseAll = true;
      rejectPromise(err instanceof Error ? err : new Error(String(err)));
    }
  });

  server.on('listening', () => {
    const address = server.address() as AddressInfo | null;
    const boundPort = address?.port ?? port;
    onListening?.(`http://127.0.0.1:${boundPort}/callback`);
  });

  // Bind synchronously on 127.0.0.1 before returning/awaiting so immediate loopback requests connect.
  server.listen(port, '127.0.0.1');

  timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      forceCloseAll = true;
      rejectPromise(new Error(`OAuth callback timed out after ${timeoutMs}ms`));
    }
  }, Math.max(1, timeoutMs));

  if (signal) {
    abortListener = () => {
      if (!settled) {
        settled = true;
        forceCloseAll = true;
        rejectPromise(new Error('OAuth callback aborted'));
      }
    };
    if (signal.aborted) {
      abortListener();
    } else {
      signal.addEventListener('abort', abortListener, { once: true });
    }
  }

  try {
    return await callbackPromise;
  } finally {
    clearTimeout(timer);
    if (signal && abortListener) {
      signal.removeEventListener('abort', abortListener);
    }
    if (forceCloseAll) {
      server.closeAllConnections?.();
    }
    await closeHttpServer(server);
  }
}

/** Build the Google OAuth 2.0 authorization URL with PKCE `S256` challenge and CSRF `state`. */
export function buildGoogleOAuthAuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  challenge: string;
  state: string;
  scopes?: readonly string[];
}): string {
  const url = new URL(GOOGLE_OAUTH_AUTHORIZE_URL);
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', (params.scopes ?? YOUTUBE_OAUTH_SCOPES).join(' '));
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('code_challenge', params.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', params.state);
  return url.toString();
}

async function postGoogleTokenRequest(
  body: URLSearchParams,
  fetchImpl: typeof fetch,
  operation: string
): Promise<GoogleOAuthTokens> {
  const res = await fetchImpl(GOOGLE_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json'
    },
    body: body.toString(),
    signal: AbortSignal.timeout(15_000)
  });

  const text = await res.text();
  let data: Record<string, unknown> | null = null;
  try {
    data = asRecord(JSON.parse(text));
  } catch {
    data = null;
  }

  if (!res.ok || !data) {
    const errCode = pickString(data?.error, data?.error_description);
    throw new Error(
      `Google OAuth ${operation} failed (HTTP ${res.status})${errCode ? `: ${errCode}` : ''}`
    );
  }

  const accessToken = pickString(data.access_token);
  if (!accessToken) {
    throw new Error('Google OAuth token response missing access_token');
  }

  const refreshToken = pickString(data.refresh_token);
  const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : Number(data.expires_in);
  const expiresAt =
    Number.isFinite(expiresIn) && expiresIn > 0
      ? new Date(Date.now() + expiresIn * 1000).toISOString()
      : undefined;

  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    tokenType: pickString(data.token_type),
    scope: pickString(data.scope)
  };
}

/** Exchange an OAuth 2.0 authorization code + PKCE `code_verifier` for access/refresh tokens. */
export async function exchangeGoogleOAuthCode(
  params: {
    code: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    codeVerifier: string;
  },
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<GoogleOAuthTokens> {
  const body = new URLSearchParams({
    code: params.code,
    client_id: params.clientId,
    client_secret: params.clientSecret,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
    grant_type: 'authorization_code'
  });
  return postGoogleTokenRequest(body, fetchImpl, 'token exchange');
}

/** Refresh a Google OAuth 2.0 access token using a stored `refresh_token`. */
export async function refreshGoogleOAuthToken(
  params: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
  },
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<GoogleOAuthTokens> {
  const body = new URLSearchParams({
    client_id: params.clientId,
    client_secret: params.clientSecret,
    refresh_token: params.refreshToken,
    grant_type: 'refresh_token'
  });
  return postGoogleTokenRequest(body, fetchImpl, 'token refresh');
}

/** Resolve a credential string and throw explicitly when an `"env:VAR_NAME"` target is unset. */
export function resolveConfiguredSecretOrThrow(
  raw: string,
  fieldName: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (!raw) return '';
  const resolved = resolveSecretValue(raw, env);
  if (!resolved && raw.startsWith('env:')) {
    const varName = raw.slice(4).trim();
    throw new Error(
      varName
        ? `Environment variable "${varName}" referenced by ${fieldName} is not set or empty.`
        : `Invalid empty env: reference in ${fieldName}.`
    );
  }
  return resolved;
}

async function fetchAuthorizedYouTubeChannels(
  accessToken: string,
  fetchImpl: typeof fetch
): Promise<YouTubeChannelInfo[]> {
  try {
    const res = await fetchImpl(
      'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
      {
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: 'application/json'
        },
        signal: AbortSignal.timeout(15_000)
      }
    );
    if (!res.ok) return [];
    const data = (await res.json()) as unknown;
    return extractYouTubeChannels(data);
  } catch {
    return [];
  }
}

function pinYouTubeChannelInConfig(
  configPath: string | undefined,
  profileName: string | undefined,
  channelId: string | undefined
): void {
  if (!configPath || !channelId || !fs.existsSync(configPath)) return;
  const cfg = loadConfig(configPath);
  const profile = getActiveProfile(cfg, profileName);
  let changed = false;
  for (const laneCfg of Object.values(profile.lanes)) {
    if (laneCfg.platform === 'youtube' && !laneCfg.channel_id) {
      laneCfg.channel_id = channelId;
      changed = true;
    }
  }
  if (changed) {
    saveConfig(configPath, cfg);
  }
}

/**
 * Run the end-to-end Guided YouTube OAuth2 flow:
 * 1) Reuse stored `client_id`/`client_secret` or open GCP deep links while watching `~/Downloads/client_secret_*.json`
 * 2) Start a loopback PKCE callback on `127.0.0.1` and open Google's OAuth consent URL
 * 3) Exchange the code with PKCE `code_verifier`, detect Brand Account channels, and store `0600` credentials.
 */
export async function runGuidedYouTubeOAuth(
  opts: GuidedYouTubeOAuthOptions
): Promise<GuidedYouTubeOAuthResult> {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const downloadsDir = opts.downloadsDir ?? path.join(os.homedir(), 'Downloads');
  const existingCreds = loadCredentials(opts.credentialsPath);

  const storedClientIdRaw = opts.clientId ?? existingCreds.youtube?.client_id ?? '';
  const storedClientSecretRaw = opts.clientSecret ?? existingCreds.youtube?.client_secret ?? '';
  let resolvedClientId = resolveConfiguredSecretOrThrow(
    storedClientIdRaw,
    'youtube.client_id',
    env
  );
  let resolvedClientSecret = resolveConfiguredSecretOrThrow(
    storedClientSecretRaw,
    'youtube.client_secret',
    env
  );

  let persistedClientId = storedClientIdRaw;
  let persistedClientSecret = storedClientSecretRaw;

  if (!resolvedClientId || !resolvedClientSecret) {
    const watchAbort = new AbortController();
    const watchPromise = watchDownloadsClientSecret(downloadsDir, timeoutMs, watchAbort.signal);
    watchPromise.catch(() => {});

    let imported: OAuthClientCredentials;
    try {
      opts.onStatus?.(
        `Enable YouTube Data API v3 & Analytics API, then download OAuth client JSON to ${downloadsDir}`
      );

      if (opts.openUrl) {
        await opts.openUrl(GCP_YOUTUBE_DEEP_LINKS.dataApi);
        await opts.openUrl(GCP_YOUTUBE_DEEP_LINKS.analyticsApi);
        await opts.openUrl(GCP_YOUTUBE_DEEP_LINKS.credentials);
        imported = await watchPromise;
      } else if (opts.driver) {
        const driver = opts.driver;
        // Keep dataApi, analyticsApi, and credentials tabs open while awaiting client_secret_*.json.
        imported = await driver.withTempPage(GCP_YOUTUBE_DEEP_LINKS.dataApi, async () =>
          driver.withTempPage(GCP_YOUTUBE_DEEP_LINKS.analyticsApi, async () =>
            driver.withTempPage(GCP_YOUTUBE_DEEP_LINKS.credentials, async () => watchPromise)
          )
        );
      } else {
        imported = await watchPromise;
      }
    } finally {
      watchAbort.abort();
    }

    resolvedClientId = imported.clientId;
    resolvedClientSecret = imported.clientSecret;
    persistedClientId = imported.clientId;
    persistedClientSecret = imported.clientSecret;
  }

  const { verifier, challenge, state } = generatePkcePair();
  const abortController = new AbortController();

  let resolveListening!: (redirectUri: string) => void;
  const listeningPromise = new Promise<string>((resolve) => {
    resolveListening = resolve;
  });

  const callbackPromise = runLocalOAuthCallback(
    state,
    opts.callbackPort ?? 0,
    timeoutMs,
    resolveListening,
    abortController.signal
  );
  callbackPromise.catch(() => {});

  const redirectUri = await Promise.race([
    listeningPromise,
    callbackPromise.then((res) => res.redirectUri)
  ]);
  const authUrl = buildGoogleOAuthAuthorizeUrl({
    clientId: resolvedClientId,
    redirectUri,
    challenge,
    state
  });

  let callbackResult: LocalOAuthCallbackResult;
  try {
    if (opts.openUrl) {
      await opts.openUrl(authUrl);
      callbackResult = await callbackPromise;
    } else if (opts.driver) {
      callbackResult = await opts.driver.withTempPage(authUrl, async () => callbackPromise);
    } else {
      opts.onStatus?.(`Open this URL to authorize YouTube access:\n${authUrl}`);
      callbackResult = await callbackPromise;
    }
  } catch (err) {
    abortController.abort();
    await callbackPromise.catch(() => {});
    throw err;
  }

  const tokens = await exchangeGoogleOAuthCode(
    {
      code: callbackResult.code,
      clientId: resolvedClientId,
      clientSecret: resolvedClientSecret,
      redirectUri: callbackResult.redirectUri,
      codeVerifier: verifier
    },
    fetchImpl
  );

  const channels = await fetchAuthorizedYouTubeChannels(tokens.accessToken, fetchImpl);
  const channelId =
    opts.channelId ??
    existingCreds.youtube?.channel_id ??
    channels[0]?.id;

  const nextCreds: CrealoopCredentials = {
    ...existingCreds,
    youtube: {
      ...existingCreds.youtube,
      client_id: persistedClientId,
      client_secret: persistedClientSecret,
      access_token: tokens.accessToken,
      ...(tokens.refreshToken
        ? { refresh_token: tokens.refreshToken }
        : existingCreds.youtube?.refresh_token
          ? { refresh_token: existingCreds.youtube.refresh_token }
          : {}),
      ...(tokens.expiresAt ? { expires_at: tokens.expiresAt } : {}),
      ...(channelId ? { channel_id: channelId } : {})
    }
  };
  saveCredentials(opts.credentialsPath, nextCreds, opts.platform);
  pinYouTubeChannelInConfig(opts.configPath, opts.profileName, channelId);

  return {
    ok: true,
    clientId: resolvedClientId,
    ...(channelId ? { channelId } : {}),
    channels,
    ...(tokens.expiresAt ? { expiresAt: tokens.expiresAt } : {})
  };
}
