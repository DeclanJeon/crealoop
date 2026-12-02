import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  scanOpenCdpPorts,
  launchIsolatedChrome,
  createBrowserDriver,
  CdpDriver,
  type BrowserPage
} from '../src/browser/driver.js';
import { CdpClient, CdpBrowserPage } from '../src/browser/cdp-client.js';

class MockWebSocket extends EventEmitter {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = MockWebSocket.CONNECTING;
  readonly sent: Array<Record<string, unknown>> = [];
  private readonly onSend?: (payload: Record<string, unknown>, ws: MockWebSocket) => void;

  constructor(
    _url: string,
    onSend?: (payload: Record<string, unknown>, ws: MockWebSocket) => void
  ) {
    super();
    this.onSend = onSend;
    queueMicrotask(() => {
      if (this.readyState === MockWebSocket.CONNECTING) {
        this.readyState = MockWebSocket.OPEN;
        this.dispatchEvent('open', {});
      }
    });
  }

  addEventListener(type: string, listener: (event: any) => void): void {
    this.on(type, listener);
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    this.off(type, listener);
  }

  dispatchEvent(type: string, event: any): void {
    this.emit(type, event);
  }

  send(raw: string): void {
    const payload = JSON.parse(raw) as Record<string, unknown>;
    this.sent.push(payload);
    this.onSend?.(payload, this);
  }

  emitServerMessage(msg: Record<string, unknown>): void {
    this.dispatchEvent('message', { data: JSON.stringify(msg) });
  }

  close(): void {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.dispatchEvent('close', { code: 1000, reason: 'closed' });
  }
}

test('scanOpenCdpPorts detects mock CDP /json/version endpoint', async () => {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        Browser: 'Chrome/130.0',
        webSocketDebuggerUrl: 'ws://127.0.0.1:19222/devtools/browser/1'
      })
    );
  });
  await new Promise<void>((r) => srv.listen(19222, '127.0.0.1', r));
  try {
    const ports = await scanOpenCdpPorts(19222, 19223);
    assert.deepEqual(ports, [19222]);
  } finally {
    srv.close();
  }
});

test('CdpDriver.withTempPage closes page in finally even when fn throws', async () => {
  let closed = false;
  const driver = new CdpDriver({
    openPage: async () =>
      ({
        goto: async () => {},
        evaluate: async () => null,
        url: async () => 'https://example.com',
        title: async () => 'Example',
        bodyText: async () => '',
        onJsonResponse: () => () => {},
        close: async () => {
          closed = true;
        }
      }) as BrowserPage
  });
  await assert.rejects(
    () =>
      driver.withTempPage('https://example.com', async () => {
        throw new Error('err');
      }),
    /err/
  );
  assert.equal(closed, true);
});

test('CdpDriver.withTempPage attaches driver-level JSON listeners and closes on goto error', async () => {
  let closed = false;
  let listenerAttached = false;
  let listenerCleaned = false;
  const driver = new CdpDriver({
    openPage: async () =>
      ({
        goto: async () => {
          throw new Error('navigation failed');
        },
        evaluate: async () => null,
        url: async () => 'https://example.com',
        title: async () => '',
        bodyText: async () => '',
        onJsonResponse: () => {
          listenerAttached = true;
          return () => {
            listenerCleaned = true;
          };
        },
        close: async () => {
          closed = true;
        }
      }) as BrowserPage
  });

  driver.onJsonResponse(/api/, () => {});
  await assert.rejects(
    () => driver.withTempPage('https://example.com', async () => 'never'),
    /navigation failed/
  );
  assert.equal(listenerAttached, true);
  assert.equal(listenerCleaned, true);
  assert.equal(closed, true);
});

test('CdpClient + CdpBrowserPage intercept Network JSON responses and evaluate expressions', async () => {
  let wsRef: MockWebSocket | null = null;
  const client = await CdpClient.connect('ws://127.0.0.1:19222/devtools/page/1', {
    WebSocketImpl: class extends MockWebSocket {
      constructor(url: string) {
        super(url, (payload, ws) => {
          const id = payload.id as number;
          const method = payload.method as string;
          if (method === 'Network.getResponseBody') {
            const reqId = (payload.params as { requestId: string }).requestId;
            if (reqId === 'req-1') {
              const raw = `)]}'\n${JSON.stringify({ views: 1200, ctr: 6.4 })}`;
              ws.emitServerMessage({
                id,
                result: { body: Buffer.from(raw, 'utf8').toString('base64'), base64Encoded: true }
              });
              return;
            }
          }
          if (method === 'Runtime.evaluate') {
            ws.emitServerMessage({
              id,
              result: { result: { type: 'string', value: 'Channel Analytics' } }
            });
            return;
          }
          ws.emitServerMessage({ id, result: {} });
        });
        wsRef = this;
      }
    } as any
  });

  const page = new CdpBrowserPage(client, { targetId: 't1', sessionId: 's1' });
  const received: Array<{ url: string; data: unknown }> = [];
  const off = page.onJsonResponse(/youtubei\/v1\/analytics/, (evt) => {
    received.push({ url: evt.url, data: evt.data });
  });

  await page.evaluate('document.title');
  assert.equal(await page.title(), 'Channel Analytics');

  wsRef!.emitServerMessage({
    method: 'Network.responseReceived',
    sessionId: 's1',
    params: {
      requestId: 'req-1',
      response: {
        url: 'https://studio.youtube.com/youtubei/v1/analytics/get',
        status: 200,
        mimeType: 'application/json',
        headers: { 'content-type': 'application/json' }
      }
    }
  });
  wsRef!.emitServerMessage({
    method: 'Network.loadingFinished',
    sessionId: 's1',
    params: { requestId: 'req-1' }
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].data, { views: 1200, ctr: 6.4 });

  off();
  await page.close();
});

test('CdpDriver.waitForLoggedIn polls until true and returns false on timeout', async () => {
  const driver = new CdpDriver();
  let checks = 0;
  const ok = await driver.waitForLoggedIn(
    () => {
      checks += 1;
      return checks >= 3;
    },
    1000,
    10
  );
  assert.equal(ok, true);
  assert.ok(checks >= 3);

  const timedOut = await driver.waitForLoggedIn(() => false, 40, 10);
  assert.equal(timedOut, false);
});

test('launchIsolatedChrome spawns headed Chrome with isolated profileDir and no --headless', async () => {
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-profile-'));
  const port = 19225;
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        Browser: 'Chrome/130.0',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/1`
      })
    );
  });
  await new Promise<void>((r) => srv.listen(port, '127.0.0.1', r));

  let capturedBin = '';
  let capturedArgs: string[] = [];
  let killed = false;

  try {
    const handle = await launchIsolatedChrome(tmpProfile, 'https://studio.youtube.com', {
      chromePath: '/usr/bin/google-chrome',
      port,
      timeoutMs: 2000,
      spawnFn: ((bin: string, args: string[]) => {
        capturedBin = bin;
        capturedArgs = args;
        const fakeChild = new EventEmitter() as any;
        fakeChild.stdout = new EventEmitter();
        fakeChild.stderr = new EventEmitter();
        fakeChild.kill = () => {
          killed = true;
          return true;
        };
        return fakeChild;
      }) as any
    });

    assert.equal(handle.port, port);
    assert.equal(capturedBin, '/usr/bin/google-chrome');
    assert.ok(capturedArgs.includes(`--user-data-dir=${tmpProfile}`));
    assert.ok(capturedArgs.includes(`--remote-debugging-port=${port}`));
    assert.ok(!capturedArgs.some((a) => a.includes('headless')));
    assert.equal(capturedArgs.at(-1), 'https://studio.youtube.com');

    handle.kill();
    assert.equal(killed, true);
  } finally {
    srv.close();
    fs.rmSync(tmpProfile, { recursive: true, force: true });
  }
});

test('createBrowserDriver resolves cdp, playwright, agbrowse, obscura, and auto cleanly', async () => {
  const cdpDriver = await createBrowserDriver('cdp');
  assert.equal(cdpDriver.kind, 'cdp');

  await assert.rejects(
    () =>
      createBrowserDriver('playwright', {
        playwrightLoader: async () => {
          throw new Error('Cannot find module playwright-core');
        }
      }),
    /playwright-core/i
  );

  let pwClosed = false;
  let pwResponseListener: ((res: any) => Promise<void> | void) | undefined;
  const pwDriver = await createBrowserDriver('playwright', {
    cdpPort: 19222,
    playwrightLoader: async () => ({
      chromium: {
        connectOverCDP: async () => ({
          contexts: () => [
            {
              newPage: async () => ({
                goto: async () => {
                  await pwResponseListener?.({
                    url: () => 'https://x.com/i/api/graphql/Analytics',
                    status: () => 200,
                    headers: () => ({ 'content-type': 'application/json' }),
                    text: async () => `)]}'\n${JSON.stringify({ impressions: 4200 })}`
                  });
                },
                evaluate: async () => 'ok' as any,
                url: () => 'https://example.com',
                title: async () => 'Example',
                on: (ev: string, listener: (...args: any[]) => void) => {
                  if (ev === 'response') pwResponseListener = listener;
                },
                off: () => {
                  pwResponseListener = undefined;
                },
                close: async () => {
                  pwClosed = true;
                }
              }),
              close: async () => {}
            }
          ],
          close: async () => {}
        }),
        launchPersistentContext: async () => {
          throw new Error('should not launch when cdpPort given');
        }
      }
    })
  });
  assert.equal(pwDriver.kind, 'playwright');
  const pwJson: unknown[] = [];
  pwDriver.onJsonResponse('graphql/Analytics', (evt) => {
    pwJson.push(evt.data);
  });
  const pwRes = await pwDriver.withTempPage('https://example.com', (p) => p.title());
  assert.equal(pwRes, 'Example');
  assert.deepEqual(pwJson, [{ impressions: 4200 }]);
  assert.equal(pwClosed, true);
  await pwDriver.close?.();

  const obscuraDriver = await createBrowserDriver('obscura', {
    obscuraBin: '/mock/obscura',
    commandRunner: async () => JSON.stringify({ url: 'https://example.com', title: 'Obscura Title', text: 'body' })
  });
  assert.equal(obscuraDriver.kind, 'obscura');
  const obsTitle = await obscuraDriver.withTempPage('https://example.com', (p) => p.title());
  assert.equal(obsTitle, 'Obscura Title');

  const agDriver = await createBrowserDriver('agbrowse', {
    agbrowseBin: '/mock/agbrowse',
    commandRunner: async () => JSON.stringify({ url: 'https://example.com', title: 'AG Title', text: 'body' })
  });
  assert.equal(agDriver.kind, 'agbrowse');
  const agTitle = await agDriver.withTempPage('https://example.com', (p) => p.title());
  assert.equal(agTitle, 'AG Title');

  const autoDriver = await createBrowserDriver('auto', {
    openPage: async () =>
      ({
        goto: async () => {},
        evaluate: async () => null,
        url: async () => 'https://example.com',
        title: async () => '',
        bodyText: async () => '',
        onJsonResponse: () => () => {},
        close: async () => {}
      }) as BrowserPage
  });
  assert.equal(autoDriver.kind, 'cdp');
});

test('CdpDriver connects to /json/version, creates/attaches target, and closes target on fn error', async () => {
  const port = 19226;
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        Browser: 'Chrome/130.0',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/1`
      })
    );
  });
  await new Promise<void>((r) => srv.listen(port, '127.0.0.1', r));

  const methodsCalled: string[] = [];
  const driver = new CdpDriver({
    cdpPort: port,
    WebSocketImpl: class extends MockWebSocket {
      constructor(url: string) {
        super(url, (payload, ws) => {
          const id = payload.id as number;
          const method = payload.method as string;
          methodsCalled.push(method);
          if (method === 'Target.createTarget') {
            ws.emitServerMessage({ id, result: { targetId: 'target-99' } });
            return;
          }
          if (method === 'Target.attachToTarget') {
            ws.emitServerMessage({ id, result: { sessionId: 'sess-99' } });
            return;
          }
          if (method === 'Page.navigate') {
            ws.emitServerMessage({ id, result: { frameId: 'f1' } });
            ws.emitServerMessage({
              method: 'Page.loadEventFired',
              sessionId: 'sess-99',
              params: { timestamp: 1 }
            });
            return;
          }
          ws.emitServerMessage({ id, result: {} });
        });
      }
    } as any
  });

  try {
    await assert.rejects(
      () =>
        driver.withTempPage('https://threads.com/insights', async () => {
          throw new Error('collector boom');
        }),
      /collector boom/
    );
    assert.ok(methodsCalled.includes('Target.createTarget'));
    assert.ok(methodsCalled.includes('Target.attachToTarget'));
    assert.ok(methodsCalled.includes('Page.navigate'));
    assert.ok(methodsCalled.includes('Target.closeTarget'));
  } finally {
    await driver.close();
    srv.close();
  }
});

test('createBrowserDriver auto falls back to obscura when Chrome/CDP/Playwright unavailable', async () => {
  const driver = await createBrowserDriver('auto', {
    cdpPortRange: [19298, 19299],
    chromePath: null,
    env: { PATH: '/nonexistent' },
    playwrightLoader: async () => {
      throw new Error('missing playwright-core');
    },
    obscuraBin: '/mock/obscura',
    commandRunner: async () => JSON.stringify({ url: 'https://example.com', title: 'Fallback', text: '' })
  });
  assert.equal(driver.kind, 'obscura');
});

test('CdpBrowserPage.ensureDomainsEnabled serializes concurrent callers and resets on failure', async () => {
  const sentOrder: string[] = [];
  let failFirstEnable = true;

  const client = await CdpClient.connect('ws://127.0.0.1:19227/devtools/page/1', {
    WebSocketImpl: class extends MockWebSocket {
      constructor(url: string) {
        super(url, (payload, ws) => {
          const id = payload.id as number;
          const method = payload.method as string;
          sentOrder.push(method);

          if (method === 'Page.enable') {
            setTimeout(() => {
              if (failFirstEnable) {
                failFirstEnable = false;
                ws.emitServerMessage({ id, error: { code: -32000, message: 'transient enable failure' } });
              } else {
                ws.emitServerMessage({ id, result: {} });
              }
            }, 15);
            return;
          }

          if (method === 'Page.navigate') {
            ws.emitServerMessage({ id, result: { frameId: 'f1' } });
            ws.emitServerMessage({
              method: 'Page.loadEventFired',
              sessionId: 's1',
              params: { timestamp: 1 }
            });
            return;
          }

          ws.emitServerMessage({ id, result: {} });
        });
      }
    } as any
  });

  const page = new CdpBrowserPage(client, { targetId: 't1', sessionId: 's1' });
  // First attempt: onJsonResponse kicks off ensureDomainsEnabled and fails transiently;
  // concurrent goto() must await that same in-flight promise and reject rather than racing Page.navigate ahead.
  page.onJsonResponse('api/test', () => {});
  await assert.rejects(() => page.goto('https://example.com'), /transient enable failure/);
  assert.ok(!sentOrder.includes('Page.navigate'));

  // Second attempt: domainsPromise was reset on failure, so retry succeeds cleanly.
  await page.goto('https://example.com');
  assert.equal(sentOrder.filter((m) => m === 'Network.enable').length, 1);
  assert.ok(sentOrder.indexOf('Network.enable') < sentOrder.indexOf('Page.navigate'));

  await page.close();
});

test('launchIsolatedChrome handles child process error events without crashing', async () => {
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'crealoop-err-profile-'));
  try {
    await assert.rejects(
      () =>
        launchIsolatedChrome(tmpProfile, undefined, {
          chromePath: '/nonexistent/chrome-bin',
          port: 19228,
          timeoutMs: 1000,
          spawnFn: (() => {
            const fakeChild = new EventEmitter() as any;
            fakeChild.stdout = new EventEmitter();
            fakeChild.stderr = new EventEmitter();
            fakeChild.kill = () => true;
            setTimeout(() => {
              fakeChild.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
            }, 10);
            return fakeChild;
          }) as any
        }),
      /EACCES/
    );
  } finally {
    fs.rmSync(tmpProfile, { recursive: true, force: true });
  }
});
