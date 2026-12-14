import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execSync } from 'node:child_process';
import http from 'node:http';
import WebSocket from 'ws';

const CDP_PORT = process.env.CDP_PORT || '9222';
const CDP_ADDR = process.env.CDP_ADDR || '127.0.0.1';
const CDP_PROFILE_DIR = process.env.CDP_PROFILE_DIR || path.join(os.homedir(), '.cache', 'aim-browser-profile');
const PID_FILE = path.join(CDP_PROFILE_DIR, '.aim-browser-cdp.pid');

export function getBrowserBin(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  if (env.BROWSER_BIN) return env.BROWSER_BIN;

  let candidates = [];
  if (platform === 'win32') {
    candidates = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    ];
  } else {
    candidates = [
      'google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser', 'chrome'
    ];
  }

  const hasCommand =
    opts.hasCommand ||
    ((cmd) => {
      if (platform === 'win32') return fs.existsSync(cmd);
      try {
        execSync(`command -v ${cmd}`, { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    });

  for (const c of candidates) {
    if (hasCommand(c)) return c;
  }
  throw new Error("[aim-browser] No Chromium/Chrome binary found. Install one or set BROWSER_BIN.");
}

export function resolveGuiSpawnEnv(opts = {}) {
  const platform = opts.platform || process.platform;
  const baseEnv = { ...(opts.env || process.env) };
  if (platform !== 'linux') return baseEnv;

  const x11Dir = opts.x11Dir || '/tmp/.X11-unix';
  if (!baseEnv.DISPLAY && fs.existsSync(path.join(x11Dir, 'X0'))) {
    baseEnv.DISPLAY = ':0';
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const runtimeDir = baseEnv.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  if (!baseEnv.WAYLAND_DISPLAY && fs.existsSync(path.join(runtimeDir, 'wayland-0'))) {
    baseEnv.WAYLAND_DISPLAY = 'wayland-0';
    if (!baseEnv.XDG_RUNTIME_DIR) baseEnv.XDG_RUNTIME_DIR = runtimeDir;
  }
  return baseEnv;
}

export async function checkDaemonAsync() {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://${CDP_ADDR}:${CDP_PORT}/json/version`, { timeout: 2000 }, (res) => {
      if (res.statusCode !== 200) {
        return reject(new Error(`Non-200 status: ${res.statusCode}`));
      }
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (parsed.webSocketDebuggerUrl) {
            resolve(parsed);
          } else {
            reject(new Error('No webSocketDebuggerUrl found in response'));
          }
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { 
      req.destroy(); 
      reject(new Error('Timeout')); 
    });
  });
}

export function buildDaemonLaunchArgs(opts = {}) {
  const port = opts.port || CDP_PORT;
  const addr = opts.addr || CDP_ADDR;
  const profileDir = opts.profileDir || CDP_PROFILE_DIR;
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const initialUrl = opts.url || 'about:blank';

  const forceVisible =
    opts.visible === true ||
    opts.headless === false ||
    opts.mode === 'headed' ||
    env.AIM_BROWSER_START_MINIMIZED === '0' ||
    env.AIM_BROWSER_HEADLESS === '0';
  const useHeadless = !forceVisible;

  let minimized = true;
  if (opts.visible === true || opts.minimized === false || env.AIM_BROWSER_START_MINIMIZED === '0') {
    minimized = false;
  }

  const args = [
    '--disable-dev-shm-usage',
    '--password-store=basic',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
    `--remote-debugging-address=${addr}`,
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1280,800',
  ];

  if (useHeadless) {
    args.push('--headless=new');
  } else if (minimized) {
    args.push(platform === 'win32' ? '--window-state=minimized' : '--start-minimized');
  }

  args.push(initialUrl);
  return { args, useHeadless, minimized };
}

export async function startDaemonAsync(opts = {}) {
  try {
    await checkDaemonAsync();
    console.error(`[aim-browser] CDP already listening on ${CDP_ADDR}:${CDP_PORT}`);
    return;
  } catch (e) {
    // Expected to fail if not running
  }

  const bin = getBrowserBin();
  const { args, useHeadless, minimized } = buildDaemonLaunchArgs(opts);

  console.error(
    `[aim-browser] Starting ${useHeadless ? 'headless (--headless=new)' : minimized ? 'headed (minimized)' : 'headed (visible)'}...`
  );

  if (!fs.existsSync(CDP_PROFILE_DIR)) {
    fs.mkdirSync(CDP_PROFILE_DIR, { recursive: true });
  }

  const child = spawn(bin, args, {
    detached: true,
    stdio: 'ignore',
    env: resolveGuiSpawnEnv(),
  });
  
  child.unref(); 
  
  if (child.pid) {
    fs.writeFileSync(PID_FILE, child.pid.toString());
  }
  
  for (let i = 0; i < 20; i++) {
    try {
      await checkDaemonAsync();
      console.error(`[aim-browser] CDP listening on ${CDP_ADDR}:${CDP_PORT} (pid: ${child.pid})`);
      return;
    } catch (e) {
      await new Promise(r => setTimeout(r, 1000));
    }
  }
  throw new Error(`[aim-browser] CDP did not start on ${CDP_ADDR}:${CDP_PORT}`);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function tryGracefulBrowserClose(wsUrl) {
  if (!wsUrl) return false;
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (!settled) {
        settled = true;
        resolve(ok);
      }
    };
    const timer = setTimeout(() => finish(false), 1200);
    try {
      const ws = new WebSocket(wsUrl);
      ws.on('open', () => {
        try {
          ws.send(JSON.stringify({ id: 1, method: 'Browser.close', params: {} }), () => {
            setTimeout(() => {
              try {
                ws.close();
              } catch {}
              clearTimeout(timer);
              finish(true);
            }, 120);
          });
        } catch {
          clearTimeout(timer);
          finish(false);
        }
      });
      ws.on('error', () => {
        clearTimeout(timer);
        finish(false);
      });
    } catch {
      clearTimeout(timer);
      finish(false);
    }
  });
}

export async function stopDaemonAsync() {
  try {
    const ver = await checkDaemonAsync();
    if (ver?.webSocketDebuggerUrl) {
      await tryGracefulBrowserClose(ver.webSocketDebuggerUrl);
      for (let i = 0; i < 8; i++) {
        try {
          await checkDaemonAsync();
          await new Promise((r) => setTimeout(r, 100));
        } catch {
          break;
        }
      }
    }
  } catch {
    /* daemon not reachable via HTTP/WS; fall through to PID cleanup */
  }

  if (fs.existsSync(PID_FILE)) {
    const pidStr = fs.readFileSync(PID_FILE, 'utf8').trim();
    const pid = parseInt(pidStr, 10);
    if (!isNaN(pid) && pid > 0) {
      try {
        if (process.platform === 'win32') {
          execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' });
        } else if (isProcessAlive(pid)) {
          process.kill(pid, 'SIGTERM');
          for (let i = 0; i < 6; i++) {
            if (!isProcessAlive(pid)) break;
            await new Promise((r) => setTimeout(r, 100));
          }
          if (isProcessAlive(pid)) {
            process.kill(pid, 'SIGKILL');
          }
        }
      } catch (e) {}
    }
    try {
      fs.unlinkSync(PID_FILE);
    } catch {}
  }
  try {
    await checkDaemonAsync();
    console.error(`[aim-browser] WARNING: Something is still listening on ${CDP_PORT} after stop attempt.`);
  } catch(e) {
    console.error(`[aim-browser] Chromium CDP stopped (no listener on ${CDP_PORT}).`);
  }
}
