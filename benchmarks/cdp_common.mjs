import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_BAILIAN_URL = 'https://bailian.console.aliyun.com/cn-beijing/model/market';

export const SELECTORS = {
  cards: '[class*="_grid_"] > div',
  grid: '[class*="_grid_"]',
  sentinel: '[class*="_loadMoreSentinel_"], [class*="loadMoreSentinel"], [class*="sentinel" i]',
  scrollerPrimary: '._main_20ll6_7, [class*="_main_"]',
};

function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(names) {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function expandHome(filePath) {
  if (!filePath) return filePath;
  if (filePath === '~') return os.homedir();
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

function resolveExplicitBin(label, rawPath) {
  const resolved = path.resolve(expandHome(rawPath));
  if (!isExecutable(resolved)) {
    throw new Error(`Explicit ${label} is not an executable file: ${rawPath} (resolved: ${resolved})`);
  }
  return resolved;
}

/**
 * Resolve Moli binary:
 *   explicit CLI override -> MOLI_BIN -> MOLI_PATH -> ~/.cache/moli/moli -> PATH
 * Explicit CLI/env overrides fail fast instead of silently falling back.
 */
export function resolveMoliBin(override) {
  if (override) return resolveExplicitBin('--moli-bin', override);
  if (process.env.MOLI_BIN) return resolveExplicitBin('MOLI_BIN', process.env.MOLI_BIN);
  if (process.env.MOLI_PATH) return resolveExplicitBin('MOLI_PATH', process.env.MOLI_PATH);

  const defaultCache = path.join(os.homedir(), '.cache', 'moli', 'moli');
  if (isExecutable(defaultCache)) return defaultCache;

  const fromPath = findInPath(['moli']);
  if (fromPath) return fromPath;

  throw new Error(
    `Moli binary not found. Checked: ${defaultCache}, and PATH. ` +
    `Provide --moli-bin <path> or set MOLI_BIN.`
  );
}

/**
 * Resolve Chrome Headless Shell / Chromium binary:
 *   explicit CLI override -> CHROME_BIN -> CHROMIUM_BIN -> newest under ~/.cache/ms-playwright -> PATH
 * Explicit CLI/env overrides fail fast instead of silently falling back.
 */
export function resolveChromeBin(override) {
  if (override) return resolveExplicitBin('--chrome-bin', override);
  if (process.env.CHROME_BIN) return resolveExplicitBin('CHROME_BIN', process.env.CHROME_BIN);
  if (process.env.CHROMIUM_BIN) return resolveExplicitBin('CHROMIUM_BIN', process.env.CHROMIUM_BIN);

  // Scan ~/.cache/ms-playwright for newest chromium_headless_shell-* or chromium-*
  const pwCache = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(pwCache)) {
    const found = [];
    for (const entry of fs.readdirSync(pwCache)) {
      const m = entry.match(/^chromium_headless_shell-(\d+)$/);
      if (m) {
        const rev = Number(m[1]);
        const base = path.join(pwCache, entry);
        for (const sub of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell']) {
          const bin = path.join(base, sub);
          if (isExecutable(bin)) found.push({ rev, priority: 2, bin });
        }
      }
      const m2 = entry.match(/^chromium-(\d+)$/);
      if (m2) {
        const rev = Number(m2[1]);
        const base = path.join(pwCache, entry);
        for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
          const bin = path.join(base, sub);
          if (isExecutable(bin)) found.push({ rev, priority: 1, bin });
        }
      }
    }
    found.sort((a, b) => (b.priority - a.priority) || (b.rev - a.rev));
    if (found.length > 0) return found[0].bin;
  }

  const fromPath = findInPath(['chrome-headless-shell', 'chromium', 'chromium-browser', 'google-chrome']);
  if (fromPath) return fromPath;

  throw new Error(
    `Chrome/Chromium binary not found. Checked explicit overrides, ${pwCache}, and PATH. ` +
    `Provide --chrome-bin <path> or set CHROME_BIN.`
  );
}

export function getBinaryVersion(binPath) {
  try {
    return execFileSync(binPath, ['--version'], { encoding: 'utf8', timeout: 5000 }).trim().split('\n')[0];
  } catch {
    return 'unknown';
  }
}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

export function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;
export function stripAnsi(str) {
  return str.replace(ANSI_RE, '');
}

function readProcKb(pid, field) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const re = new RegExp(`^${field}:\\s+(\\d+)\\s+kB`, 'm');
    const m = text.match(re);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

/**
 * Sample sum of VmRSS (kB) for all Linux processes whose process group ID equals `pgid`.
 */
function sampleProcessGroupRssKb(pgid) {
  let totalKb = 0;
  try {
    const entries = fs.readdirSync('/proc');
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
        const rparen = stat.lastIndexOf(')');
        if (rparen === -1) continue;
        // Fields after ')': state(0), ppid(1), pgrp(2), ...
        const rest = stat.slice(rparen + 2).split(' ');
        const pgrp = Number(rest[2]);
        if (pgrp === pgid) {
          totalKb += readProcKb(name, 'VmRSS');
        }
      } catch {
        // Process exited during scan
      }
    }
  } catch {
    // Non-Linux or /proc unavailable
  }
  return totalKb;
}

/**
 * Spawn Moli or Chrome Headless Shell in an isolated process group with an
 * ephemeral port and temp profile/cache dir, and return a managed handle.
 */
export async function launchEngine({
  engine,
  bin,
  viewport = { width: 1280, height: 800 },
  moliResource = false,
  noHttpCache = false,
  extraEnv = {},
  onStderrLine = null,
  readyTimeoutMs = 15000,
}) {
  const port = await getFreePort();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `bench-${engine}-`));

  let args;
  if (engine === 'moli') {
    args = ['serve', '--host', '127.0.0.1', '-p', String(port), '-l'];
    if (moliResource) args.push('-r');
    if (noHttpCache) {
      args.push('--no-http-cache');
    } else {
      args.push('--http-cache-dir', path.join(tempDir, 'http-cache'));
    }
  } else if (engine === 'chromium') {
    args = [
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${path.join(tempDir, 'profile')}`,
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      `--window-size=${viewport.width},${viewport.height}`,
      'about:blank',
    ];
  } else {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw new Error(`Unsupported engine: ${engine}`);
  }

  const startupT0 = Date.now();
  const child = spawn(bin, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
    env: { ...process.env, ...extraEnv },
  });

  const pgid = child.pid;
  let cleanedUp = false;
  let spawnError = null;
  let stderrTail = [];
  let stderrPartial = '';

  child.on('error', (err) => {
    spawnError = err;
  });
  const debugCounters = {
    fast_layout: 0,
    fast_intersection: 0,
    observable_scroll: 0,
    errors: 0,
    panics: 0,
  };

  // Always drain stdout so the OS pipe buffer never wedges the daemon.
  child.stdout?.on('data', () => {});

  child.stderr?.on('data', chunk => {
    stderrPartial += chunk.toString('utf8');
    const lines = stderrPartial.split('\n');
    stderrPartial = lines.pop() ?? '';
    for (const rawLine of lines) {
      const line = stripAnsi(rawLine).trimEnd();
      if (!line) continue;
      stderrTail.push(line);
      if (stderrTail.length > 60) stderrTail.shift();

      if (line.includes('[FAST_LAYOUT]')) debugCounters.fast_layout++;
      if (line.includes('[FAST_INTERSECTION]')) debugCounters.fast_intersection++;
      if (line.includes('[OBSERVABLE_SCROLL]')) debugCounters.observable_scroll++;
      if (line.includes('ERROR')) debugCounters.errors++;
      if (line.includes('panic')) debugCounters.panics++;

      if (onStderrLine) onStderrLine(line);
    }
  });

  // Track peak RSS across the owned process group + main process VmHWM
  let peakGroupRssKb = 0;
  let mainVmHwmKb = 0;
  const sampleMemory = () => {
    if (!pgid || child.exitCode !== null || child.signalCode !== null) return;
    const hwm = readProcKb(pgid, 'VmHWM');
    if (hwm > mainVmHwmKb) mainVmHwmKb = hwm;
    const groupRss = sampleProcessGroupRssKb(pgid);
    if (groupRss > peakGroupRssKb) peakGroupRssKb = groupRss;
  };
  const memTimer = setInterval(sampleMemory, 200);
  memTimer.unref();

  const killGroupSync = (signal) => {
    if (!pgid) return;
    try {
      process.kill(-pgid, signal);
    } catch {
      try { child.kill(signal); } catch {}
    }
  };

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearInterval(memTimer);
    sampleMemory();

    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('exit', onProcessExit);

    if (child.exitCode === null && child.signalCode === null) {
      killGroupSync('SIGTERM');
      await new Promise(resolve => {
        const forceTimer = setTimeout(() => {
          killGroupSync('SIGKILL');
        }, 1500);
        const doneTimer = setTimeout(() => {
          clearTimeout(forceTimer);
          resolve();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(forceTimer);
          clearTimeout(doneTimer);
          resolve();
        });
      });
    }

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  };

  const onSignal = (sig) => {
    killGroupSync('SIGKILL');
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  const onProcessExit = () => {
    killGroupSync('SIGKILL');
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  process.once('exit', onProcessExit);

  // Poll /json/version and /json/list until ready
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + readyTimeoutMs;
  let versionInfo = null;
  let pageWsUrl = null;

  try {
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new Error(`Failed to spawn ${engine} (${bin}): ${spawnError.message}`);
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `${engine} exited prematurely (code=${child.exitCode}, signal=${child.signalCode}):\n` +
          stderrTail.slice(-15).join('\n')
        );
      }
      try {
        const vr = await fetch(`${baseUrl}/json/version`, { signal: AbortSignal.timeout(500) });
        if (vr.ok) {
          versionInfo = await vr.json();
          const lr = await fetch(`${baseUrl}/json/list`, { signal: AbortSignal.timeout(500) });
          if (lr.ok) {
            const list = await lr.json();
            const page = Array.isArray(list) ? list.find(t => t.type === 'page' && t.webSocketDebuggerUrl) : null;
            if (page) {
              pageWsUrl = page.webSocketDebuggerUrl;
              break;
            }
          }
        }
      } catch {
        // Server still starting
      }
      await sleep(50);
    }

    if (!pageWsUrl) {
      // Fallback: request a new target via /json/new
      try {
        const nr = await fetch(`${baseUrl}/json/new?about:blank`, { method: 'PUT', signal: AbortSignal.timeout(1000) });
        if (nr.ok) {
          const target = await nr.json();
          if (target?.webSocketDebuggerUrl) pageWsUrl = target.webSocketDebuggerUrl;
        }
      } catch {}
    }

    if (!pageWsUrl) {
      throw new Error(
        `${engine} CDP endpoint failed to become ready within ${readyTimeoutMs}ms on port ${port}.\n` +
        stderrTail.slice(-15).join('\n')
      );
    }
  } catch (err) {
    await cleanup();
    throw err;
  }

  sampleMemory();
  const startupMs = Date.now() - startupT0;

  return {
    engine,
    bin,
    port,
    pid: pgid,
    baseUrl,
    pageWsUrl,
    versionInfo,
    startupMs,
    debugCounters,
    getMemoryStats: () => {
      sampleMemory();
      const peakKb = Math.max(peakGroupRssKb, mainVmHwmKb);
      return {
        peak_rss_mb: Number((peakKb / 1024).toFixed(2)),
        main_vmhwm_mb: Number((mainVmHwmKb / 1024).toFixed(2)),
        peak_group_rss_mb: Number((peakGroupRssKb / 1024).toFixed(2)),
      };
    },
    cleanup,
  };
}

/**
 * Lightweight zero-dependency native WebSocket CDP client.
 */
export class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
  }

  async connect(timeoutMs = 15000) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { this.ws?.close(); } catch {}
        reject(new Error(`CDP WebSocket connect timed out after ${timeoutMs}ms (${this.wsUrl})`));
      }, timeoutMs);

      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;

      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = (ev) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${ev?.message || String(ev)}`));
      };
      ws.onclose = () => {
        this.closed = true;
        for (const { reject: rej, timer: t } of this.pending.values()) {
          clearTimeout(t);
          rej(new Error('CDP WebSocket closed'));
        }
        this.pending.clear();
      };
      ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej, timer: t } = this.pending.get(msg.id);
          clearTimeout(t);
          this.pending.delete(msg.id);
          if (msg.error) {
            rej(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
          } else {
            res(msg.result);
          }
          return;
        }
        if (msg.method) {
          const handlers = this.listeners.get(msg.method);
          if (handlers) {
            for (const h of [...handlers]) {
              try { h(msg.params || {}); } catch {}
            }
          }
        }
      };
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
    return () => this.listeners.get(method)?.delete(handler);
  }

  once(method, timeoutMs = 30000, predicate = null) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out waiting for CDP event ${method} after ${timeoutMs}ms`));
      }, timeoutMs);
      const off = this.on(method, (params) => {
        if (predicate && !predicate(params)) return;
        clearTimeout(timer);
        off();
        resolve(params);
      });
    });
  }

  send(method, params = {}, timeoutMs = 30000) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP socket not open for ${method}`));
    }
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, { awaitPromise = true, timeoutMs = 30000 } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
    }, timeoutMs);

    if (res?.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Runtime.evaluate exception';
      throw new Error(desc);
    }
    return res?.result?.value;
  }

  close() {
    this.closed = true;
    try { this.ws?.close(); } catch {}
  }
}

/**
 * Configure standard benchmark page state over CDP (works identically for Moli & Chromium).
 */
export async function setupCdpPage(cdp, { viewport = { width: 1280, height: 800 }, bypassCsp = true, network = true } = {}) {
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable').catch(() => {});
  if (network) {
    await cdp.send('Network.enable').catch(() => {});
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
    mobile: false,
  }).catch(() => {});
  if (bypassCsp) {
    await cdp.send('Page.setBypassCSP', { enabled: true }).catch(() => {});
  }
  await cdp.send('Network.setBypassServiceWorker', { bypass: true }).catch(() => {});
}

/**
 * Navigate to `url` and wait for `Page.domContentEventFired`.
 */
export async function navigateDomContentLoaded(cdp, url, timeoutMs = 30000) {
  let off = null;
  let timer = null;
  const domLoadedPromise = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      if (off) off();
      reject(new Error(`Timed out waiting for CDP event Page.domContentEventFired after ${timeoutMs}ms`));
    }, timeoutMs);
    off = cdp.on('Page.domContentEventFired', (params) => {
      clearTimeout(timer);
      if (off) off();
      resolve(params);
    });
  });
  // Prevent unhandled rejection if Page.navigate fails before domLoadedPromise is awaited.
  domLoadedPromise.catch(() => {});

  try {
    const navRes = await cdp.send('Page.navigate', { url }, timeoutMs);
    if (navRes?.errorText) {
      clearTimeout(timer);
      if (off) off();
      throw new Error(`Page.navigate failed: ${navRes.errorText}`);
    }
  } catch (err) {
    clearTimeout(timer);
    if (off) off();
    throw err;
  }

  await domLoadedPromise;
}

/**
 * In-page probe expression for Bailian scroller & card state.
 */
export const BAILIAN_STATE_EXPR = `(() => {
  const cards = document.querySelectorAll(${JSON.stringify(SELECTORS.cards)});
  const sentinel = document.querySelector(${JSON.stringify(SELECTORS.sentinel)});
  let scroller = document.querySelector(${JSON.stringify(SELECTORS.scrollerPrimary)});
  if (!scroller || scroller.scrollHeight <= scroller.clientHeight) {
    const grid = document.querySelector(${JSON.stringify(SELECTORS.grid)});
    let p = grid ? grid.parentElement : null;
    while (p && p !== document.body && p !== document.documentElement) {
      if (p.scrollHeight > p.clientHeight + 20) { scroller = p; break; }
      p = p.parentElement;
    }
    if (!scroller) scroller = document.scrollingElement || document.documentElement;
  }
  return {
    cards: cards.length,
    hasSentinel: Boolean(sentinel),
    scrollTop: scroller ? Math.round(scroller.scrollTop) : -1,
    scrollHeight: scroller ? Math.round(scroller.scrollHeight) : 0,
    clientHeight: scroller ? Math.round(scroller.clientHeight) : 0,
  };
})()`;

/**
 * In-page scroll expression using W3C scrollIntoView({ block }).
 *
 * Aligns with `src/hooks.ts`: avoids reading `scrollHeight`/`clientHeight`
 * before or after `scrollIntoView()` so Moli's append-only incremental scroll
 * fast path is preserved rather than forcing a full layout flush every round.
 */
export function buildScrollExpr(block = 'end') {
  return `(() => {
    const cards = document.querySelectorAll(${JSON.stringify(SELECTORS.cards)});
    const sentinel = document.querySelector(${JSON.stringify(SELECTORS.sentinel)});
    const target = (cards.length > 0 ? cards[cards.length - 1] : null) || sentinel;
    const primaryScroller = document.querySelector(${JSON.stringify(SELECTORS.scrollerPrimary)});
    const prevWinY = typeof window !== 'undefined' ? (window.scrollY || 0) : 0;
    const ancestors = [];
    const prevTops = [];
    if (target) {
      for (let p = target.parentElement; p; p = p.parentElement) {
        ancestors.push(p);
        prevTops.push(p.scrollTop || 0);
      }
    }
    let before = primaryScroller ? Math.round(primaryScroller.scrollTop || 0) : Math.round(prevWinY);
    let didScroll = false;
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: ${JSON.stringify(block)} });
    }
    const nextWinY = typeof window !== 'undefined' ? (window.scrollY || 0) : 0;
    let after = primaryScroller ? Math.round(primaryScroller.scrollTop || 0) : Math.round(nextWinY);
    if (primaryScroller && after !== before) {
      didScroll = true;
    } else if (nextWinY !== prevWinY) {
      before = Math.round(prevWinY);
      after = Math.round(nextWinY);
      didScroll = true;
    } else {
      for (let i = 0; i < ancestors.length; i++) {
        const nextTop = ancestors[i].scrollTop || 0;
        if (nextTop !== prevTops[i]) {
          before = Math.round(prevTops[i]);
          after = Math.round(nextTop);
          didScroll = true;
          break;
        }
      }
    }
    return {
      didScroll,
      hasSentinel: Boolean(sentinel),
      before,
      after,
      cardsBeforeWait: cards.length,
    };
  })()`;
}

/**
 * In-page MutationObserver + interval batch wait expression.
 * Resolves with { count, hasSentinel, grew, timedOut } once the next batch
 * settles for `debounceMs`, hits `targetCards` (if > 0), or times out.
 */
export function buildWaitBatchExpr({ prevCount, targetCards = 0, debounceMs = 150, timeoutMs = 3500 }) {
  return `new Promise((resolve) => {
    const getCount = () => document.querySelectorAll(${JSON.stringify(SELECTORS.cards)}).length;
    const hasSentinel = () => Boolean(document.querySelector(${JSON.stringify(SELECTORS.sentinel)}));
    const target = ${Number(targetCards) || 0};
    const prev = ${Number(prevCount) || 0};

    if (target > 0 && getCount() >= target) {
      resolve({ count: getCount(), hasSentinel: hasSentinel(), grew: false, timedOut: false });
      return;
    }

    let settled = false;
    let debounceTimer = null;
    let lastCount = prev;
    let grew = false;

    const finish = (timedOut) => {
      if (settled) return;
      settled = true;
      observer.disconnect();
      clearInterval(interval);
      clearTimeout(safetyTimer);
      clearTimeout(debounceTimer);
      resolve({ count: getCount(), hasSentinel: hasSentinel(), grew, timedOut });
    };

    const check = () => {
      const current = getCount();
      if (target > 0 && current >= target) {
        grew = current > prev;
        finish(false);
        return;
      }
      if (current > prev) {
        grew = true;
        if (current !== lastCount) {
          lastCount = current;
          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => finish(false), ${Number(debounceMs)});
        }
      }
    };

    const observer = new MutationObserver(check);
    const grid = document.querySelector(${JSON.stringify(SELECTORS.grid)}) || document.body || document.documentElement;
    if (grid) observer.observe(grid, { childList: true, subtree: true });

    const interval = setInterval(check, 30);
    const safetyTimer = setTimeout(() => finish(true), ${Number(timeoutMs)});
    check();
  })`;
}

export const TAIL_MODELS_EXPR = `(() => {
  const divs = Array.from(document.querySelectorAll(${JSON.stringify(SELECTORS.cards)}));
  return divs.slice(-3).map(d => {
    const text = (d.innerText || d.textContent || '').trim();
    const m = text.match(/(?:即将下线\\s+)?([^\\s\\n]+)\\s+最新版本/);
    return m ? m[1].trim() : text.split('\\n')[0].trim();
  });
})()`;
