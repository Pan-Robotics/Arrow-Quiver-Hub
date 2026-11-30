/**
 * Hub-side serving of the companion suite, on every OS the Hub runs on
 * (Linux and Windows). The Pi always receives LF text, and the manifest hash
 * always matches the bytes served, even when the Hub's copy has CRLF.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import type { Server } from "node:http";
import { buildSuiteManifest, readSuitePayload, registerCompanionSuiteRoutes, resolveSuiteFile } from "./companionSuite";

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

describe("companion suite serving (cross-platform)", () => {
  let dir = "";
  let server: Server;
  let base = "";
  const previousSuiteDir = process.env.COMPANION_SUITE_DIR;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "quiver-suite-"));
    // A suite as a Windows checkout without .gitattributes would leave it.
    writeFileSync(join(dir, "installer_common.sh"), "#!/usr/bin/env bash\r\nset -euo pipefail\r\necho ok\r\n");
    writeFileSync(join(dir, "bootstrap_companion.sh"), "#!/usr/bin/env bash\r\necho boot\r\n");
    writeFileSync(join(dir, "service.py"), "#!/usr/bin/env python3\r\nprint('hi')\r\n");
    writeFileSync(join(dir, "unit.service"), "[Unit]\r\nDescription=x\r\n");
    writeFileSync(join(dir, "blob.bin"), Buffer.from([0x00, 0x0d, 0x0a, 0xff])); // binary: untouched
    writeFileSync(join(dir, ".env"), "API_KEY=secret\r\n"); // never served
    process.env.COMPANION_SUITE_DIR = dir;

    const app = express();
    registerCompanionSuiteRoutes(app);
    await new Promise<void>(r => {
      server = app.listen(0, "127.0.0.1", () => r());
    });
    const a = server.address();
    base = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
  });

  afterAll(async () => {
    await new Promise<void>(r => server.close(() => r()));
    if (previousSuiteDir === undefined) delete process.env.COMPANION_SUITE_DIR;
    else process.env.COMPANION_SUITE_DIR = previousSuiteDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it("normalizes CRLF to LF for text the Pi executes, and leaves binaries alone", () => {
    expect(readSuitePayload(join(dir, "installer_common.sh")).toString()).toBe("#!/usr/bin/env bash\nset -euo pipefail\necho ok\n");
    expect(readSuitePayload(join(dir, "service.py")).includes("\r")).toBe(false);
    expect(readSuitePayload(join(dir, "unit.service")).includes("\r")).toBe(false);
    expect(readSuitePayload(join(dir, "blob.bin"))).toEqual(readFileSync(join(dir, "blob.bin")));
  });

  it("serves install.sh and suite files with LF, matching the manifest hashes", async () => {
    const manifest = buildSuiteManifest(dir);
    expect(Object.keys(manifest.files)).not.toContain(".env");

    const install = Buffer.from(await (await fetch(`${base}/companion/install.sh`)).arrayBuffer());
    expect(install.includes("\r")).toBe(false);
    expect(sha256(install)).toBe(manifest.files["bootstrap_companion.sh"].sha256);

    for (const name of ["installer_common.sh", "service.py", "unit.service", "blob.bin"]) {
      const res = await fetch(`${base}/companion/files/${name}`);
      expect(res.status).toBe(200);
      const body = Buffer.from(await res.arrayBuffer());
      expect(sha256(body)).toBe(manifest.files[name].sha256);
      expect(body.length).toBe(manifest.files[name].size);
    }
    expect((await fetch(`${base}/companion/files/.env`)).status).toBe(404);
  });

  it("refuses traversal with either path separator", () => {
    expect(resolveSuiteFile(dir, "../outside.sh")).toBeNull();
    expect(resolveSuiteFile(dir, "..\\outside.sh")).toBeNull();
  });
});
