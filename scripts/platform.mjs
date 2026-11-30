/**
 * OS-specific plumbing shared by the launcher scripts (launch, stop,
 * install-desktop, package-release), so each of them reads the same on Linux
 * and Windows.
 *
 *   isWindows / isLinux
 *   has(bin)                 is an executable on PATH?
 *   pnpmCommand(repoRoot)    how to invoke pnpm (repo copy, PATH, corepack)
 *   runPnpm(repoRoot, args)  run pnpm synchronously, inheriting stdio
 *   notify(title, body, opt) desktop notification (Linux toast; Windows popup
 *                            only when opt.windows is true, e.g. failures)
 *   listeningPids(port)      pids listening on a TCP port
 *   listeningPorts(pid)      TCP ports a pid listens on
 *   killTree(pid)            stop a process and its children
 */

import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";

export const isWindows = process.platform === "win32";
export const isLinux = process.platform === "linux";

export function has(bin) {
  const probe = isWindows ? "where" : "which";
  return spawnSync(probe, [bin], { stdio: "ignore", windowsHide: true }).status === 0;
}

/**
 * Absolute path of a command on PATH (Windows: via `where`, preferring the
 * .cmd/.exe shim), or the bare name elsewhere. Windows needs the full path: a
 * .cmd shim started by a quoted bare name resolves its own %~dp0 to the
 * *current* directory, so e.g. corepack.cmd looks for itself under cwd.
 */
function resolveCommand(bin) {
  if (!isWindows) return bin;
  const res = spawnSync("where", [bin], { encoding: "utf8", windowsHide: true });
  const hits = (res.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return hits.find((p) => /\.(cmd|exe|bat)$/i.test(p)) || hits[0] || bin;
}

/** [command, prefixArgs] for pnpm, or null: the repo's own copy first, then PATH, then corepack. */
export function pnpmCommand(repoRoot) {
  const local = path.join(repoRoot, "node_modules", ".bin", isWindows ? "pnpm.cmd" : "pnpm");
  if (fs.existsSync(local)) return [local, []];
  if (has("pnpm")) return [resolveCommand("pnpm"), []];
  if (has("corepack")) return [resolveCommand("corepack"), ["pnpm"]];
  return null;
}

/**
 * Run pnpm and return spawnSync's result. On Windows pnpm/corepack are .cmd
 * shims, which Node (since the 2024 BatBadBut fix) only runs through a shell;
 * every argument passed here is a fixed word, never user input, so quoting the
 * command path is all that is needed.
 */
export function runPnpm(repoRoot, args, opts = {}) {
  const pnpm = pnpmCommand(repoRoot);
  if (!pnpm) return { status: 1, error: new Error("pnpm not found (install pnpm, or enable corepack)") };
  const [cmd, prefix] = pnpm;
  if (isWindows) {
    return spawnSync(`"${cmd}"`, [...prefix, ...args], { cwd: repoRoot, stdio: "inherit", shell: true, windowsHide: true, ...opts });
  }
  return spawnSync(cmd, [...prefix, ...args], { cwd: repoRoot, stdio: "inherit", ...opts });
}

/** Logo path — works from source (client/public) or a built/released tree (dist/public). */
export function iconPath(repoRoot) {
  for (const p of ["client/public/quiver-logo.png", "dist/public/quiver-logo.png"]) {
    const abs = path.join(repoRoot, p);
    if (fs.existsSync(abs)) return abs;
  }
  return "";
}

/**
 * Best-effort desktop notification. Linux: a notify-send toast. Windows: a
 * self-dismissing message box, shown only when opt.windows is set (failures,
 * first-run build), because a shortcut-launched Hub has no visible console
 * and a popup per routine event would be noise.
 */
export function notify(title, body = "", opt = {}) {
  try {
    if (isLinux) {
      const icon = opt.icon || "";
      spawnSync("notify-send", ["-a", "Quiver Hub", ...(icon ? ["-i", icon] : []), title, body], { stdio: "ignore" });
    } else if (isWindows && opt.windows) {
      // Text goes in through the environment, never interpolated into the script.
      const script =
        "$s = New-Object -ComObject WScript.Shell; " +
        `$null = $s.Popup($env:QH_BODY, ${Number(opt.seconds ?? 8)}, $env:QH_TITLE, ${opt.error ? 16 : 64})`;
      spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env, QH_TITLE: title, QH_BODY: body },
      }).unref();
    }
  } catch {
    /* no notifier available */
  }
}

/** Parse `netstat -ano -p TCP` (Windows) into [{ port, pid }] for LISTENING sockets. */
function windowsListeners() {
  const out = spawnSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8", windowsHide: true }).stdout || "";
  const rows = [];
  for (const line of out.split(/\r?\n/)) {
    // "  TCP    0.0.0.0:3000    0.0.0.0:0    LISTENING    12345"
    const m = line.trim().match(/^TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i);
    if (m) rows.push({ port: Number(m[1]), pid: Number(m[2]) });
  }
  return rows;
}

/** Linux/macOS: [{ port, pid }] from `ss -ltnp`, else lsof. */
function posixListeners() {
  const rows = [];
  const ss = spawnSync("ss", ["-ltnpH"], { encoding: "utf8" });
  if (ss.status === 0) {
    for (const line of (ss.stdout || "").split("\n")) {
      const port = line.match(/:(\d+)\s+\S+(\s+users:|\s*$)/);
      for (const pid of line.matchAll(/pid=(\d+)/g)) {
        if (port) rows.push({ port: Number(port[1]), pid: Number(pid[1]) });
      }
    }
    return rows;
  }
  const lsof = spawnSync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"], { encoding: "utf8" });
  let pid = 0;
  for (const line of (lsof.stdout || "").split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    const m = line.startsWith("n") && line.match(/:(\d+)$/);
    if (m && pid) rows.push({ port: Number(m[1]), pid });
  }
  return rows;
}

function listeners() {
  try {
    return isWindows ? windowsListeners() : posixListeners();
  } catch {
    return [];
  }
}

export function listeningPids(port) {
  return [...new Set(listeners().filter((r) => r.port === Number(port)).map((r) => r.pid))].filter(Boolean);
}

export function listeningPorts(pid) {
  return [...new Set(listeners().filter((r) => r.pid === Number(pid)).map((r) => r.port))];
}

/** Is a pid alive? */
export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/**
 * Stop a process. POSIX: SIGTERM (the server exits cleanly). Windows has no
 * SIGTERM for a console-less process: taskkill /T ends the whole tree (pnpm dev
 * runs node under tsx under a .cmd shim). SQLite's WAL makes this crash-safe.
 */
export function killTree(pid) {
  if (isWindows) {
    const res = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return res.status === 0;
  }
  try {
    process.kill(pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

/**
 * Windows: pids of node processes whose command line runs this repo's server
 * (dist/index.js, or server/_core/index.ts under tsx). Scoped to repoRoot so
 * unrelated Node processes are never matched.
 */
export function windowsRepoServerPids(repoRoot) {
  if (!isWindows) return [];
  const script =
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | " +
    "Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains($env:QH_REPO.ToLower()) -and " +
    "($_.CommandLine -match 'dist[\\\\/]index\\.js' -or $_.CommandLine -match 'server[\\\\/]_core[\\\\/]index\\.ts') } | " +
    "ForEach-Object { $_.ProcessId }";
  const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, QH_REPO: repoRoot },
  });
  return (res.stdout || "")
    .split(/\s+/)
    .map(Number)
    .filter((n) => n && n !== process.pid);
}
