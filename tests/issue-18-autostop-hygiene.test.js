import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { jest } from '@jest/globals';
import {
  acquireTabLease,
  isBlankPlaceholderUrl,
  readLeases,
  releaseTabLease,
  shouldAutoStopIdleBrowser,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

describe('Issue #18: Idle Browser Auto-Stop on Last --release-tab & Orphan about:blank Hygiene', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-browser-issue18-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('classifies blank placeholder URLs accurately while preserving real pages', () => {
    expect(isBlankPlaceholderUrl('')).toBe(true);
    expect(isBlankPlaceholderUrl('about:blank')).toBe(true);
    expect(isBlankPlaceholderUrl('ABOUT:BLANK')).toBe(true);
    expect(isBlankPlaceholderUrl('chrome://newtab/')).toBe(true);
    expect(isBlankPlaceholderUrl('chrome://new-tab-page/')).toBe(true);
    expect(isBlankPlaceholderUrl('http://127.0.0.1:5173/')).toBe(false);
    expect(isBlankPlaceholderUrl('https://example.com')).toBe(false);
  });

  it('prunes the orphan unleased startup about:blank tab when acquiring the first agent lease', async () => {
    let liveTabs = [
      { id: 'startup-blank', type: 'page', url: 'about:blank', title: 'about:blank' },
    ];
    let counter = 0;
    const mockBrowser = {
      getTargets: jest.fn(async () => [...liveTabs]),
      openTab: jest.fn(async (url) => {
        const created = { id: `agent-tab-${++counter}`, type: 'page', url, title: 'App' };
        liveTabs.push(created);
        return created;
      }),
      closeTab: jest.fn(async (id) => {
        liveTabs = liveTabs.filter((t) => t.id !== id);
      }),
    };

    const leased = await acquireTabLease(mockBrowser, 'baseball-mmo', {
      url: 'http://127.0.0.1:5173/',
      stateDir: tmpDir,
    });

    expect(leased.created).toBe(true);
    expect(mockBrowser.closeTab).toHaveBeenCalledWith('startup-blank');
    expect(liveTabs.map((t) => t.id)).toEqual([leased.targetId]);
  });

  it('auto-stops the daemon when releasing the last lease and only blank/no tabs remain', async () => {
    let liveTabs = [
      { id: 'startup-blank', type: 'page', url: 'about:blank', title: 'about:blank' },
    ];
    const stopSpy = jest.fn(async () => {});
    const mockBrowser = {
      getTargets: jest.fn(async () => [...liveTabs]),
      openTab: jest.fn(async (url) => {
        const created = { id: 'leased-1', type: 'page', url, title: 'Game' };
        liveTabs.push(created);
        return created;
      }),
      closeTab: jest.fn(async (id) => {
        liveTabs = liveTabs.filter((t) => t.id !== id);
      }),
    };

    await acquireTabLease(mockBrowser, 'phase0-poc', {
      url: 'http://127.0.0.1:5173/',
      stateDir: tmpDir,
    });

    const res = await releaseTabLease(mockBrowser, 'phase0-poc', {
      closeTab: true,
      autoStopIfIdle: true,
      stopDaemonFn: stopSpy,
      stateDir: tmpDir,
    });

    expect(res.released).toBe(true);
    expect(res.closed).toBe(true);
    expect(res.daemonStopped).toBe(true);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(readLeases(tmpDir)).toEqual({});
  });

  it('keeps the daemon running when another agent lease or a non-blank Operator tab is still open', async () => {
    let liveTabs = [
      { id: 'operator-real', type: 'page', url: 'https://news.ycombinator.com', title: 'HN' },
    ];
    let seq = 0;
    const stopSpy = jest.fn(async () => {});
    const mockBrowser = {
      getTargets: jest.fn(async () => [...liveTabs]),
      openTab: jest.fn(async (url) => {
        const created = { id: `leased-${++seq}`, type: 'page', url, title: `Agent ${seq}` };
        liveTabs.push(created);
        return created;
      }),
      closeTab: jest.fn(async (id) => {
        liveTabs = liveTabs.filter((t) => t.id !== id);
      }),
    };

    await acquireTabLease(mockBrowser, 'agent-a', { url: 'http://127.0.0.1:5173/', stateDir: tmpDir });
    await acquireTabLease(mockBrowser, 'agent-b', { url: 'http://127.0.0.1:5179/', stateDir: tmpDir });

    // Releasing agent-a while agent-b and operator-real are open must NOT stop daemon
    const resA = await releaseTabLease(mockBrowser, 'agent-a', {
      closeTab: true,
      autoStopIfIdle: true,
      stopDaemonFn: stopSpy,
      stateDir: tmpDir,
    });
    expect(resA.daemonStopped).toBe(false);
    expect(stopSpy).not.toHaveBeenCalled();

    // Releasing agent-b while operator-real (non-blank URL) is still open must NOT stop daemon
    const resB = await releaseTabLease(mockBrowser, 'agent-b', {
      closeTab: true,
      autoStopIfIdle: true,
      stopDaemonFn: stopSpy,
      stateDir: tmpDir,
    });
    expect(resB.daemonStopped).toBe(false);
    expect(stopSpy).not.toHaveBeenCalled();
  });

  it('respects the Operator recent +TAB blank-tab grace window before auto-stopping', () => {
    const nowMs = 1_800_000_000_000;
    const blankOperatorTargets = [
      { id: 'op-new-tab', type: 'page', url: 'about:blank', title: 'about:blank' },
    ];

    // Operator opened +TAB 15s ago -> do NOT auto-stop
    expect(
      shouldAutoStopIdleBrowser({
        targets: blankOperatorTargets,
        leases: {},
        operatorActiveAt: nowMs - 15_000,
        nowMs,
        operatorGraceMs: 120_000,
      })
    ).toBe(false);

    // Operator activity was 10 minutes ago -> safe to auto-stop
    expect(
      shouldAutoStopIdleBrowser({
        targets: blankOperatorTargets,
        leases: {},
        operatorActiveAt: nowMs - 600_000,
        nowMs,
        operatorGraceMs: 120_000,
      })
    ).toBe(true);
  });

  it('documents mandatory --release-tab teardown and forbids parking idle tabs on about:blank in SKILL.md', () => {
    const skillMd = fs.readFileSync(path.join(ROOT, 'aim-browser.skill', 'SKILL.md'), 'utf8');
    expect(skillMd).toContain('--release-tab');
    expect(skillMd).toMatch(/never.*about:blank/i);
  });
});
