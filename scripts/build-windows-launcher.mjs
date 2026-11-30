#!/usr/bin/env node
/**
 * Build QuiverHub.exe, the windowless Windows launcher (scripts/QuiverHubLauncher.cs),
 * with the Quiver logo as its icon, into the Quiver Hub folder.
 *
 * Uses the C# compiler that ships with Windows 10/11 (.NET Framework 4.x,
 * %SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe): nothing to
 * install, and because the exe is built on this machine rather than downloaded
 * it carries no Mark-of-the-Web, so SmartScreen does not prompt for it.
 *
 * Run: pnpm app:exe   (pnpm app:install runs it too)
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { iconPath, isWindows } from "./platform.mjs";

export const LAUNCHER_EXE = "QuiverHub.exe";

/** Where the generated .ico lives (outside the repo so it survives a clean checkout). */
export function windowsIconFile() {
  return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "QuiverHub", "quiver-hub.ico");
}

/**
 * Convert the PNG logo into a 256x256 PNG-compressed .ico (letterboxed; the
 * logo is not square). Returns the .ico path, or null when it failed.
 */
export function makeWindowsIcon(srcPng, dest = windowsIconFile()) {
  if (!srcPng) return null;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  // Values reach PowerShell through the environment, never interpolated.
  const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile($env:QH_SRC_PNG)
$size = 256
$bmp = New-Object System.Drawing.Bitmap $size, $size
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.Clear([System.Drawing.Color]::Transparent)
$scale = [Math]::Min($size / $src.Width, $size / $src.Height)
$w = [int]($src.Width * $scale); $h = [int]($src.Height * $scale)
$g.DrawImage($src, [int](($size - $w) / 2), [int](($size - $h) / 2), $w, $h)
$g.Dispose(); $src.Dispose()
$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
$png = $ms.ToArray()
$fs = [System.IO.File]::Create($env:QH_ICO)
$bw = New-Object System.IO.BinaryWriter $fs
$bw.Write([UInt16]0); $bw.Write([UInt16]1); $bw.Write([UInt16]1)               # ICONDIR: reserved, type=icon, count=1
$bw.Write([Byte]0); $bw.Write([Byte]0); $bw.Write([Byte]0); $bw.Write([Byte]0)  # 256x256 (0 = 256), no palette
$bw.Write([UInt16]1); $bw.Write([UInt16]32)                                   # planes, bpp
$bw.Write([UInt32]$png.Length); $bw.Write([UInt32]22)                         # size, offset
$bw.Write($png); $bw.Close()
`;
  const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, QH_SRC_PNG: srcPng, QH_ICO: dest },
  });
  if (res.status !== 0 || !fs.existsSync(dest)) {
    console.warn(`[launcher] icon conversion failed: ${(res.stderr || "").trim().split(/\r?\n/)[0] || "unknown error"}`);
    return null;
  }
  return dest;
}

/** The in-box .NET Framework C# compiler, or null. */
export function findCsc() {
  const windir = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  for (const fw of ["Framework64", "Framework"]) {
    const csc = path.join(windir, "Microsoft.NET", fw, "v4.0.30319", "csc.exe");
    if (fs.existsSync(csc)) return csc;
  }
  return null;
}

/**
 * Compile QuiverHub.exe into repoRoot. Returns its path; throws with a
 * readable message when it cannot be built.
 */
export function buildWindowsLauncher(repoRoot, { ico } = {}) {
  if (!isWindows) throw new Error("QuiverHub.exe can only be built on Windows");
  const csc = findCsc();
  if (!csc) throw new Error("the .NET Framework C# compiler (csc.exe) was not found");
  const source = path.join(repoRoot, "scripts", "QuiverHubLauncher.cs");
  if (!fs.existsSync(source)) throw new Error(`missing ${source}`);

  const out = path.join(repoRoot, LAUNCHER_EXE);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-launcher-"));
  try {
    // Stamp the exe with the Hub version (Properties → Details).
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    const numeric = (String(pkg.version).match(/^\d+(\.\d+){0,3}/)?.[0] || "0.0.0").split(".");
    while (numeric.length < 4) numeric.push("0");
    const versionFile = path.join(tmp, "Version.cs");
    fs.writeFileSync(
      versionFile,
      `[assembly: System.Reflection.AssemblyVersion("${numeric.join(".")}")]\n` +
        `[assembly: System.Reflection.AssemblyFileVersion("${numeric.join(".")}")]\n` +
        `[assembly: System.Reflection.AssemblyInformationalVersion("${String(pkg.version).replace(/[^\w.+-]/g, "")}")]\n`
    );
    // Build next to the target, then swap in, so a failed build never leaves a broken exe.
    const staged = path.join(tmp, LAUNCHER_EXE);
    const args = [
      "/nologo",
      "/target:winexe",
      "/optimize+",
      "/platform:anycpu",
      `/out:${staged}`,
      "/r:System.Windows.Forms.dll",
      ...(ico && fs.existsSync(ico) ? [`/win32icon:${ico}`] : []),
      source,
      versionFile,
    ];
    const res = spawnSync(csc, args, { encoding: "utf8", windowsHide: true });
    if (res.status !== 0 || !fs.existsSync(staged)) {
      throw new Error(`csc failed:\n${(res.stdout || "") + (res.stderr || "")}`.trim());
    }
    try {
      fs.copyFileSync(staged, out);
    } catch (err) {
      if (err.code === "EBUSY" || err.code === "EPERM") {
        throw new Error(`${out} is in use — close Quiver Hub's launcher and retry`);
      }
      throw err;
    }
    return out;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Standalone: pnpm app:exe
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!isWindows) {
    console.error("[launcher] QuiverHub.exe is the Windows launcher; on Linux use `pnpm app:install`.");
    process.exit(1);
  }
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  try {
    const ico = makeWindowsIcon(iconPath(repoRoot));
    const exe = buildWindowsLauncher(repoRoot, { ico });
    console.log(`[launcher] built ${exe}`);
  } catch (err) {
    console.error(`[launcher] ${err.message}`);
    process.exit(1);
  }
}
