#!/usr/bin/env node
/**
 * Smoke-test a packaged release the way a user installs it, on the platform
 * this runs on:
 *
 *   1. extract the archive into a fresh temporary directory
 *   2. pnpm install --prod --frozen-lockfile  (native better-sqlite3 for this OS)
 *   3. start it with the packaged launcher (no browser, no build); on Windows
 *      via QuiverHub.exe, compiled first exactly as `pnpm app:install` does
 *   4. GET /                         → 200 (UI served from dist/public)
 *      GET /companion/install.sh     → 200, LF only (what a Pi will run)
 *      GET /companion/manifest.json  → lists the suite, commit = release.json
 *   5. stop it (stop.mjs, or QuiverHub.exe stop) and confirm the port is closed
 *
 * Usage: node scripts/smoke-release.mjs [archive]
 *        (default: release/quiver-hub-<version>-<this platform>.{zip,tar.gz})
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import http from "node:http";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { isWindows, runPnpm } from "./platform.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const platform = isWindows ? "windows" : "linux";
const archive = path.resolve(
  process.argv[2] || path.join(repoRoot, "release", `quiver-hub-${pkg.version}-${platform}.${isWindows ? "zip" : "tar.gz"}`)
);
const PORT = String(39000 + Math.floor(Math.random() * 500));

function step(msg) {
  console.log(`[smoke] ${msg}`);
}
function fail(msg) {
  console.error(`[smoke] FAIL: ${msg}`);
  process.exitCode = 1;
  throw new Error(msg);
}
function get(port, urlPath) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: urlPath, timeout: 5000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on("error", () => resolve({ status: 0, body: Buffer.alloc(0) }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ status: 0, body: Buffer.alloc(0) });
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!fs.existsSync(archive)) fail(`archive not found: ${archive}`);
const work = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-smoke-"));
let root = "";
let started = false;

try {
  step(`extracting ${path.basename(archive)} → ${work}`);
  const tar = isWindows ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
  const x = spawnSync(tar, ["-x", "-f", archive, "-C", work], { stdio: "inherit", windowsHide: true });
  if (x.status !== 0) fail("extract failed");
  const dirs = fs.readdirSync(work).filter((d) => fs.statSync(path.join(work, d)).isDirectory());
  if (dirs.length !== 1) fail(`expected one top-level folder, found: ${dirs.join(", ")}`);
  root = path.join(work, dirs[0]);

  const release = JSON.parse(fs.readFileSync(path.join(root, "release.json"), "utf8"));
  if (release.platform !== platform) fail(`release.json platform=${release.platform}, expected ${platform}`);
  const wrapper = isWindows ? "quiver-hub.cmd" : "quiver-hub";
  const other = isWindows ? "quiver-hub" : "quiver-hub.cmd";
  if (!fs.existsSync(path.join(root, "scripts", wrapper))) fail(`missing launcher scripts/${wrapper}`);
  if (fs.existsSync(path.join(root, "scripts", other))) fail(`other platform's launcher scripts/${other} was packaged`);
  const exeSource = fs.existsSync(path.join(root, "scripts", "QuiverHubLauncher.cs"));
  if (exeSource !== isWindows) fail(`QuiverHubLauncher.cs ${isWindows ? "missing from" : "packaged in"} the ${platform} release`);

  step("pnpm install --prod --frozen-lockfile");
  const inst = runPnpm(root, ["install", "--prod", "--frozen-lockfile"]);
  if (inst.status !== 0) fail("pnpm install --prod failed");

  const env = { ...process.env, QUIVER_PORT: PORT, QUIVER_NO_BROWSER: "1", QUIVER_NO_BUILD: "1" };
  // Windows: build QuiverHub.exe the way `pnpm app:install` does and drive the
  // Hub through it (stdio "ignore": the detached server may inherit the exe's
  // handles, and spawnSync must wait only for the exe itself).
  let exe = null;
  if (isWindows) {
    step("building QuiverHub.exe with the in-box C# compiler");
    const build = spawnSync(process.execPath, [path.join(root, "scripts", "build-windows-launcher.mjs")], { cwd: root, stdio: "inherit", windowsHide: true });
    exe = path.join(root, "QuiverHub.exe");
    if (build.status !== 0 || !fs.existsSync(exe)) fail("building QuiverHub.exe failed");
  }
  const runAction = (action) =>
    exe
      ? spawnSync(exe, [action], { cwd: root, env, stdio: "ignore", windowsHide: true, timeout: 180_000 })
      : spawnSync(process.execPath, [path.join(root, "scripts", action === "stop" ? "stop.mjs" : "launch.mjs")], { cwd: root, env, stdio: "inherit", windowsHide: true });

  step(`starting the packaged Hub on :${PORT}${exe ? " via QuiverHub.exe" : ""}`);
  const launch = runAction("start");
  started = true;
  if (launch.status !== 0) fail(`start failed (exit ${launch.status}; see data/hub.log and data/launcher.log in the extracted folder)`);
  const log = fs.readFileSync(path.join(root, "data", "hub.log"), "utf8");
  const port = Number([...log.matchAll(/Server running on http:\/\/localhost:(\d+)\//g)].pop()?.[1]);
  if (!port) fail("no 'Server running' line in hub.log");

  const ui = await get(port, "/");
  if (ui.status !== 200 || !ui.body.toString().includes("<div id=\"root\"")) fail(`GET / → ${ui.status}`);
  step("GET / → 200");

  const install = await get(port, "/companion/install.sh");
  if (install.status !== 200) fail(`GET /companion/install.sh → ${install.status}`);
  if (install.body.includes(0x0d)) fail("install.sh contains CR characters (would break on the Pi)");
  if (!install.body.toString().startsWith("#!")) fail("install.sh has no shebang");
  step("GET /companion/install.sh → 200, LF only");

  const manifestRes = await get(port, "/companion/manifest.json");
  const manifest = JSON.parse(manifestRes.body.toString() || "{}");
  if (manifestRes.status !== 200 || Object.keys(manifest.files ?? {}).length < 10) fail("manifest missing or nearly empty");
  if (release.commit && manifest.source_commit !== release.commit) {
    fail(`manifest source_commit ${manifest.source_commit} != release.json commit ${release.commit}`);
  }
  step(`GET /companion/manifest.json → ${Object.keys(manifest.files).length} files, commit ${String(manifest.source_commit).slice(0, 8)}`);

  step(`stopping${exe ? " via QuiverHub.exe stop" : ""}`);
  const stop = runAction("stop");
  started = false;
  if (stop.status !== 0) fail(`stop failed (exit ${stop.status})`);
  let down = false;
  for (let i = 0; i < 20 && !down; i++) {
    await sleep(250);
    down = (await get(port, "/")).status === 0;
  }
  if (!down) fail(`Hub still answering on :${port} after stop`);
  step("stopped; port closed");
  step(`PASS (${platform})`);
} catch (err) {
  if (!process.exitCode) {
    console.error(`[smoke] FAIL: ${err.message}`);
    process.exitCode = 1;
  }
} finally {
  if (started && root) {
    spawnSync(process.execPath, [path.join(root, "scripts", "stop.mjs")], {
      cwd: root,
      env: { ...process.env, QUIVER_PORT: PORT },
      stdio: "ignore",
      windowsHide: true,
    });
  }
  // Best-effort: Windows can hold the SQLite file briefly after the process ends.
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  } catch {
    console.warn(`[smoke] could not remove ${work}`);
  }
}
