/**
 * Locate a Python 3 interpreter for the custom-app parser sandbox, on Linux,
 * macOS and Windows alike.
 *
 * Linux/macOS: python3.11, python3, python on PATH.
 * Windows:     the `py -3` launcher (python.org installs), then python /
 *              python3 / python3.x on PATH. The Microsoft Store "App execution
 *              alias" stubs (python.exe / python3.exe that only print "Python
 *              was not found") exit non-zero and are skipped by the probe.
 * Any OS:      QUIVER_PYTHON=<path or command> overrides the search.
 */
import { spawnSync } from "node:child_process";

export type PythonCommand = { command: string; args: string[] };

let cached: PythonCommand | null | undefined;

function candidates(): PythonCommand[] {
  const list: PythonCommand[] = [];
  const override = process.env.QUIVER_PYTHON?.trim();
  if (override) list.push({ command: override, args: [] });
  if (process.platform === "win32") {
    list.push({ command: "py", args: ["-3"] });
    for (const c of ["python", "python3", "python3.13", "python3.12", "python3.11"]) list.push({ command: c, args: [] });
  } else {
    for (const c of ["python3.11", "python3", "python"]) list.push({ command: c, args: [] });
  }
  return list;
}

/** The first working Python 3 interpreter, or null. Cached after the first probe. */
export function findPython(): PythonCommand | null {
  if (cached !== undefined) return cached;
  for (const candidate of candidates()) {
    try {
      const probe = spawnSync(candidate.command, [...candidate.args, "-c", "import sys; print(sys.version_info[0])"], {
        encoding: "utf8",
        timeout: 5_000,
        windowsHide: true,
      });
      if (probe.status === 0 && probe.stdout.trim() === "3") {
        cached = candidate;
        console.log(`[Python] Using ${[candidate.command, ...candidate.args].join(" ")}`);
        return cached;
      }
    } catch {
      // not runnable: try the next candidate
    }
  }
  cached = null;
  return null;
}

/** Human-readable list of what findPython() tries, for error messages. */
export function pythonCandidatesDescription(): string {
  return candidates()
    .map(c => [c.command, ...c.args].join(" "))
    .join(", ");
}

/**
 * Minimal environment for a sandboxed Python child. PYTHONPATH/PYTHONHOME are
 * left out on purpose. Windows needs SYSTEMROOT (sockets, random, encodings)
 * and the profile directories (Store-installed Python resolves through them).
 */
export function pythonEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    PYTHONUNBUFFERED: "1",
    PYTHONIOENCODING: "utf-8",
  };
  const passthrough =
    process.platform === "win32"
      ? ["SYSTEMROOT", "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PATHEXT", "COMSPEC", "HOMEDRIVE", "HOMEPATH"]
      : ["HOME", "TMPDIR", "LANG", "LC_ALL"];
  for (const key of passthrough) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}
