#!/usr/bin/env node
/**
 * Build a distributable Quiver Hub release for one desktop platform.
 *
 *   pnpm package:linux    → release/quiver-hub-<version>-linux.tar.gz
 *   pnpm package:windows  → release/quiver-hub-<version>-windows.zip
 *   pnpm package          → the platform this machine runs
 *   (or: node scripts/package-release.mjs --platform=linux|windows)
 *
 * Each archive contains everything needed to run the Hub from a download: the
 * prebuilt app (dist/), the DB migrations (drizzle/), the launcher scripts for
 * that platform, the companion suite the Hub serves to the Pi
 * (companion_scripts/), package.json + lockfile, and a platform-specific
 * INSTALL.md. It deliberately excludes node_modules and source: the recipient
 * runs `pnpm install --prod` once (which fetches the native better-sqlite3
 * binary for their OS), then `pnpm app` or `pnpm app:install`.
 *
 * The companion suite is always LF: it runs on the Pi (Linux) whichever OS the
 * Hub runs on. Packaging fails if any of its text files contains CRLF.
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import { isWindows, runPnpm } from "./platform.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));

const PLATFORMS = ["linux", "windows"];
const argPlatform = process.argv.find((a) => a.startsWith("--platform="))?.split("=")[1];
const platform = argPlatform || (isWindows ? "windows" : "linux");
if (!PLATFORMS.includes(platform)) {
  console.error(`[package] unknown --platform=${platform} (expected: ${PLATFORMS.join(", ")})`);
  process.exit(2);
}

const name = `quiver-hub-${pkg.version}-${platform}`;
const releaseDir = path.join(repoRoot, "release");
const stageDir = path.join(releaseDir, name);
const archive = path.join(releaseDir, platform === "windows" ? `${name}.zip` : `${name}.tar.gz`);

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { cwd: repoRoot, stdio: "inherit", windowsHide: true, ...opts });
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed`);
}

// 1) Build (always, so the artifact is fresh).
if (process.env.QUIVER_PACKAGE_SKIP_BUILD !== "1") {
  console.log("[package] building…");
  const res = runPnpm(repoRoot, ["build"]);
  if (res.status !== 0) throw new Error("pnpm build failed");
}
if (!fs.existsSync(path.join(repoRoot, "dist", "index.js"))) {
  throw new Error("build did not produce dist/index.js");
}

// 2) Stage the runtime files.
console.log(`[package] staging ${name}…`);
fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });

// Launcher files that belong to the other platform (or to development only).
const devOnly = ["test-privileged.sh", "smoke-release.mjs"];
const notForThisPlatform = {
  linux: new Set(["quiver-hub.cmd", "QuiverHubLauncher.cs", "build-windows-launcher.mjs", ...devOnly]),
  windows: new Set(["quiver-hub", ...devOnly]),
}[platform];

// companion_scripts ships too: the Hub serves the single-command Pi installer
// (/companion/install.sh + manifest) from that folder at runtime.
const include = ["dist", "drizzle", "scripts", "companion_scripts", "package.json", "pnpm-lock.yaml", ".env.example"];
for (const item of include) {
  const src = path.join(repoRoot, item);
  if (!fs.existsSync(src)) {
    console.warn(`[package] skipping missing ${item}`);
    continue;
  }
  fs.cpSync(src, path.join(stageDir, item), {
    recursive: true,
    filter: (p) => {
      // Never ship local companion secrets/caches, even if a developer has them.
      if (/(^|[\\/])(\.env|forwarder\.env|go2rtc\.yaml|firmware_puller\.param|companion-suite\.manifest\.json|__pycache__|.*\.pyc)$/.test(p)) return false;
      if (item === "scripts" && notForThisPlatform.has(path.basename(p))) return false;
      return true;
    },
  });
}

// 2a) The Pi runs these: refuse to ship CRLF (it breaks bash, shebangs, systemd).
const crlf = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(sh|py|lua|service|example|txt|md|json|conf|ya?ml)$/i.test(entry.name) && fs.readFileSync(full).includes("\r\n")) {
      crlf.push(path.relative(stageDir, full));
    }
  }
};
walk(path.join(stageDir, "companion_scripts"));
if (crlf.length) {
  throw new Error(
    `companion files with CRLF line endings (would break on the Pi):\n  ${crlf.join("\n  ")}\n` +
      "Check out with the repo's .gitattributes (git add --renormalize .) and re-run."
  );
}

// 2a') Linux: the launcher wrapper and shell scripts are executable in the
//      archive (a no-op when packaging on Windows; CI packages Linux on Linux).
if (platform === "linux" && !isWindows) {
  for (const rel of ["scripts/quiver-hub", ...fs.readdirSync(path.join(stageDir, "companion_scripts")).filter((f) => f.endsWith(".sh")).map((f) => `companion_scripts/${f}`)]) {
    try {
      fs.chmodSync(path.join(stageDir, rel), 0o755);
    } catch {
      /* optional file */
    }
  }
}

// 2b) Record provenance: the Hub's /companion/manifest.json reports this commit
//     to the Pi installer when the packaged tree has no .git directory.
const gitSha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8", windowsHide: true });
const commit = gitSha.status === 0 ? gitSha.stdout.trim() : null;
fs.writeFileSync(
  path.join(stageDir, "release.json"),
  JSON.stringify({ name: "quiver-hub", version: pkg.version, platform, commit, built_at: new Date().toISOString() }, null, 2) + "\n"
);

// 3) Generate the platform's INSTALL.md.
fs.writeFileSync(path.join(stageDir, "INSTALL.md"), platform === "windows" ? windowsInstall() : linuxInstall());

// 4) Archive it.
console.log("[package] creating archive…");
fs.rmSync(archive, { force: true });
if (platform === "windows") {
  if (isWindows) {
    // Windows 10+ ships bsdtar as System32\tar.exe; -a picks the format from
    // the .zip extension. Use it explicitly: a Git-for-Windows GNU tar earlier
    // on PATH cannot write zip.
    const tar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    run(tar, ["-a", "-c", "-f", archive, "-C", releaseDir, name]);
  } else {
    run("zip", ["-q", "-r", archive, name], { cwd: releaseDir });
  }
} else {
  run("tar", ["czf", archive, "-C", releaseDir, name]);
}
fs.rmSync(stageDir, { recursive: true, force: true });

const sizeMb = (fs.statSync(archive).size / 1e6).toFixed(1);
console.log(`[package] done → ${path.relative(repoRoot, archive)} (${sizeMb} MB)`);

// ---------------------------------------------------------------------------

function companionSection(shellHint) {
  return `## Companion computer (Raspberry Pi)
Open Drone Configuration -> "Install on the companion computer", pick the Hub's
address as the Pi reaches it (the tailnet address is offered first) and run the
printed one-line \`curl ... | sudo bash\` command on the Pi${shellHint}. The
installer is served from this package's \`companion_scripts/\` folder.

See the project README for configuration and Tailscale remote access.
`;
}

function linuxInstall() {
  return `# Quiver Hub ${pkg.version} for Linux — Install

A self-contained local ground station for Project Quiver. No cloud account and
no database server — it uses an embedded SQLite DB and local file storage, both
created on first run.

## Requirements
- Node.js 22+
- pnpm  (\`corepack enable\`, or \`npm install -g pnpm\`)

## Install
\`\`\`bash
tar xzf ${name}.tar.gz && cd ${name}
pnpm install --prod        # runtime deps only (fetches better-sqlite3 for this machine)
\`\`\`

## Run
\`\`\`bash
# Desktop app: adds a clickable "Quiver Hub" launcher (and a Stop action), then click it
pnpm app:install

# Or start the server and open the browser directly:
pnpm app
# Stop it:
pnpm app:stop
\`\`\`

First run creates \`./data\` (SQLite DB + uploaded files) and serves the Hub at
http://localhost:3000, listening on every interface so the drone's Raspberry Pi
can reach it. Set a fixed port for the launcher with \`QUIVER_PORT=<n> pnpm app:install\`.

Custom app parsers (App Builder) need Python 3 (\`python3\`) on the Hub machine.

${companionSection("")}`;
}

function windowsInstall() {
  return `# Quiver Hub ${pkg.version} for Windows — Install

A self-contained local ground station for Project Quiver. No cloud account and
no database server — it uses an embedded SQLite DB and local file storage, both
created on first run.

## Requirements
- Windows 10 or 11 (x64)
- Node.js 22 LTS or newer — https://nodejs.org (the installer adds it to PATH)
- pnpm — in PowerShell: \`corepack enable pnpm\` (as Administrator), or \`npm install -g pnpm\`

## Install
1. Extract \`${name}.zip\` somewhere permanent, e.g. \`C:\\QuiverHub\` or your
   Documents folder (not Downloads, and not inside a OneDrive-synced folder:
   the Hub keeps its database in \`.\\data\`).
2. Open PowerShell in that folder and run:
   \`\`\`powershell
   pnpm install --prod        # runtime deps only (fetches better-sqlite3 for Windows)
   pnpm app:install           # Start Menu + Desktop shortcuts
   \`\`\`

## Run
\`pnpm app:install\` also builds **QuiverHub.exe** in this folder — a small
windowless launcher compiled on your machine with the C# compiler built into
Windows (nothing extra to install, and no SmartScreen prompt since it is not a
download). Rebuild it any time with \`pnpm app:exe\`.

- Start: the **Quiver Hub** shortcut (Start Menu or Desktop), or double-click
  \`QuiverHub.exe\`. It starts the server in the background and opens the Hub
  in an app window (Chrome or Edge).
- Stop: **Stop Quiver Hub** in the Start Menu (Quiver Hub folder), or
  \`QuiverHub.exe stop\`.
- From a terminal instead: \`pnpm app\` / \`pnpm app:stop\`.
- Launcher log: \`.\\data\\launcher.log\`.

The first start may show a **Windows Defender Firewall** prompt for Node.js:
allow it on **Private networks** so the drone's Raspberry Pi can reach the Hub
(over Tailscale or the local network). Set a fixed port for the shortcuts with
\`$env:QUIVER_PORT=3005; pnpm app:install\`.

First run creates \`.\\data\` (SQLite DB + uploaded files) and serves the Hub at
http://localhost:3000, listening on every interface. Logs: \`.\\data\\hub.log\`.

Optional:
- **Tailscale for Windows** (https://tailscale.com/download/windows) — the Hub
  detects its tailnet address automatically and offers it to the Pi installer.
- **Python 3** (https://www.python.org, tick "Add to PATH") — only for custom
  app parsers in the App Builder. Set \`QUIVER_PYTHON\` to use a specific interpreter.

To remove the shortcuts, delete the "Quiver Hub" folder in the Start Menu and
the Desktop shortcut.

${companionSection(" (the Pi runs Linux; nothing on the Pi changes when the Hub runs on Windows)")}`;
}
