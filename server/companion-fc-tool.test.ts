/**
 * Companion FC maintenance tool (companion_scripts/fc_tool.py): MAVLink 2
 * framing, frame splitting, STATUSTEXT reassembly and CLI validation. No FC.
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";

const companionDirectory = path.resolve(import.meta.dirname, "..", "companion_scripts");

function runPython(code: string, args: string[] = []) {
  const result = spawnSync("python3", args.length ? [path.join(companionDirectory, "fc_tool.py"), ...args] : ["-c", code], {
    cwd: companionDirectory,
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, PYTHONPATH: companionDirectory },
  });
  return result;
}

describe("fc_tool.py MAVLink framing", () => {
  it("builds the exact pre-arm command frame the FC accepted on the bench", () => {
    const result = runPython(`
import fc_tool
print(fc_tool.mavlink2_frame(76, fc_tool.command_long(401), seq=0).hex())
`);
    expect(result.status, result.stderr).toBe(0);
    // Captured 2026-12-01: MAV_CMD_RUN_PREARM_CHECKS, acknowledged with MAV_RESULT_ACCEPTED.
    expect(result.stdout.trim()).toBe("fd20000000f9be4c000000000000000000000000000000000000000000000000000000000000910101014efb");
  });

  it("trims trailing zero bytes, splits v1/v2 frames and reassembles chunked status texts", () => {
    const result = runPython(`
import json, struct, fc_tool
basic = fc_tool.mavlink2_frame(12900, bytes([0, 0]) + bytes(20) + bytes([1, 2]) + b"223040002".ljust(20, b"\\x00"))
def statustext(text, text_id=0, chunk=0):
    payload = bytes([6]) + text.encode().ljust(50, b"\\x00") + struct.pack("<HB", text_id, chunk)
    return bytes([0xFD, len(payload), 0, 0, 0, 1, 1, 253, 0, 0]) + payload + b"\\x00\\x00"
v1 = bytes([0xFE, 3, 0, 1, 1, 77, 0x91, 0x01, 0]) + b"\\x00\\x00"
datagram = (statustext("PreArm: Scripting: /APM/scripts/net_webserver_put.", 7, 0)
            + statustext("lua exceeded time limit", 7, 1) + statustext("PreArm: RC not found") + v1)
frames = fc_tool.split_frames(datagram)
print(json.dumps({
  "basic_len": basic[1], "basic_msgid": basic[7] | basic[8] << 8,
  "msgids": [m for m, _ in frames],
  "texts": fc_tool.status_texts(frames),
}))
`);
    expect(result.status, result.stderr).toBe(0);
    const out = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1) ?? "null");
    expect(out.basic_len).toBe(33); // 2 + 20 + 2 + "223040002": trailing zeros trimmed
    expect(out.basic_msgid).toBe(12900);
    expect(out.msgids).toEqual([253, 253, 253, 77]);
    expect(out.texts).toEqual([
      "PreArm: RC not found",
      "PreArm: Scripting: /APM/scripts/net_webserver_put.lua exceeded time limit",
    ]);
  });
});

describe("fc_tool.py command line", () => {
  it("lists its commands and rejects malformed input before touching the FC", () => {
    const help = runPython("", ["--help"]);
    expect(help.status).toBe(0);
    for (const command of ["backup", "set", "restore", "prearm", "reboot", "upload-script", "basic-id"]) {
      expect(help.stdout).toContain(command);
    }
    const bad = runPython("", ["basic-id", "two", "1", "X"]);
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("invalid int value");
  });
});
