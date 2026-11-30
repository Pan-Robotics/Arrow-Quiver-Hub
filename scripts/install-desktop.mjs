#!/usr/bin/env node
/**
 * Install clickable desktop launchers for Quiver Hub.
 *
 * Linux (freedesktop): "Quiver Hub" (start) and "Quiver Hub (Stop)" entries in
 *   ~/.local/share/applications, so they appear in your app grid / launcher
 *   search. Exec goes through scripts/quiver-hub (which finds Node at click
 *   time), so clicking works regardless of nvm/PATH.
 *
 * Windows: compiles QuiverHub.exe (a windowless launcher, see
 *   scripts/QuiverHubLauncher.cs) into the Quiver Hub folder, then adds "Quiver
 *   Hub" and "Stop Quiver Hub" shortcuts in the Start Menu (Programs\Quiver Hub)
 *   plus a "Quiver Hub" Desktop shortcut pointing at it. The exe finds Node at
 *   click time. Falls back to scripts\quiver-hub.cmd if the exe cannot be
 *   built. The logo is converted to an .ico under %LOCALAPPDATA%\QuiverHub.
 *   QUIVER_NO_DESKTOP_SHORTCUT=1 skips the Desktop shortcut.
 *
 * Both: builds the app once first, and QUIVER_PORT=<n> bakes a fixed port into
 * the launchers (to match a drone configured to reach the Hub on that port).
 *
 * Run: pnpm app:install
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { iconPath, isLinux, isWindows, runPnpm } from "./platform.mjs";

if (!isLinux && !isWindows) {
  console.error("[install] Desktop launchers are supported on Linux and Windows. On macOS, use `pnpm app`.");
  process.exit(1);
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverEntry = path.join(repoRoot, "dist", "index.js");
const icon = iconPath(repoRoot);

// Optionally bake a fixed port into the launchers, e.g.:
//   QUIVER_PORT=3005 pnpm app:install
// (matches a drone configured to reach the Hub on that port). Numeric only.
const requestedPort = (process.env.QUIVER_PORT || "").trim();
const bakedPort = /^\d+$/.test(requestedPort) ? requestedPort : "";

// Build once so clicking the launcher never has to (and never needs pnpm on PATH).
if (!fs.existsSync(serverEntry)) {
  console.log("[install] building the app (one-time)…");
  const res = runPnpm(repoRoot, ["build"]);
  if (res.status !== 0 || !fs.existsSync(serverEntry)) {
    console.error("[install] build failed — fix the build, then re-run `pnpm app:install`.");
    process.exit(1);
  }
}

if (isWindows) await installWindows();
else installLinux();

// ---------------------------------------------------------------------------

async function installWindows() {
  // Windows-only module (not shipped in the Linux package).
  const { LAUNCHER_EXE, buildWindowsLauncher, makeWindowsIcon } = await import("./build-windows-launcher.mjs");

  // 1) Icon (logo → .ico) and the windowless launcher QuiverHub.exe, compiled
  //    here with the in-box C# compiler. If the exe cannot be built, the
  //    shortcuts fall back to scripts\quiver-hub.cmd (minimized console).
  const ico = makeWindowsIcon(icon);
  let target = path.join(repoRoot, "scripts", "quiver-hub.cmd");
  let windowStyle = "7"; // minimized: the .cmd console stays out of the way
  try {
    target = buildWindowsLauncher(repoRoot, { ico });
    windowStyle = "1"; // the exe has no window of its own
    console.log(`[install] built ${target}`);
  } catch (err) {
    console.warn(`[install] could not build ${LAUNCHER_EXE} (${err.message.split("\n")[0]}); shortcuts will use scripts\\quiver-hub.cmd`);
  }
  if (!fs.existsSync(target)) {
    console.error(`[install] missing ${target}`);
    process.exit(1);
  }

  // 2) Shortcuts. All values reach PowerShell through the environment, never
  //    interpolated into the script, so paths with spaces/quotes/$ are safe.
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject WScript.Shell
function New-QhShortcut([string]$LinkPath, [string]$Arguments, [string]$Description) {
  $s = $shell.CreateShortcut($LinkPath)
  $s.TargetPath = $env:QH_TARGET
  $s.Arguments = $Arguments
  $s.WorkingDirectory = $env:QH_WORKDIR
  $s.WindowStyle = [int]$env:QH_WINDOW_STYLE
  $s.Description = $Description
  if ($env:QH_ICO -and (Test-Path -LiteralPath $env:QH_ICO)) { $s.IconLocation = "$($env:QH_ICO),0" }
  $s.Save()
  Write-Output $LinkPath
}
$portArg = ''
if ($env:QH_PORT) { $portArg = " $($env:QH_PORT)" }
$programs = Join-Path ([Environment]::GetFolderPath('Programs')) 'Quiver Hub'
New-Item -ItemType Directory -Force -Path $programs | Out-Null
New-QhShortcut (Join-Path $programs 'Quiver Hub.lnk') "start$portArg" 'Quiver UAV ground station - starts the local server and opens it'
New-QhShortcut (Join-Path $programs 'Stop Quiver Hub.lnk') "stop$portArg" 'Stop the running Quiver Hub server'
if ($env:QH_DESKTOP -eq '1') {
  New-QhShortcut (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Quiver Hub.lnk') "start$portArg" 'Quiver UAV ground station'
}
`;
  const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      QH_ICO: ico || "",
      QH_TARGET: target,
      QH_WINDOW_STYLE: windowStyle,
      QH_WORKDIR: repoRoot,
      QH_PORT: bakedPort,
      QH_DESKTOP: process.env.QUIVER_NO_DESKTOP_SHORTCUT === "1" ? "0" : "1",
    },
  });
  if (res.stderr?.trim()) console.error(res.stderr.trim());
  if (res.status !== 0) {
    console.error("[install] creating the shortcuts failed.");
    process.exit(1);
  }
  console.log("[install] Installed shortcuts:");
  for (const line of (res.stdout || "").split(/\r?\n/).filter(Boolean)) console.log(`  • ${line}`);
  console.log(`  • port: ${bakedPort || "3000 (launcher default)"}`);
  console.log("");
  const desktopNote = process.env.QUIVER_NO_DESKTOP_SHORTCUT === "1" ? "" : ", or use the Desktop icon,";
  console.log(`Press the Windows key and type "Quiver Hub"${desktopNote} to start it and open the browser.`);
  console.log('Windows Firewall may ask to allow Node.js the first time: allow it on Private networks so drones can reach the Hub.');
}

// ---------------------------------------------------------------------------

function installLinux() {
  // Exec goes through scripts/quiver-hub, which locates Node (PATH, nvm, fnm,
  // volta, ...) at click time. Pinning process.execPath here would break the icon
  // on the next `nvm install`.
  const wrapper = path.join(repoRoot, "scripts", "quiver-hub");
  const appsDir = path.join(os.homedir(), ".local", "share", "applications");
  const iconsDir = path.join(os.homedir(), ".local", "share", "icons", "hicolor", "512x512", "apps");

  fs.mkdirSync(appsDir, { recursive: true });

  // Desktop Entry Exec args containing reserved chars (e.g. spaces — this repo path
  // has them) must be double-quoted, with " $ ` \ escaped. Without this the path
  // splits into separate args and the launcher never starts.
  const execArg = (s) => `"${s.replace(/(["$`\\])/g, "\\$1")}"`;
  const execLine = (...args) => args.map(execArg).join(" ");
  const envPrefix = bakedPort ? `env QUIVER_PORT=${bakedPort} ` : "";

  try {
    fs.chmodSync(wrapper, 0o755);
  } catch {
    /* read-only checkout; the file is committed executable */
  }

  // Install the logo as a themed icon so the entry survives a repo move and
  // follows icon-theme lookups; fall back to the absolute path if that fails.
  let iconRef = icon;
  if (icon) {
    try {
      fs.mkdirSync(iconsDir, { recursive: true });
      fs.copyFileSync(icon, path.join(iconsDir, "quiver-hub.png"));
      iconRef = "quiver-hub";
    } catch {
      iconRef = icon;
    }
  }

  function writeDesktop(filename, fields, extraSections = "") {
    const body =
      "[Desktop Entry]\n" +
      Object.entries(fields)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n") +
      "\n" +
      extraSections;
    const dest = path.join(appsDir, filename);
    fs.writeFileSync(dest, body, { mode: 0o755 });
    return dest;
  }

  const start = writeDesktop(
    "quiver-hub.desktop",
    {
      Type: "Application",
      Name: "Quiver Hub",
      Comment: "Quiver UAV ground station — boots the local server and opens it in your browser",
      TryExec: wrapper,
      Exec: envPrefix + execLine(wrapper, "start"),
      Icon: iconRef,
      Terminal: "false",
      Categories: "Utility;",
      Keywords: "quiver;drone;uav;ground station;telemetry;",
      StartupNotify: "true",
      // Right-click / long-press action on the same icon.
      Actions: "stop;",
    },
    `\n[Desktop Action stop]\nName=Stop Quiver Hub\nExec=${envPrefix}${execLine(wrapper, "stop")}\n`
  );

  const stop = writeDesktop("quiver-hub-stop.desktop", {
    Type: "Application",
    Name: "Quiver Hub (Stop)",
    Comment: "Stop the running Quiver Hub server",
    TryExec: wrapper,
    Exec: envPrefix + execLine(wrapper, "stop"),
    Icon: iconRef,
    Terminal: "false",
    Categories: "Utility;",
    StartupNotify: "false",
  });

  // Refresh the launcher cache (best-effort).
  spawnSync("update-desktop-database", [appsDir], { stdio: "ignore" });

  console.log("[install] Installed desktop launchers:");
  console.log(`  • ${start}`);
  console.log(`  • ${stop}`);
  console.log(`  • port: ${bakedPort || "3000 (launcher default)"}`);
  console.log("");
  console.log('Open your app launcher and search "Quiver Hub" — click it to start + open in the browser.');
  console.log("Tip: to also drop it on your Desktop:");
  console.log(`  cp "${start}" ~/Desktop/ && gio set ~/Desktop/quiver-hub.desktop metadata::trusted true`);
}
