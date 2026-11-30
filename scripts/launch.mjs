#!/usr/bin/env node
/**
 * Quiver Hub desktop launcher.
 *
 * One action → boots the production server (building it first if needed) and
 * opens the app in your browser. Designed to be wired to a clickable launcher
 * (scripts/install-desktop.mjs: a `.desktop` entry on Linux, Start Menu and
 * Desktop shortcuts on Windows) so the Hub launches like a desktop app.
 *
 * Idempotent: if the Hub is already running, it just opens the browser.
 * The server is started detached and keeps running after this launcher exits;
 * stop it with `pnpm app:stop` (scripts/stop.mjs).
 *
 * Config (env):
 *   QUIVER_PORT (or PORT)  preferred port (default 3000; the server auto-bumps
 *                           if busy and the launcher follows the real port).
 *   QUIVER_NO_BROWSER=1    start the server but don't open a browser.
 *   QUIVER_NO_BUILD=1      never (re)build; start whatever is in dist/.
 *
 * A build is redone automatically when any source input is newer than
 * dist/index.js (e.g. after `git pull`), so the icon always runs current code.
 */

import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import {
  alive,
  has,
  iconPath as repoIconPath,
  isWindows,
  listeningPorts,
  notify as platformNotify,
  pnpmCommand,
  runPnpm,
  windowsRepoServerPids,
} from "./platform.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = String(process.env.QUIVER_PORT || process.env.PORT || "3000");
const dataDir = path.join(repoRoot, "data");
const logFile = path.join(dataDir, "hub.log");
const pidFile = path.join(dataDir, "hub.pid");
const serverEntry = path.join(repoRoot, "dist", "index.js");

function log(msg) {
  console.log(`[launch] ${msg}`);
}

/**
 * Desktop notification. Pass { windows: true } for messages a Windows user must
 * see (failures, first build): a shortcut-launched Hub has no visible console.
 */
function notify(title, body = "", opt = {}) {
  platformNotify(title, body, { icon: repoIconPath(repoRoot), ...opt });
}

/** Is something already serving HTTP on this port? */
function httpUp(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/", timeout: 1200 }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

/** Open a URL — prefer a Chromium/Chrome "app window" for a desktop-app feel. */
function openBrowser(url) {
  if (process.env.QUIVER_NO_BROWSER === "1") {
    log(`browser disabled; open ${url} manually`);
    return;
  }
  const detached = { detached: true, stdio: "ignore" };
  if (process.platform === "darwin") {
    spawn("open", [url], detached).unref();
    return;
  }
  if (isWindows) {
    // Chrome or Edge in --app mode gives the same native-window feel as on
    // Linux. Edge ships with Windows 10/11, so this almost always applies.
    const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean);
    const appBrowser = [
      ...roots.map((r) => path.join(r, "Google", "Chrome", "Application", "chrome.exe")),
      ...roots.map((r) => path.join(r, "Microsoft", "Edge", "Application", "msedge.exe")),
    ].find((p) => fs.existsSync(p));
    if (appBrowser) {
      spawn(appBrowser, [`--app=${url}`, "--new-window"], detached).unref();
    } else {
      // Default browser. The URL is always http://localhost:<port>/ (no cmd metacharacters).
      spawn("cmd", ["/c", "start", "", url], { ...detached, windowsHide: true }).unref();
    }
    return;
  }
  // Linux: a chromium-family browser in --app mode looks like a native window.
  const appBrowsers = ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "brave-browser", "microsoft-edge"];
  const appBrowser = appBrowsers.find(has);
  if (appBrowser) {
    spawn(appBrowser, [`--app=${url}`, "--new-window"], detached).unref();
  } else {
    spawn("xdg-open", [url], detached).unref();
  }
}

/**
 * Read the server's actual listening port from its log (handles auto-bump).
 * Only lines written after `marker` (this launch's header) count: the log is
 * appended across runs, and a stale "Server running" line from a previous run
 * must never satisfy this launch's readiness check.
 */
function portFromLog(marker) {
  try {
    const text = fs.readFileSync(logFile, "utf8");
    const start = marker ? text.lastIndexOf(marker) : -1;
    const scope = start >= 0 ? text.slice(start) : text;
    const matches = [...scope.matchAll(/Server running on http:\/\/localhost:(\d+)\//g)];
    if (matches.length) return Number(matches[matches.length - 1][1]);
  } catch {
    /* no log yet */
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The Hub this checkout already runs, if any: { pid, port } or null. */
function runningInstance() {
  let pid = null;
  try {
    pid = Number(fs.readFileSync(pidFile, "utf8").trim()) || null;
    if (pid && !alive(pid)) pid = null;
  } catch {
    pid = null;
  }
  if (pid === null && isWindows) {
    // pnpm start / a previous launcher whose pidfile is gone: a node process
    // whose command line runs this repo's server.
    pid = windowsRepoServerPids(repoRoot)[0] ?? null;
  } else if (pid === null) {
    // pnpm start / a previous launcher whose pidfile is gone: a server running
    // dist/index.js with this repo as its cwd.
    const found = spawnSync("pgrep", ["-f", "[d]ist/index.js"], { encoding: "utf8" }).stdout || "";
    for (const line of found.split("\n")) {
      const candidate = Number(line.trim());
      if (!candidate) continue;
      try {
        if (fs.readlinkSync(`/proc/${candidate}/cwd`) === repoRoot) { pid = candidate; break; }
      } catch { /* not linux or not ours */ }
    }
  }
  if (!pid) return null;
  // Which port? The listening socket of that pid (ss / netstat), else the last port it logged.
  let port = listeningPorts(pid)[0] ?? null;
  if (!port) port = portFromLog(null);
  return port ? { pid, port } : null;
}

/** Newest mtime under a path (files only), or 0 when it does not exist. */
function newestMtime(p) {
  let newest = 0;
  const visit = (entry) => {
    let st;
    try { st = fs.statSync(entry); } catch { return; }
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(entry)) {
        if (name === "node_modules" || name.startsWith(".")) continue;
        visit(path.join(entry, name));
      }
    } else if (st.mtimeMs > newest) {
      newest = st.mtimeMs;
    }
  };
  visit(p);
  return newest;
}

/**
 * The build is stale when any source input is newer than dist/index.js. A
 * packaged release has no source tree, so it is never considered stale.
 */
function buildIsStale() {
  if (!fs.existsSync(serverEntry)) return true;
  if (!fs.existsSync(path.join(repoRoot, "server")) || !fs.existsSync(path.join(repoRoot, "client", "src"))) return false;
  const built = fs.statSync(serverEntry).mtimeMs;
  const inputs = ["server", "shared", "client/src", "client/index.html", "client/public", "drizzle/schema.ts", "package.json", "vite.config.ts", "tsconfig.json"];
  return inputs.some((p) => newestMtime(path.join(repoRoot, p)) > built);
}

async function ensureBuilt() {
  const firstRun = !fs.existsSync(serverEntry);
  if (!firstRun && !buildIsStale()) return;
  if (process.env.QUIVER_NO_BUILD === "1") {
    if (firstRun) throw new Error("no build and QUIVER_NO_BUILD=1");
    log("sources changed since the last build, but QUIVER_NO_BUILD=1 — starting the existing build");
    return;
  }
  if (!pnpmCommand(repoRoot)) {
    throw new Error("Build needed but pnpm was not found (install pnpm, or run `pnpm install` once in the repo)");
  }
  log(firstRun ? "first run — building the app (one-time, ~30s)…" : "sources changed since the last build — rebuilding…");
  notify("Quiver Hub", firstRun ? "Building (first run, about 30 s)…" : "Rebuilding (sources changed)…", { windows: true, seconds: 5 });
  const res = runPnpm(repoRoot, ["build"]);
  if (res.status !== 0 || !fs.existsSync(serverEntry)) {
    throw new Error("Build failed — run `pnpm build` in a terminal to see why");
  }
}

async function main() {
  fs.mkdirSync(dataDir, { recursive: true });

  // Already running? Just open it.
  if (await httpUp(PORT)) {
    log(`already running on :${PORT} — opening browser`);
    if (buildIsStale()) {
      log("note: sources changed since the running build — use Stop, then Start, to run the new code");
      notify("Quiver Hub", "Running an older build — Stop, then Start, to update", { windows: true });
    }
    openBrowser(`http://localhost:${PORT}/`);
    return;
  }
  // Running on a different port (pidfile from an earlier launch, or `pnpm start`)?
  // One checkout is one Hub with one ./data directory: never start a second
  // server over the same SQLite file and the same drones. Open the live one.
  const live = runningInstance();
  if (live) {
    log(`already running on :${live.port} (pid ${live.pid}) — opening browser (asked for :${PORT}; stop it first to change port)`);
    openBrowser(`http://localhost:${live.port}/`);
    return;
  }

  await ensureBuilt();

  log(`starting server on :${PORT}…`);
  const out = fs.openSync(logFile, "a");
  const marker = `=== launch ${new Date().toISOString()} (PORT=${PORT}) ===`;
  fs.writeSync(out, `\n${marker}\n`);
  const child = spawn(process.execPath, [serverEntry], {
    cwd: repoRoot,
    env: { ...process.env, NODE_ENV: "production", PORT },
    detached: true,
    // Windows: no console window for the background server.
    windowsHide: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  fs.writeFileSync(pidFile, String(child.pid));

  // Wait for the server to announce its (possibly auto-bumped) port, then verify.
  const deadline = Date.now() + 60_000;
  let actualPort = null;
  while (Date.now() < deadline) {
    await sleep(500);
    const p = portFromLog(marker);
    if (p && (await httpUp(p))) {
      actualPort = p;
      break;
    }
  }

  if (!actualPort) {
    throw new Error(`Server didn't come up — see ${logFile}`);
  }

  const url = `http://localhost:${actualPort}/`;
  log(`ready at ${url} (pid ${child.pid})`);
  notify("Quiver Hub", `Ready at ${url}`);
  openBrowser(url);
}

main().catch((err) => {
  console.error(`[launch] ${err.message}`);
  notify("Quiver Hub", err.message, { windows: true, error: true, seconds: 30 });
  process.exit(1);
});
