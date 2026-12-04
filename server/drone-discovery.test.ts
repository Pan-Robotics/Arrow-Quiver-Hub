/**
 * Bringing an existing drone onto a Hub: tailnet discovery, HubLink key
 * verification, share codes and the import itself (real temp SQLite).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(path.join(tmpdir(), "quiver-discovery-"));
process.env.DATABASE_URL = path.join(dir, "test.db");

const db = await import("./db");
const { appRouter } = await import("./routers");
const discovery = await import("./droneDiscovery");
const {
  parseTailscalePeers, discoverTailnetDrones, probeHubLinkHealth, verifyHubLinkKey, verifyExistingDrone,
  encodeShareCode, decodeShareCode, tailnetIpFor,
} = discovery;

type Caller = ReturnType<typeof appRouter.createCaller>;
let caller: Caller;

beforeAll(async () => {
  await db.migrateDb();
  caller = appRouter.createCaller({ req: {} as any, res: {} as any, user: await db.getLocalUser() });
});

afterAll(() => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows keeps the SQLite file open */ }
});

const STATUS = JSON.stringify({
  Self: { HostName: "operator-laptop", TailscaleIPs: ["100.67.41.42"] },
  Peer: {
    a: { HostName: "Quiver-HOU", DNSName: "quiver-hou.tailf0ab38.ts.net.", TailscaleIPs: ["100.75.199.10", "fd7a::1"], OS: "linux", Online: true },
    b: { HostName: "old-pi", DNSName: "old-pi.tailf0ab38.ts.net.", TailscaleIPs: ["100.94.16.31"], OS: "linux", Online: false },
    c: { HostName: "phone", DNSName: "", TailscaleIPs: ["100.80.1.2"], OS: "android", Online: true },
  },
});

describe("tailnet discovery", () => {
  it("parses peers: MagicDNS name without the trailing dot, first IPv4, online flag", () => {
    expect(parseTailscalePeers(STATUS)).toEqual([
      { hostName: "Quiver-HOU", dnsName: "quiver-hou.tailf0ab38.ts.net", ip: "100.75.199.10", os: "linux", online: true },
      { hostName: "old-pi", dnsName: "old-pi.tailf0ab38.ts.net", ip: "100.94.16.31", os: "linux", online: false },
      { hostName: "phone", dnsName: null, ip: "100.80.1.2", os: "android", online: true },
    ]);
    expect(parseTailscalePeers(null)).toEqual([]);
    expect(parseTailscalePeers("not json")).toEqual([]);
  });

  it("probes online peers by IP, dials by MagicDNS name, and keeps only HubLink drones", async () => {
    const probed: string[] = [];
    const found = await discoverTailnetDrones({
      peers: parseTailscalePeers(STATUS),
      probe: async (host, port) => {
        probed.push(`${host}:${port}`);
        return host === "100.75.199.10"
          ? { droneId: "QVR-US01-0003", subscribers: 1, leaseHeldBy: null, telemetryStale: false, lastSampleAgeS: 0.2 }
          : null;
      },
    });
    expect(probed.sort()).toEqual(["100.75.199.10:8765", "100.80.1.2:8765"]); // offline peer skipped
    expect(found).toEqual([{
      droneId: "QVR-US01-0003", subscribers: 1, leaseHeldBy: null, telemetryStale: false, lastSampleAgeS: 0.2,
      host: "quiver-hou.tailf0ab38.ts.net", ip: "100.75.199.10", port: 8765, peerHostName: "Quiver-HOU", os: "linux",
    }]);
    expect(tailnetIpFor("quiver-hou.tailf0ab38.ts.net", parseTailscalePeers(STATUS))).toBe("100.75.199.10");
  });

  it("accepts only a HubLink health response", async () => {
    const fake = (body: unknown, ok = true) => async () => ({ ok, json: async () => body });
    expect(await probeHubLinkHealth("h", 8765, 100, fake({ service: "hublink", drone_id: "d1", subscribers: 2 })))
      .toMatchObject({ droneId: "d1", subscribers: 2 });
    expect(await probeHubLinkHealth("h", 8765, 100, fake({ service: "hub", drone_id: "d1" }))).toBeNull();
    expect(await probeHubLinkHealth("h", 8765, 100, fake({ service: "hublink" }))).toBeNull();
    expect(await probeHubLinkHealth("h", 8765, 100, fake({}, false))).toBeNull();
    expect(await probeHubLinkHealth("h", 8765, 100, async () => { throw new Error("ECONNREFUSED"); })).toBeNull();
  });
});

describe("HubLink key verification", () => {
  type Handlers = Parameters<NonNullable<Parameters<typeof verifyHubLinkKey>[3]>["socketFactory"] & {}>[2];
  const factory = (script: (h: Handlers) => void) => {
    let offered: string[] = [];
    let url = "";
    const f = (u: string, protocols: string[], h: Handlers) => {
      url = u; offered = protocols;
      setTimeout(() => script(h), 0);
      return { send() {}, close() {} };
    };
    return { f, seen: () => ({ url, offered }) };
  };

  it("is ok once the drone's hello arrives, presenting the key as the pull subscriber does", async () => {
    const s = factory(h => { h.onOpen(); h.onMessage(JSON.stringify({ type: "hello", protocol: 1, services: [] })); });
    expect(await verifyHubLinkKey("100.75.199.10", 8765, "secret-key", { socketFactory: s.f })).toEqual({ ok: true });
    expect(s.seen()).toEqual({ url: "ws://100.75.199.10:8765/", offered: ["quiver.stream.v1", "bearer.secret-key"] });
  });

  it("reports a refused key (upgrade rejected before open) and a timeout", async () => {
    const refused = factory(h => { h.onError(new Error("401")); h.onClose(1006, ""); });
    expect(await verifyHubLinkKey("h", 8765, "wrong-key", { socketFactory: refused.f }))
      .toEqual({ ok: false, error: "the drone refused this API key" });
    const silent = factory(() => { /* never answers */ });
    const result = await verifyHubLinkKey("h", 8765, "k".repeat(10), { socketFactory: silent.f, timeoutMs: 50 });
    expect(result.ok).toBe(false);
  });

  it("checks the drone ID and falls back to the next host", async () => {
    const health = { droneId: "QVR-1", subscribers: 0, leaseHeldBy: null, telemetryStale: false, lastSampleAgeS: 1 };
    const probe = async (host: string) => (host === "100.75.199.10" ? health : null);
    const okKey = async () => ({ ok: true as const });
    expect(await verifyExistingDrone({ hosts: ["dead.ts.net", "100.75.199.10"], port: 8765, apiKey: "k", droneId: "QVR-1" },
      { probe, verifyKey: okKey })).toEqual({ ok: true, host: "100.75.199.10", droneId: "QVR-1" });
    expect(await verifyExistingDrone({ hosts: ["100.75.199.10"], port: 8765, apiKey: "k", droneId: "OTHER" },
      { probe, verifyKey: okKey })).toEqual({ ok: false, error: '100.75.199.10 is drone "QVR-1", not "OTHER"' });
    const bad = await verifyExistingDrone({ hosts: ["100.75.199.10"], port: 8765, apiKey: "k" },
      { probe, verifyKey: async () => ({ ok: false as const, error: "the drone refused this API key" }) });
    expect(bad).toEqual({ ok: false, error: "QVR-1: the drone refused this API key" });
  });
});

describe("share codes", () => {
  const share = { droneId: "QVR-US01-0003", name: "Houston", host: "quiver-hou.tailf0ab38.ts.net", ip: "100.75.199.10", port: 8765, apiKey: "A".repeat(43) };

  it("round-trips and rejects foreign or damaged codes", () => {
    const code = encodeShareCode(share);
    expect(code.startsWith("quiver-drone:1:")).toBe(true);
    expect(decodeShareCode(`  ${code}\n`)).toEqual(share);
    expect(() => decodeShareCode("hello")).toThrow(/Not a Quiver drone share code/);
    expect(() => decodeShareCode(code.slice(0, -10))).toThrow();
    expect(() => decodeShareCode(encodeShareCode({ ...share, droneId: "bad id!" }))).toThrow(/Invalid drone ID/);
  });

  it("is produced by the Hub that has the drone, and only for a pull-mode drone", async () => {
    await db.upsertDrone({ droneId: "push_only" });
    await db.createApiKey("push_only");
    await expect(caller.drones.shareCode({ droneId: "push_only" })).rejects.toThrow(/pull-mode/);

    await db.importExistingDrone({ droneId: "shared_one", tailnetHost: "100.75.199.10", streamPort: 8765, apiKey: "B".repeat(43) });
    const { code } = await caller.drones.shareCode({ droneId: "shared_one" });
    expect(decodeShareCode(code)).toMatchObject({ droneId: "shared_one", host: "100.75.199.10", ip: "100.75.199.10", port: 8765, apiKey: "B".repeat(43) });
  });
});

describe("importing an existing drone", () => {
  it("saves it in pull mode with the drone's own key, which the subscriber then presents", async () => {
    await db.upsertDrone({ droneId: "existing_1" });
    await db.createApiKey("existing_1", "generated here"); // a key the drone does not know
    const { drone, created } = await db.importExistingDrone({
      droneId: "existing_1", name: "Field unit", tailnetHost: "quiver-hou.tailf0ab38.ts.net", streamPort: 8766, apiKey: "C".repeat(43),
    });
    expect(created).toBe(false);
    expect(drone).toMatchObject({ ingestMode: "pull", tailnetHost: "quiver-hou.tailf0ab38.ts.net", streamPort: 8766 });
    expect(await db.getActiveApiKeyForDrone("existing_1")).toBe("C".repeat(43));

    const fresh = await db.importExistingDrone({ droneId: "new_1", tailnetHost: "100.1.2.3", streamPort: 8765, apiKey: "D".repeat(43) });
    expect(fresh.created).toBe(true);
    // Importing again (same key) is an update, not a duplicate.
    expect((await db.importExistingDrone({ droneId: "new_1", tailnetHost: "100.1.2.4", streamPort: 8765, apiKey: "D".repeat(43) })).drone.tailnetHost).toBe("100.1.2.4");
  });

  it("refuses a key that belongs to a different drone", async () => {
    await expect(db.importExistingDrone({ droneId: "someone_else", tailnetHost: "h", streamPort: 8765, apiKey: "D".repeat(43) }))
      .rejects.toThrow(/already registered to drone "new_1"/);
  });

  it("saves nothing when the drone cannot be verified", async () => {
    await expect(caller.drones.importExisting({ host: "127.0.0.1", port: 9, apiKey: "E".repeat(43), droneId: "ghost" }))
      .rejects.toThrow(/not reachable as HubLink/);
    expect(await db.getDroneByDroneId("ghost")).toBeNull();
  });
});
