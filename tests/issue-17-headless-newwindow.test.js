import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jest } from '@jest/globals';
import { AimBrowser, acquireTabLease } from '../src/index.js';

describe('Issue #17: Headless Virtual Window Isolation (newWindow: true on HeadlessChrome)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-browser-issue17-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('passes newWindow: true to Target.createTarget when connected to a --headless=new daemon', async () => {
    const cdpCalls = [];
    const mockFetch = jest.fn(async (url) => {
      if (url.includes('/json/version')) {
        return {
          ok: true,
          json: async () => ({
            Browser: 'Chrome/158.0.8127.88',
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
              id: 'operator-tab',
              type: 'page',
              url: 'https://example.com',
              title: 'Example',
              webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/operator-tab',
            },
          ],
        };
      }
      if (url.includes('/json/new')) {
        throw new Error('Headless openTab should use Target.createTarget(newWindow: true)');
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
          result = { targetId: `win-tab-${cdpCalls.length}` };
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

    const lease = await acquireTabLease(browser, 'agent-1', {
      url: 'https://example.org',
      stateDir: tmpDir,
    });
    expect(lease.created).toBe(true);

    const fgTab = await browser.openTab('https://iana.org', { background: false });
    expect(fgTab.id).toBeTruthy();

    const creates = cdpCalls.filter((c) => c.method === 'Target.createTarget');
    expect(creates).toHaveLength(2);
    expect(creates[0].params).toEqual({
      url: 'https://example.org',
      background: true,
      newWindow: true,
    });
    expect(creates[1].params).toEqual({
      url: 'https://iana.org',
      background: false,
      newWindow: true,
    });
  });
});
