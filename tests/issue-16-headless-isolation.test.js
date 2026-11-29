import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jest } from '@jest/globals';
import {
  AimBrowser,
  acquireTabLease,
  buildDaemonLaunchArgs,
} from '../src/index.js';
import { getBrowserBin, resolveGuiSpawnEnv } from '../src/daemon.js';

describe('Issue #16: Headless Multi-Tab Freeze Fix, Background Tab Creation & Retail Chrome Priority', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-browser-issue16-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('skips Browser.setWindowBounds(minimized) when connected to a --headless=new daemon', async () => {
    const sentPayloads = [];
    const mockFetch = jest.fn(async (url) => {
      if (url.includes('/json/version')) {
        return {
          ok: true,
          json: async () => ({
            Browser: 'Chrome/158.0.8127.36',
            'User-Agent':
              'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/headless-root',
          }),
        };
      }
      if (url.includes('/json/list')) {
        return {
          ok: true,
          json: async () => [
            {
              id: 'tab-1',
              type: 'page',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/tab-1',
            },
          ],
        };
      }
      return { ok: false, status: 404 };
    });

    let msgCb;
    const mockWs = {
      on: jest.fn((ev, cb) => {
        if (ev === 'open') setTimeout(cb, 1);
        if (ev === 'message') msgCb = cb;
      }),
      send: jest.fn((raw, cb) => {
        const parsed = JSON.parse(raw);
        sentPayloads.push(parsed);
        setTimeout(() => msgCb(JSON.stringify({ id: parsed.id, result: { windowId: 1 } })), 1);
        if (cb) cb();
      }),
      close: jest.fn(),
    };

    const browser = new AimBrowser({
      fetchImpl: mockFetch,
      WebSocketImpl: jest.fn(() => mockWs),
      stealFocus: false,
    });

    await browser.connect('tab-1');
    const didMinimize = await browser.minimizeWindow();
    expect(didMinimize).toBe(false);
    expect(sentPayloads.map((p) => p.method)).not.toContain('Browser.setWindowBounds');
    await browser.close();
  });

  it('creates background tabs via Target.createTarget({ background: true }) during acquireTabLease', async () => {
    const cdpCalls = [];
    const mockFetch = jest.fn(async (url) => {
      if (url.includes('/json/version')) {
        return {
          ok: true,
          json: async () => ({
            Browser: 'Chrome/158.0.0.0',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/root',
          }),
        };
      }
      if (url.includes('/json/list')) {
        return {
          ok: true,
          json: async () => [
            {
              id: 'operator-tab',
              type: 'page',
              url: 'https://google.com',
              title: 'Google',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/operator-tab',
            },
          ],
        };
      }
      if (url.includes('/json/new')) {
        throw new Error('Should not hit /json/new when Target.createTarget succeeds');
      }
      return { ok: false, status: 404 };
    });

    let msgCb;
    const mockWs = {
      on: jest.fn((ev, cb) => {
        if (ev === 'open') setTimeout(cb, 1);
        if (ev === 'message') msgCb = cb;
      }),
      send: jest.fn((raw, cb) => {
        const parsed = JSON.parse(raw);
        cdpCalls.push(parsed);
        let result = {};
        if (parsed.method === 'Target.createTarget') {
          result = { targetId: 'bg-agent-tab-1' };
        }
        setTimeout(() => msgCb(JSON.stringify({ id: parsed.id, result })), 1);
        if (cb) cb();
      }),
      close: jest.fn(),
    };

    const browser = new AimBrowser({
      fetchImpl: mockFetch,
      WebSocketImpl: jest.fn(() => mockWs),
      stealFocus: false,
    });

    const lease = await acquireTabLease(browser, 'flow-worker', {
      url: 'https://labs.google/fx/tools/flow',
      stateDir: tmpDir,
    });
    expect(lease.created).toBe(true);
    expect(lease.targetId).toBe('bg-agent-tab-1');
    const createCall = cdpCalls.find((c) => c.method === 'Target.createTarget');
    expect(createCall).toBeDefined();
    expect(createCall.params).toEqual({
      url: 'https://labs.google/fx/tools/flow',
      background: true,
    });
  });

  it('includes background unthrottling flags and --password-store=basic in daemon launch args', () => {
    const built = buildDaemonLaunchArgs({ env: {}, platform: 'linux', profileDir: tmpDir });
    expect(built.args).toContain('--password-store=basic');
    expect(built.args).toContain('--disable-background-timer-throttling');
    expect(built.args).toContain('--disable-backgrounding-occluded-windows');
    expect(built.args).toContain('--disable-renderer-backgrounding');
    expect(
      built.args.some((a) => a.startsWith('--disable-features=') && a.includes('CalculateNativeWinOcclusion'))
    ).toBe(true);
  });

  it('prefers google-chrome-stable ahead of snap chromium and injects WSLg DISPLAY/WAYLAND_DISPLAY when missing', () => {
    const chosen = getBrowserBin({
      platform: 'linux',
      env: {},
      hasCommand: (cmd) => cmd === 'chromium' || cmd === 'google-chrome-stable',
    });
    expect(chosen).toBe('google-chrome-stable');

    const fakeRunDir = path.join(tmpDir, 'run');
    const fakeX11Dir = path.join(tmpDir, 'x11');
    fs.mkdirSync(fakeRunDir, { recursive: true });
    fs.mkdirSync(fakeX11Dir, { recursive: true });
    fs.writeFileSync(path.join(fakeRunDir, 'wayland-0'), '');
    fs.writeFileSync(path.join(fakeX11Dir, 'X0'), '');

    const spawnEnv = resolveGuiSpawnEnv({
      platform: 'linux',
      env: { XDG_RUNTIME_DIR: fakeRunDir },
      x11Dir: fakeX11Dir,
    });
    expect(spawnEnv.DISPLAY).toBe(':0');
    expect(spawnEnv.WAYLAND_DISPLAY).toBe('wayland-0');
  });
});
