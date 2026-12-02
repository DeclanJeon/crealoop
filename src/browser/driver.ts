import { execFile } from 'node:child_process';
import { resolveCrealoopPaths } from '../core/paths.js';
import type { BrowserDriverKind } from '../types.js';
import {
  CdpBrowserPage,
  CdpClient,
  fetchCdpVersion,
  findChromeExecutable,
  findExecutableInPath,
  launchIsolatedChrome,
  matchesUrlPattern,
  parseJsonBody,
  scanOpenCdpPorts,
  type JsonResponseEvent,
  type JsonResponseHandler,
  type LaunchChromeHandle,
  type LaunchChromeOptions,
  type WebSocketConstructor
} from './cdp-client.js';

export {
  CdpBrowserPage,
  CdpClient,
  fetchCdpVersion,
  findChromeExecutable,
  launchIsolatedChrome,
  scanOpenCdpPorts,
  type JsonResponseEvent,
  type JsonResponseHandler,
  type LaunchChromeHandle,
  type LaunchChromeOptions
};

/** Read-only page interface exposed to platform collectors and auth session checks. */
export interface BrowserPage {
  goto(url: string, opts?: { timeoutMs?: number }): Promise<void>;
  evaluate<T = unknown>(fnOrExpression: string | ((...args: any[]) => T), ...args: any[]): Promise<T>;
  url(): Promise<string>;
  title(): Promise<string>;
  bodyText(): Promise<string>;
  onJsonResponse(urlPattern: string | RegExp, handler: JsonResponseHandler): () => void;
  close(): Promise<void>;
}

/** Unified browser driver contract supporting native CDP and optional external drivers. */
export interface BrowserDriver {
  readonly kind: Exclude<BrowserDriverKind, 'auto'>;
  withTempPage<T>(url: string, fn: (page: BrowserPage) => Promise<T>): Promise<T>;
  onJsonResponse(urlPattern: string | RegExp, handler: JsonResponseHandler): () => void;
  waitForLoggedIn(
    checkFn: (page?: BrowserPage) => Promise<boolean> | boolean,
    timeoutMs?: number,
    pollIntervalMs?: number
  ): Promise<boolean>;
  close?(): Promise<void>;
}

/** Structural subset of `playwright-core` needed for optional dynamic loading. */
export interface PlaywrightPageLike {
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  evaluate<T = unknown>(fnOrExpr: string | ((...args: any[]) => T), arg?: unknown): Promise<T>;
  url(): string;
  title(): Promise<string>;
  on(event: string, listener: (...args: any[]) => void): void;
  off?(event: string, listener: (...args: any[]) => void): void;
  removeListener?(event: string, listener: (...args: any[]) => void): void;
  close(): Promise<void>;
}

/** Structural subset of a Playwright `BrowserContext`. */
export interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
}

/** Structural subset of a Playwright `Browser`. */
export interface PlaywrightBrowserLike {
  contexts(): PlaywrightContextLike[];
  newContext?(): Promise<PlaywrightContextLike>;
  close(): Promise<void>;
}

/** Structural subset of `playwright-core` module exports. */
export interface PlaywrightCoreLike {
  chromium: {
    connectOverCDP(endpointURL: string): Promise<PlaywrightBrowserLike>;
    launchPersistentContext(
      userDataDir: string,
      opts?: { headless?: boolean }
    ): Promise<PlaywrightContextLike>;
  };
}

/** Injectable command runner signature for CLI-backed optional browser drivers. */
export type CliCommandRunner = (
  bin: string,
  args: string[],
  opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }
) => Promise<string>;

/** Configuration options for `CdpDriver` and `createBrowserDriver()`. */
export interface CreateBrowserDriverOptions {
  cdpPort?: number;
  host?: string;
  cdpPortRange?: [number, number];
  profileDir?: string;
  autoLaunch?: boolean;
  chromePath?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  openPage?: (url: string) => Promise<BrowserPage>;
  WebSocketImpl?: WebSocketConstructor;
  playwrightLoader?: () => Promise<PlaywrightCoreLike>;
  agbrowseBin?: string;
  obscuraBin?: string;
  commandRunner?: CliCommandRunner;
}

interface DriverListenerEntry {
  pattern: string | RegExp;
  handler: JsonResponseHandler;
}

async function pollWaitForLoggedIn(
  getActivePage: () => BrowserPage | undefined,
  checkFn: (page?: BrowserPage) => Promise<boolean> | boolean,
  timeoutMs: number = 120_000,
  pollIntervalMs: number = 1000
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    try {
      const ok = await checkFn(getActivePage());
      if (ok) return true;
    } catch {
      // Transient navigation/DOM errors during user login are expected; keep polling.
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await new Promise((r) => setTimeout(r, Math.min(Math.max(1, pollIntervalMs), remaining)));
  }
}

async function withManagedTempPage<T>(
  page: BrowserPage,
  url: string,
  driverListeners: Set<DriverListenerEntry>,
  activePages: Set<BrowserPage>,
  fn: (page: BrowserPage) => Promise<T>
): Promise<T> {
  const unsubs: Array<() => void> = [];
  activePages.add(page);
  try {
    if (typeof page.onJsonResponse === 'function') {
      for (const entry of driverListeners) {
        unsubs.push(page.onJsonResponse(entry.pattern, entry.handler));
      }
    }
    await page.goto(url);
    return await fn(page);
  } finally {
    activePages.delete(page);
    for (const unsub of unsubs) {
      try {
        unsub();
      } catch {
        // Ignore listener cleanup errors.
      }
    }
    await page.close();
  }
}

/** Built-in Chromium DevTools Protocol driver using Node's native WebSocket and `fetch`. */
export class CdpDriver implements BrowserDriver {
  readonly kind = 'cdp' as const;
  private readonly opts: CreateBrowserDriverOptions;
  private readonly jsonListeners = new Set<DriverListenerEntry>();
  private readonly activePages = new Set<BrowserPage>();
  private resolvedPort?: number;
  private launchedChrome?: LaunchChromeHandle;

  constructor(opts: CreateBrowserDriverOptions = {}) {
    this.opts = opts;
    if (opts.cdpPort !== undefined) {
      this.resolvedPort = opts.cdpPort;
    }
  }

  private async ensurePort(): Promise<number> {
    const host = this.opts.host ?? '127.0.0.1';
    if (this.resolvedPort !== undefined) {
      const info = await fetchCdpVersion(this.resolvedPort, host, 400);
      if (info) return this.resolvedPort;
      this.resolvedPort = undefined;
    }

    const [start, end] = this.opts.cdpPortRange ?? [9222, 9229];
    const openPorts = await scanOpenCdpPorts(start, end, host);
    if (openPorts.length > 0) {
      this.resolvedPort = openPorts[0];
      return this.resolvedPort;
    }

    if (this.opts.autoLaunch === false) {
      throw new Error(`No open CDP port found in range ${start}~${end} and autoLaunch is disabled.`);
    }

    const profileDir =
      this.opts.profileDir ??
      resolveCrealoopPaths({ env: this.opts.env, platform: this.opts.platform }).browserProfileDir;
    this.launchedChrome = await launchIsolatedChrome(profileDir, undefined, {
      chromePath: this.opts.chromePath ?? undefined,
      host,
      env: this.opts.env,
      platform: this.opts.platform
    });
    this.resolvedPort = this.launchedChrome.port;
    return this.resolvedPort;
  }

  private async openRealCdpPage(): Promise<BrowserPage> {
    const host = this.opts.host ?? '127.0.0.1';
    const port = await this.ensurePort();
    const version = await fetchCdpVersion(port, host, 1000);
    if (!version?.webSocketDebuggerUrl) {
      throw new Error(`CDP endpoint on ${host}:${port} did not return webSocketDebuggerUrl.`);
    }

    const client = await CdpClient.connect(version.webSocketDebuggerUrl, {
      WebSocketImpl: this.opts.WebSocketImpl
    });

    try {
      const { targetId } = await client.send<{ targetId: string }>('Target.createTarget', {
        url: 'about:blank'
      });
      const { sessionId } = await client.send<{ sessionId: string }>('Target.attachToTarget', {
        targetId,
        flatten: true
      });
      return new CdpBrowserPage(client, { targetId, sessionId, closeClientOnClose: true });
    } catch (err) {
      await client.close();
      throw err;
    }
  }

  /** Open a temporary tab at `url`, run `fn(page)`, and always close the tab in `finally`. */
  async withTempPage<T>(url: string, fn: (page: BrowserPage) => Promise<T>): Promise<T> {
    const page = this.opts.openPage
      ? await this.opts.openPage(url)
      : await this.openRealCdpPage();
    return withManagedTempPage(page, url, this.jsonListeners, this.activePages, fn);
  }

  /** Register a driver-wide JSON network response interceptor attached to opened temp pages. */
  onJsonResponse(urlPattern: string | RegExp, handler: JsonResponseHandler): () => void {
    const entry: DriverListenerEntry = { pattern: urlPattern, handler };
    this.jsonListeners.add(entry);
    return () => {
      this.jsonListeners.delete(entry);
    };
  }

  /** Poll `checkFn` until login succeeds or `timeoutMs` expires. */
  waitForLoggedIn(
    checkFn: (page?: BrowserPage) => Promise<boolean> | boolean,
    timeoutMs: number = 120_000,
    pollIntervalMs: number = 1000
  ): Promise<boolean> {
    return pollWaitForLoggedIn(
      () => [...this.activePages].at(-1),
      checkFn,
      timeoutMs,
      pollIntervalMs
    );
  }

  /** Terminate any isolated Chrome process spawned by this driver instance. */
  async close(): Promise<void> {
    if (this.launchedChrome) {
      this.launchedChrome.kill();
      this.launchedChrome = undefined;
    }
    this.resolvedPort = undefined;
  }
}

async function defaultPlaywrightLoader(): Promise<PlaywrightCoreLike> {
  const moduleName = 'playwright-core';
  try {
    return (await import(moduleName)) as PlaywrightCoreLike;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Optional dependency "playwright-core" is not available (${reason}). Install it or use browser_driver: "cdp".`
    );
  }
}

/** Optional `playwright-core` driver adapter (loaded dynamically only when selected). */
export class PlaywrightDriver implements BrowserDriver {
  readonly kind = 'playwright' as const;
  private readonly pw: PlaywrightCoreLike;
  private readonly opts: CreateBrowserDriverOptions;
  private readonly jsonListeners = new Set<DriverListenerEntry>();
  private readonly activePages = new Set<BrowserPage>();
  private browser?: PlaywrightBrowserLike;
  private context?: PlaywrightContextLike;
  private ownsContext = false;

  constructor(pw: PlaywrightCoreLike, opts: CreateBrowserDriverOptions = {}) {
    this.pw = pw;
    this.opts = opts;
  }

  private async ensureContext(): Promise<PlaywrightContextLike> {
    if (this.context) return this.context;

    const host = this.opts.host ?? '127.0.0.1';
    let port = this.opts.cdpPort;
    if (port === undefined) {
      const [start, end] = this.opts.cdpPortRange ?? [9222, 9229];
      const open = await scanOpenCdpPorts(start, end, host);
      if (open.length > 0) port = open[0];
    }

    if (port !== undefined) {
      this.browser = await this.pw.chromium.connectOverCDP(`http://${host}:${port}`);
      const existing = this.browser.contexts();
      if (existing.length > 0) {
        this.context = existing[0];
        this.ownsContext = false;
      } else if (typeof this.browser.newContext === 'function') {
        this.context = await this.browser.newContext();
        this.ownsContext = true;
      } else {
        throw new Error('Playwright CDP browser returned no contexts and no newContext().');
      }
      return this.context;
    }

    const profileDir =
      this.opts.profileDir ??
      resolveCrealoopPaths({ env: this.opts.env, platform: this.opts.platform }).browserProfileDir;
    this.context = await this.pw.chromium.launchPersistentContext(profileDir, { headless: false });
    this.ownsContext = true;
    return this.context;
  }

  private adaptPage(pwPage: PlaywrightPageLike): BrowserPage {
    return {
      goto: async (url, opts) => {
        await pwPage.goto(url, { waitUntil: 'domcontentloaded', timeout: opts?.timeoutMs ?? 30_000 });
      },
      evaluate: async <T = unknown>(
        fnOrExpr: string | ((...args: any[]) => T),
        ...args: any[]
      ): Promise<T> => {
        if (typeof fnOrExpr === 'function' && args.length > 1) {
          const expr = `(${fnOrExpr.toString()})(...${JSON.stringify(args)})`;
          return pwPage.evaluate<T>(expr);
        }
        return pwPage.evaluate<T>(fnOrExpr as any, args[0]);
      },
      url: async () => pwPage.url(),
      title: async () => pwPage.title(),
      bodyText: async () =>
        pwPage.evaluate<string>('document.body ? document.body.innerText : ""'),
      onJsonResponse: (urlPattern, handler) => {
        const listener = async (res: {
          url?: () => string;
          status?: () => number;
          headers?: () => Record<string, string>;
          json?: () => Promise<unknown>;
          text?: () => Promise<string>;
        }) => {
          const resUrl = typeof res.url === 'function' ? res.url() : '';
          if (!resUrl || !matchesUrlPattern(resUrl, urlPattern)) return;
          try {
            let data: unknown;
            let rawBody: string | undefined;
            if (typeof res.text === 'function') {
              rawBody = await res.text();
              data = parseJsonBody(rawBody, false);
            } else if (typeof res.json === 'function') {
              data = await res.json();
            } else {
              return;
            }
            await handler({
              url: resUrl,
              status: typeof res.status === 'function' ? res.status() : 0,
              headers: typeof res.headers === 'function' ? res.headers() : undefined,
              data,
              rawBody
            });
          } catch {
            // Non-JSON responses are ignored cleanly.
          }
        };
        pwPage.on('response', listener);
        return () => {
          if (typeof pwPage.off === 'function') {
            pwPage.off('response', listener);
          } else if (typeof pwPage.removeListener === 'function') {
            pwPage.removeListener('response', listener);
          }
        };
      },
      close: () => pwPage.close()
    };
  }

  /** Open a temporary Playwright page at `url`, run `fn(page)`, and close it in `finally`. */
  async withTempPage<T>(url: string, fn: (page: BrowserPage) => Promise<T>): Promise<T> {
    const ctx = await this.ensureContext();
    const rawPage = await ctx.newPage();
    const page = this.adaptPage(rawPage);
    return withManagedTempPage(page, url, this.jsonListeners, this.activePages, fn);
  }

  /** Register a driver-wide JSON network response interceptor attached to opened temp pages. */
  onJsonResponse(urlPattern: string | RegExp, handler: JsonResponseHandler): () => void {
    const entry: DriverListenerEntry = { pattern: urlPattern, handler };
    this.jsonListeners.add(entry);
    return () => {
      this.jsonListeners.delete(entry);
    };
  }

  /** Poll `checkFn` until login succeeds or `timeoutMs` expires. */
  waitForLoggedIn(
    checkFn: (page?: BrowserPage) => Promise<boolean> | boolean,
    timeoutMs: number = 120_000,
    pollIntervalMs: number = 1000
  ): Promise<boolean> {
    return pollWaitForLoggedIn(
      () => [...this.activePages].at(-1),
      checkFn,
      timeoutMs,
      pollIntervalMs
    );
  }

  /** Close Playwright browser/context resources opened by this driver. */
  async close(): Promise<void> {
    if (this.ownsContext && this.context) {
      await this.context.close();
    }
    this.context = undefined;
    if (this.browser) {
      await this.browser.close();
      this.browser = undefined;
    }
  }
}

function defaultCliRunner(
  bin: string,
  args: string[],
  opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { timeout: opts?.timeoutMs ?? 30_000, env: opts?.env ?? process.env, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`${bin} failed: ${stderr.trim() || err.message}`));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

function buildEvalExpression<T>(fnOrExpression: string | ((...args: any[]) => T), args: any[]): string {
  if (typeof fnOrExpression === 'function') {
    return `(${fnOrExpression.toString()})(...${JSON.stringify(args)})`;
  }
  return fnOrExpression;
}

class CliBackedDriver implements BrowserDriver {
  readonly kind: 'agbrowse' | 'obscura';
  private readonly binPath: string;
  private readonly runner: CliCommandRunner;
  private readonly buildEvalArgs: (url: string, expression: string) => string[];
  private readonly env?: NodeJS.ProcessEnv;
  private readonly activePages = new Set<BrowserPage>();
  private readonly jsonListeners = new Set<DriverListenerEntry>();

  constructor(opts: {
    kind: 'agbrowse' | 'obscura';
    binPath: string;
    runner: CliCommandRunner;
    buildEvalArgs: (url: string, expression: string) => string[];
    env?: NodeJS.ProcessEnv;
  }) {
    this.kind = opts.kind;
    this.binPath = opts.binPath;
    this.runner = opts.runner;
    this.buildEvalArgs = opts.buildEvalArgs;
    this.env = opts.env;
  }

  async withTempPage<T>(url: string, fn: (page: BrowserPage) => Promise<T>): Promise<T> {
    let currentUrl = url;
    let closed = false;
    const page: BrowserPage = {
      goto: async (nextUrl) => {
        currentUrl = nextUrl;
      },
      evaluate: async <R = unknown>(
        fnOrExpr: string | ((...args: any[]) => R),
        ...args: any[]
      ): Promise<R> => {
        if (closed) throw new Error(`${this.kind} page is closed`);
        const expr = buildEvalExpression(fnOrExpr, args);
        const stdout = await this.runner(this.binPath, this.buildEvalArgs(currentUrl, expr), {
          env: this.env
        });
        const trimmed = stdout.trim();
        if (!trimmed) return undefined as R;
        try {
          return JSON.parse(trimmed) as R;
        } catch {
          return trimmed as unknown as R;
        }
      },
      url: async () => {
        const res = await page.evaluate<{ url?: string } | string>(
          '(function(){return {url:location.href,title:document.title,text:document.body?document.body.innerText:""};})()'
        );
        if (res && typeof res === 'object' && typeof res.url === 'string') return res.url;
        return typeof res === 'string' ? res : currentUrl;
      },
      title: async () => {
        const res = await page.evaluate<{ title?: string } | string>(
          '(function(){return {url:location.href,title:document.title,text:document.body?document.body.innerText:""};})()'
        );
        if (res && typeof res === 'object' && typeof res.title === 'string') return res.title;
        return typeof res === 'string' ? res : '';
      },
      bodyText: async () => {
        const res = await page.evaluate<{ text?: string } | string>(
          '(function(){return {url:location.href,title:document.title,text:document.body?document.body.innerText:""};})()'
        );
        if (res && typeof res === 'object' && typeof res.text === 'string') return res.text;
        return typeof res === 'string' ? res : '';
      },
      onJsonResponse: () => () => {},
      close: async () => {
        closed = true;
      }
    };

    return withManagedTempPage(page, url, this.jsonListeners, this.activePages, fn);
  }

  onJsonResponse(urlPattern: string | RegExp, handler: JsonResponseHandler): () => void {
    const entry: DriverListenerEntry = { pattern: urlPattern, handler };
    this.jsonListeners.add(entry);
    return () => {
      this.jsonListeners.delete(entry);
    };
  }

  waitForLoggedIn(
    checkFn: (page?: BrowserPage) => Promise<boolean> | boolean,
    timeoutMs: number = 120_000,
    pollIntervalMs: number = 1000
  ): Promise<boolean> {
    return pollWaitForLoggedIn(
      () => [...this.activePages].at(-1),
      checkFn,
      timeoutMs,
      pollIntervalMs
    );
  }
}

function resolveOptionalBinary(
  explicitBin: string | undefined,
  envKey: string,
  defaultName: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): string | null {
  const candidates = [explicitBin, env[envKey], defaultName].filter(
    (v): v is string => Boolean(v && v.trim())
  );
  for (const candidate of candidates) {
    const resolved = findExecutableInPath(candidate.trim(), env, platform);
    if (resolved) return resolved;
  }
  return null;
}

/** Optional CLI-backed driver for `agbrowse` when installed on PATH. */
export class AgbrowseDriver extends CliBackedDriver {
  constructor(binPath: string, opts: CreateBrowserDriverOptions = {}) {
    super({
      kind: 'agbrowse',
      binPath,
      runner: opts.commandRunner ?? defaultCliRunner,
      buildEvalArgs: (url, expression) => ['eval', url, expression],
      env: opts.env
    });
  }
}

/** Optional CLI-backed driver for `obscura` (`obscura fetch --eval`) when installed on PATH. */
export class ObscuraDriver extends CliBackedDriver {
  constructor(binPath: string, opts: CreateBrowserDriverOptions = {}) {
    super({
      kind: 'obscura',
      binPath,
      runner: opts.commandRunner ?? defaultCliRunner,
      buildEvalArgs: (url, expression) => ['fetch', url, '--eval', expression, '--timeout', '30', '--quiet'],
      env: opts.env
    });
  }
}

/** Detect which `BrowserDriver` backends are currently available in this environment. */
export async function detectAvailableBrowserDrivers(
  opts: CreateBrowserDriverOptions = {}
): Promise<Array<Exclude<BrowserDriverKind, 'auto'>>> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const available: Array<Exclude<BrowserDriverKind, 'auto'>> = [];

  const [start, end] = opts.cdpPortRange ?? [9222, 9229];
  const openPorts = await scanOpenCdpPorts(start, end, opts.host ?? '127.0.0.1', 250);
  const chromeAvailable =
    opts.chromePath === null
      ? false
      : Boolean(opts.chromePath || findChromeExecutable(env, platform));
  if (opts.openPage || openPorts.length > 0 || (opts.autoLaunch !== false && chromeAvailable)) {
    available.push('cdp');
  }

  try {
    await (opts.playwrightLoader ?? defaultPlaywrightLoader)();
    available.push('playwright');
  } catch {
    // Optional playwright-core not installed.
  }

  if (
    opts.agbrowseBin ||
    resolveOptionalBinary(undefined, 'AGBROWSE_BIN', 'agbrowse', env, platform)
  ) {
    available.push('agbrowse');
  }

  if (
    opts.obscuraBin ||
    resolveOptionalBinary(undefined, 'OBSCURA_BIN', 'obscura', env, platform)
  ) {
    available.push('obscura');
  }

  return available;
}

/**
 * Instantiate a `BrowserDriver` for the requested kind (`auto`, `cdp`, `playwright`, `agbrowse`, `obscura`).
 * Built-in Chrome+CDP (`cdp`) is preferred under `auto`, while `playwright-core` is dynamically imported
 * only when selected or probed so installs without it never fail.
 */
export async function createBrowserDriver(
  kind: BrowserDriverKind = 'auto',
  opts: CreateBrowserDriverOptions = {}
): Promise<BrowserDriver> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;

  if (kind === 'cdp') {
    return new CdpDriver(opts);
  }

  if (kind === 'playwright') {
    const pw = await (opts.playwrightLoader ?? defaultPlaywrightLoader)();
    return new PlaywrightDriver(pw, opts);
  }

  if (kind === 'agbrowse') {
    const bin =
      opts.agbrowseBin ??
      resolveOptionalBinary(undefined, 'AGBROWSE_BIN', 'agbrowse', env, platform);
    if (!bin) {
      throw new Error('agbrowse executable not found on PATH (or AGBROWSE_BIN).');
    }
    return new AgbrowseDriver(bin, opts);
  }

  if (kind === 'obscura') {
    const bin =
      opts.obscuraBin ??
      resolveOptionalBinary(undefined, 'OBSCURA_BIN', 'obscura', env, platform);
    if (!bin) {
      throw new Error('obscura executable not found on PATH (or OBSCURA_BIN).');
    }
    return new ObscuraDriver(bin, opts);
  }

  // kind === 'auto': prefer built-in CDP (open ports or system Chrome), then optional adapters.
  const [start, end] = opts.cdpPortRange ?? [9222, 9229];
  const openPorts = opts.openPage
    ? []
    : await scanOpenCdpPorts(start, end, opts.host ?? '127.0.0.1', 250);
  const chromeAvailable =
    opts.chromePath === null
      ? false
      : Boolean(opts.chromePath || findChromeExecutable(env, platform));
  if (
    opts.openPage ||
    opts.cdpPort !== undefined ||
    openPorts.length > 0 ||
    (opts.autoLaunch !== false && chromeAvailable)
  ) {
    return new CdpDriver(opts);
  }

  try {
    const pw = await (opts.playwrightLoader ?? defaultPlaywrightLoader)();
    return new PlaywrightDriver(pw, opts);
  } catch {
    // Fall through to CLI optional drivers.
  }

  const agBin =
    opts.agbrowseBin ??
    resolveOptionalBinary(undefined, 'AGBROWSE_BIN', 'agbrowse', env, platform);
  if (agBin) {
    return new AgbrowseDriver(agBin, opts);
  }

  const obsBin =
    opts.obscuraBin ??
    resolveOptionalBinary(undefined, 'OBSCURA_BIN', 'obscura', env, platform);
  if (obsBin) {
    return new ObscuraDriver(obsBin, opts);
  }

  return new CdpDriver(opts);
}
