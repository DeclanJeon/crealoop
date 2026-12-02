import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

/** Metadata returned by a Chromium CDP `/json/version` HTTP endpoint. */
export interface CdpVersionInfo {
  Browser?: string;
  'Protocol-Version'?: string;
  'User-Agent'?: string;
  'V8-Version'?: string;
  'WebKit-Version'?: string;
  webSocketDebuggerUrl?: string;
  [key: string]: unknown;
}

/** Target entry returned by a Chromium CDP `/json/list` or `/json/new` endpoint. */
export interface CdpTargetInfo {
  id: string;
  type?: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

/** Parsed JSON network response intercepted via CDP `Network` events. */
export interface JsonResponseEvent {
  url: string;
  status: number;
  headers?: Record<string, string>;
  data: unknown;
  rawBody?: string;
  requestId?: string;
}

/** Callback invoked when an intercepted network response matches `urlPattern`. */
export type JsonResponseHandler = (event: JsonResponseEvent) => void | Promise<void>;

/** Minimal WebSocket contract compatible with Node 20+ global `WebSocket` and test doubles. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
}

/** Constructor signature for `WebSocketLike`. */
export type WebSocketConstructor = new (url: string) => WebSocketLike;

/** Options for `launchIsolatedChrome()`. */
export interface LaunchChromeOptions {
  chromePath?: string;
  port?: number;
  host?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  spawnFn?: typeof spawn;
}

/** Handle to an isolated headed Chrome process launched for user authentication/collection. */
export interface LaunchChromeHandle {
  port: number;
  kill: () => void;
}

const DEFAULT_CDP_HOST = '127.0.0.1';
const DEFAULT_CDP_START_PORT = 9222;
const DEFAULT_CDP_END_PORT = 9229;

/** Query `http://<host>:<port>/json/version` and return parsed CDP metadata or `null`. */
export async function fetchCdpVersion(
  port: number,
  host: string = DEFAULT_CDP_HOST,
  timeoutMs: number = 400
): Promise<CdpVersionInfo | null> {
  try {
    const res = await fetch(`http://${host}:${port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, unknown>;
    if (
      !data ||
      typeof data !== 'object' ||
      (typeof data.webSocketDebuggerUrl !== 'string' && typeof data.Browser !== 'string')
    ) {
      return null;
    }
    return data as CdpVersionInfo;
  } catch {
    return null;
  }
}

/** Scan local CDP ports (default `9222~9229`) and return open endpoints in ascending order. */
export async function scanOpenCdpPorts(
  start: number = DEFAULT_CDP_START_PORT,
  end: number = DEFAULT_CDP_END_PORT,
  host: string = DEFAULT_CDP_HOST,
  timeoutMs: number = 400
): Promise<number[]> {
  if (end < start) return [];
  const candidates: number[] = [];
  for (let p = start; p <= end; p += 1) {
    candidates.push(p);
  }
  const results = await Promise.all(
    candidates.map(async (port) => ((await fetchCdpVersion(port, host, timeoutMs)) ? port : null))
  );
  return results.filter((port): port is number => port !== null).sort((a, b) => a - b);
}

/** Fetch open targets from `http://<host>:<port>/json/list`. */
export async function fetchCdpTargets(
  port: number,
  host: string = DEFAULT_CDP_HOST,
  timeoutMs: number = 1000
): Promise<CdpTargetInfo[]> {
  try {
    const res = await fetch(`http://${host}:${port}/json/list`, {
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) return [];
    const data = (await res.json()) as unknown;
    return Array.isArray(data) ? (data as CdpTargetInfo[]) : [];
  } catch {
    return [];
  }
}

/** Resolve an executable path from `PATH` or an explicit file path. */
export function findExecutableInPath(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!bin) return null;
  if (path.isAbsolute(bin) || bin.includes('/') || bin.includes('\\')) {
    try {
      const stat = fs.statSync(bin);
      if (!stat.isFile()) return null;
      fs.accessSync(bin, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
      return bin;
    } catch {
      return null;
    }
  }

  const pathEnv = env.PATH ?? env.Path ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    platform === 'win32'
      ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .filter(Boolean)
          .map((ext) => ext.toLowerCase())
      : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate =
        platform === 'win32' && !bin.toLowerCase().endsWith(ext)
          ? path.join(dir, `${bin}${ext}`)
          : path.join(dir, bin);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        fs.accessSync(candidate, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
        return candidate;
      } catch {
        // Continue scanning PATH entries.
      }
    }
  }
  return null;
}

/** Locate a system Chrome/Chromium/Edge/Brave executable across Linux, macOS, and Windows. */
export function findChromeExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | null {
  const envOverrides = [env.CHROME_PATH, env.CHROMIUM_PATH, env.BROWSER_PATH].filter(
    (v): v is string => Boolean(v && v.trim())
  );
  for (const candidate of envOverrides) {
    const found = findExecutableInPath(candidate.trim(), env, platform);
    if (found) return found;
  }

  const binNames =
    platform === 'win32'
      ? ['chrome', 'msedge', 'chromium']
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'msedge', 'brave-browser'];
  for (const name of binNames) {
    const found = findExecutableInPath(name, env, platform);
    if (found) return found;
  }

  const fixedPaths: string[] = [];
  if (platform === 'linux') {
    fixedPaths.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/opt/google/chrome/chrome'
    );
  } else if (platform === 'darwin') {
    fixedPaths.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    );
  } else if (platform === 'win32') {
    const bases = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(
      (v): v is string => Boolean(v)
    );
    for (const base of bases) {
      fixedPaths.push(
        path.win32.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.win32.join(base, 'Chromium', 'Application', 'chrome.exe'),
        path.win32.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
      );
    }
  }

  for (const candidate of fixedPaths) {
    const found = findExecutableInPath(candidate, env, platform);
    if (found) return found;
  }
  return null;
}

function getFreePort(host: string = DEFAULT_CDP_HOST): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate ephemeral TCP port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

/**
 * Launch a visible (headed) Chrome window with an isolated `--user-data-dir` profile
 * so `SingletonLock` conflicts with the user's daily browser are avoided.
 */
export async function launchIsolatedChrome(
  profileDir: string,
  url?: string,
  opts: LaunchChromeOptions = {}
): Promise<LaunchChromeHandle> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const host = opts.host ?? DEFAULT_CDP_HOST;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const chromePath = opts.chromePath ?? findChromeExecutable(env, platform);
  if (!chromePath) {
    throw new Error(
      'No Chrome/Chromium executable found. Install Chrome or set CHROME_PATH to launch an isolated browser.'
    );
  }

  fs.mkdirSync(profileDir, { recursive: true });
  const port = opts.port ?? (await getFreePort(host));
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check'
  ];
  if (url) {
    args.push(url);
  }

  const spawnImpl = opts.spawnFn ?? spawn;
  const child = spawnImpl(chromePath, args, {
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  // Drain child streams so pipe buffers never stall the browser process.
  child.stdout?.on('data', () => {});
  child.stderr?.on('data', () => {});

  let exited = false;
  let exitDetail = '';
  let spawnError: Error | null = null;
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    exited = true;
    exitDetail = `code=${code ?? 'null'} signal=${signal ?? 'null'}`;
  };
  const onError = (err: Error) => {
    if (!spawnError) {
      spawnError = err;
    }
  };
  child.once('exit', onExit);
  child.on('error', onError);

  const kill = () => {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore errors if process already exited.
    }
  };

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const err = spawnError as Error | null;
    if (err) {
      child.off('exit', onExit);
      kill();
      throw new Error(`Failed to spawn isolated Chrome: ${err.message}`);
    }
    if (exited) {
      child.off('exit', onExit);
      throw new Error(`Isolated Chrome exited before CDP became ready (${exitDetail})`);
    }
    const version = await fetchCdpVersion(port, host, 350);
    if (version) {
      child.off('exit', onExit);
      return { port, kill };
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  child.off('exit', onExit);
  kill();
  throw new Error(`Timed out waiting for isolated Chrome CDP endpoint on ${host}:${port}`);
}

/** Match a URL against a substring or RegExp pattern without stateful `/g` lastIndex drift. */
export function matchesUrlPattern(url: string, pattern: string | RegExp): boolean {
  if (typeof pattern === 'string') {
    return url.includes(pattern);
  }
  if (pattern.global || pattern.sticky) {
    pattern.lastIndex = 0;
  }
  return pattern.test(url);
}

/** Decode base64 (if flagged), strip common XSSI prefixes, and parse a JSON payload. */
export function parseJsonBody(rawBody: string, base64Encoded: boolean = false): unknown {
  const text = base64Encoded ? Buffer.from(rawBody, 'base64').toString('utf8') : rawBody;
  let trimmed = text.trimStart();
  if (trimmed.startsWith(")]}'")) {
    const newlineIdx = trimmed.indexOf('\n');
    trimmed = newlineIdx >= 0 ? trimmed.slice(newlineIdx + 1).trimStart() : '';
  } else if (trimmed.startsWith('for (;;);')) {
    trimmed = trimmed.slice('for (;;);'.length).trimStart();
  }
  return JSON.parse(trimmed);
}

async function decodeWsMessageData(data: unknown): Promise<string> {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  if (data && typeof (data as { text?: () => Promise<string> }).text === 'function') {
    return (data as { text: () => Promise<string> }).text();
  }
  return String(data ?? '');
}

type CdpEventListener = (params: Record<string, unknown>, sessionId?: string) => void;

/** Native WebSocket JSON-RPC client for Chrome DevTools Protocol (Node >= 20). */
export class CdpClient {
  private readonly ws: WebSocketLike;
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly listeners = new Map<string, Set<CdpEventListener>>();

  private constructor(ws: WebSocketLike) {
    this.ws = ws;
    ws.addEventListener('message', (event: { data: unknown }) => {
      void this.handleMessage(event.data);
    });
    ws.addEventListener('close', () => {
      this.handleClose(new Error('CDP WebSocket connection closed'));
    });
  }

  /** Connect to a CDP browser or page `webSocketDebuggerUrl`. */
  static async connect(
    wsUrl: string,
    opts?: { timeoutMs?: number; WebSocketImpl?: WebSocketConstructor }
  ): Promise<CdpClient> {
    const WsCtor =
      opts?.WebSocketImpl ?? (globalThis as unknown as { WebSocket?: WebSocketConstructor }).WebSocket;
    if (!WsCtor) {
      throw new Error('Global WebSocket is unavailable; Node.js >= 20 is required for native CDP.');
    }

    const timeoutMs = opts?.timeoutMs ?? 10_000;
    const ws = new WsCtor(wsUrl);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        cleanup();
        try {
          ws.close();
        } catch {
          // Ignore close errors during connect timeout.
        }
        reject(new Error(`Timed out connecting to CDP WebSocket: ${wsUrl}`));
      }, timeoutMs);

      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onError = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        const message = err instanceof Error ? err.message : 'WebSocket connection failed';
        reject(new Error(`CDP WebSocket error: ${message}`));
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`CDP WebSocket closed before open: ${wsUrl}`));
      };

      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onClose);
      };

      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    });

    return new CdpClient(ws);
  }

  private async handleMessage(rawData: unknown): Promise<void> {
    try {
      const text = await decodeWsMessageData(rawData);
      const msg = JSON.parse(text) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        sessionId?: string;
        result?: unknown;
        error?: { code?: number; message?: string };
      };

      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(
            new Error(`CDP error (${msg.error.code ?? 'unknown'}): ${msg.error.message ?? 'failed'}`)
          );
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      if (typeof msg.method === 'string') {
        const set = this.listeners.get(msg.method);
        if (!set) return;
        for (const listener of [...set]) {
          try {
            listener(msg.params ?? {}, msg.sessionId);
          } catch {
            // Isolate event listener errors from the CDP message loop.
          }
        }
      }
    } catch {
      // Ignore malformed frames cleanly.
    }
  }

  private handleClose(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.listeners.clear();
  }

  /** Send a CDP command and await its JSON-RPC result. */
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs: number = 15_000
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`CDP connection is closed (cannot call ${method})`));
    }
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) payload.params = params;
    if (sessionId !== undefined) payload.sessionId = sessionId;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer
      });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Subscribe to a CDP protocol event and return an unsubscribe function. */
  on(event: string, listener: CdpEventListener): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.listeners.delete(event);
      }
    };
  }

  /** Close the underlying WebSocket connection and reject any in-flight requests. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.handleClose(new Error('CDP client closed'));
    try {
      this.ws.close(1000, 'done');
    } catch {
      // Ignore WebSocket close errors.
    }
  }
}

interface TrackedJsonHandler {
  pattern: string | RegExp;
  handler: JsonResponseHandler;
}

interface PendingNetworkResponse {
  url: string;
  status: number;
  headers?: Record<string, string>;
}

/** Page abstraction backed by a `CdpClient` target/session with `Network` JSON interception. */
export class CdpBrowserPage {
  private readonly client: CdpClient;
  private readonly targetId?: string;
  private readonly sessionId?: string;
  private readonly closeClientOnClose: boolean;
  private domainsPromise?: Promise<void>;
  private networkAttached = false;
  private closed = false;
  private readonly jsonHandlers = new Set<TrackedJsonHandler>();
  private readonly pendingResponses = new Map<string, PendingNetworkResponse>();
  private readonly networkUnsubs: Array<() => void> = [];

  constructor(
    client: CdpClient,
    opts: { targetId?: string; sessionId?: string; closeClientOnClose?: boolean } = {}
  ) {
    this.client = client;
    this.targetId = opts.targetId;
    this.sessionId = opts.sessionId;
    this.closeClientOnClose = opts.closeClientOnClose ?? false;
  }

  private ensureDomainsEnabled(): Promise<void> {
    if (!this.domainsPromise) {
      this.domainsPromise = (async () => {
        await this.client.send('Page.enable', {}, this.sessionId);
        await this.client.send('Runtime.enable', {}, this.sessionId);
        await this.client.send('Network.enable', {}, this.sessionId);
      })().catch((err) => {
        this.domainsPromise = undefined;
        throw err;
      });
    }
    return this.domainsPromise;
  }

  private matchesSession(eventSessionId?: string): boolean {
    if (!this.sessionId) return true;
    return !eventSessionId || eventSessionId === this.sessionId;
  }

  private ensureNetworkListeners(): void {
    if (this.networkAttached) return;
    this.networkAttached = true;

    const unsubReceived = this.client.on('Network.responseReceived', (params, sid) => {
      if (!this.matchesSession(sid) || this.jsonHandlers.size === 0) return;
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const response = params.response as
        | { url?: string; status?: number; headers?: Record<string, string> }
        | undefined;
      if (!requestId || !response?.url) return;

      const url = response.url;
      const hasMatch = [...this.jsonHandlers].some((entry) => matchesUrlPattern(url, entry.pattern));
      if (!hasMatch) return;

      this.pendingResponses.set(requestId, {
        url,
        status: typeof response.status === 'number' ? response.status : 0,
        headers: response.headers
      });
    });

    const unsubFinished = this.client.on('Network.loadingFinished', (params, sid) => {
      if (!this.matchesSession(sid)) return;
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      const meta = this.pendingResponses.get(requestId);
      if (!meta) return;
      this.pendingResponses.delete(requestId);
      void this.dispatchResponseBody(requestId, meta);
    });

    const unsubFailed = this.client.on('Network.loadingFailed', (params, sid) => {
      if (!this.matchesSession(sid)) return;
      const requestId = typeof params.requestId === 'string' ? params.requestId : '';
      this.pendingResponses.delete(requestId);
    });

    this.networkUnsubs.push(unsubReceived, unsubFinished, unsubFailed);
  }

  private async dispatchResponseBody(
    requestId: string,
    meta: PendingNetworkResponse
  ): Promise<void> {
    if (this.closed || this.jsonHandlers.size === 0) return;
    try {
      const bodyResult = await this.client.send<{ body?: string; base64Encoded?: boolean }>(
        'Network.getResponseBody',
        { requestId },
        this.sessionId
      );
      if (!bodyResult || typeof bodyResult.body !== 'string') return;
      const data = parseJsonBody(bodyResult.body, Boolean(bodyResult.base64Encoded));
      const event: JsonResponseEvent = {
        url: meta.url,
        status: meta.status,
        headers: meta.headers,
        data,
        rawBody: bodyResult.base64Encoded
          ? Buffer.from(bodyResult.body, 'base64').toString('utf8')
          : bodyResult.body,
        requestId
      };
      for (const entry of [...this.jsonHandlers]) {
        if (matchesUrlPattern(meta.url, entry.pattern)) {
          try {
            await entry.handler(event);
          } catch {
            // Isolate user handler failures from background CDP interception.
          }
        }
      }
    } catch {
      // Non-JSON payloads or evicted bodies are safely ignored.
    }
  }

  /** Navigate the target page to `url` and wait for load completion. */
  async goto(url: string, opts: { timeoutMs?: number } = {}): Promise<void> {
    await this.ensureDomainsEnabled();
    const timeoutMs = opts.timeoutMs ?? 30_000;

    let resolveLoad!: () => void;
    const loadPromise = new Promise<void>((resolve) => {
      resolveLoad = resolve;
    });
    const unsubLoad = this.client.on('Page.loadEventFired', (_params, sid) => {
      if (this.matchesSession(sid)) {
        resolveLoad();
      }
    });
    const timer = setTimeout(resolveLoad, timeoutMs);

    try {
      const navResult = await this.client.send<{ errorText?: string }>(
        'Page.navigate',
        { url },
        this.sessionId,
        timeoutMs
      );
      if (navResult?.errorText) {
        throw new Error(`Navigation to ${url} failed: ${navResult.errorText}`);
      }
      await loadPromise;
    } finally {
      clearTimeout(timer);
      unsubLoad();
    }
  }

  /** Evaluate an expression or function inside the page context and return its JSON value. */
  async evaluate<T = unknown>(
    fnOrExpression: string | ((...args: any[]) => T),
    ...args: any[]
  ): Promise<T> {
    await this.ensureDomainsEnabled();
    const expression =
      typeof fnOrExpression === 'function'
        ? `(${fnOrExpression.toString()})(...${JSON.stringify(args)})`
        : fnOrExpression;

    const evalRes = await this.client.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: true
      },
      this.sessionId
    );

    if (evalRes?.exceptionDetails) {
      const detail =
        evalRes.exceptionDetails.exception?.description ??
        evalRes.exceptionDetails.text ??
        'Evaluation failed';
      throw new Error(`CDP Runtime.evaluate error: ${detail}`);
    }
    return evalRes?.result?.value as T;
  }

  /** Read the current `window.location.href` of the page. */
  async url(): Promise<string> {
    const val = await this.evaluate<string>('window.location.href');
    return typeof val === 'string' ? val : '';
  }

  /** Read `document.title` of the page. */
  async title(): Promise<string> {
    const val = await this.evaluate<string>('document.title');
    return typeof val === 'string' ? val : '';
  }

  /** Read visible `document.body.innerText` of the page. */
  async bodyText(): Promise<string> {
    const val = await this.evaluate<string>('document.body ? document.body.innerText : ""');
    return typeof val === 'string' ? val : '';
  }

  /** Intercept matching JSON responses via CDP `Network` events and return an unsubscribe callback. */
  onJsonResponse(urlPattern: string | RegExp, handler: JsonResponseHandler): () => void {
    this.ensureNetworkListeners();
    void this.ensureDomainsEnabled().catch(() => {});
    const entry: TrackedJsonHandler = { pattern: urlPattern, handler };
    this.jsonHandlers.add(entry);
    return () => {
      this.jsonHandlers.delete(entry);
    };
  }

  /** Close the CDP target/tab and release associated event listeners. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const unsub of this.networkUnsubs.splice(0)) {
      unsub();
    }
    this.jsonHandlers.clear();
    this.pendingResponses.clear();

    if (this.targetId) {
      try {
        await this.client.send('Target.closeTarget', { targetId: this.targetId });
      } catch {
        // Ignore target close errors if tab was already closed.
      }
    }
    if (this.closeClientOnClose) {
      await this.client.close();
    }
  }
}
