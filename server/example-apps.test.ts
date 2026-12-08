/**
 * Example custom apps (server/exampleApps.ts): RPLidar Terrain Mapping is no
 * longer a fixed app-bar entry; the App Store installs it as an ordinary,
 * editable custom app (real temp SQLite).
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(path.join(tmpdir(), "quiver-examples-"));
process.env.DATABASE_URL = path.join(dir, "test.db");

const db = await import("./db");
const { appRouter } = await import("./routers");
const { RPLIDAR_TERRAIN_MAPPING } = await import("./exampleApps");

type Caller = ReturnType<typeof appRouter.createCaller>;
let caller: Caller;

beforeAll(async () => {
  await db.migrateDb();
  caller = appRouter.createCaller({ req: {} as any, res: {} as any, user: await db.getLocalUser() });
});

afterAll(() => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows keeps the SQLite file open */ }
});

describe("RPLidar Terrain Mapping example app", () => {
  it("is offered by the store and not installed on a fresh Hub", async () => {
    const examples = await caller.appBuilder.listExampleApps();
    expect(examples).toEqual([expect.objectContaining({ appId: "rplidar-terrain-mapping", name: "RPLidar Terrain Mapping", exists: false })]);
    expect((await caller.appBuilder.getUserApps()).map(app => app.appId)).not.toContain("rplidar-terrain-mapping");
  });

  it("installs as a published stream-subscription custom app bound to the point-cloud stream", async () => {
    await caller.appBuilder.installExampleApp({ appId: "rplidar-terrain-mapping" });
    expect((await caller.appBuilder.getUserApps()).map(app => app.appId)).toContain("rplidar-terrain-mapping");

    const app = (await caller.appBuilder.listApps({ publishedOnly: true })).find(a => a.appId === "rplidar-terrain-mapping")!;
    expect(app).toMatchObject({ dataSource: "stream_subscription", published: "published" });
    const config = JSON.parse(app.dataSourceConfig!);
    expect(config.streams.map((s: { streamId: string }) => s.streamId)).toEqual(["pointcloud"]);
    expect(config.fieldMappings.points).toBe("pointcloud:points");
    const ui = JSON.parse(app.uiSchema!);
    expect(ui.widgets.find((w: { type: string }) => w.type === "canvas").dataBinding.field).toBe("points");
    // Every bound field exists in the schema and has a stream mapping.
    for (const widget of ui.widgets.filter((w: { dataBinding?: unknown }) => w.dataBinding)) {
      expect(Object.keys(JSON.parse(app.dataSchema))).toContain(widget.dataBinding.field);
      expect(config.fieldMappings[widget.dataBinding.field]).toMatch(/^pointcloud:/);
    }
    expect((await caller.appBuilder.listExampleApps())[0].exists).toBe(true);
  });

  it("keeps an edited copy when installed again, and can be uninstalled like any app", async () => {
    await caller.appBuilder.updateApp({ appId: "rplidar-terrain-mapping", name: "Lidar (edited)" });
    await caller.appBuilder.uninstallApp({ appId: "rplidar-terrain-mapping" });
    expect((await caller.appBuilder.getUserApps()).map(app => app.appId)).not.toContain("rplidar-terrain-mapping");
    await caller.appBuilder.installExampleApp({ appId: "rplidar-terrain-mapping" });
    const app = (await caller.appBuilder.listApps()).find(a => a.appId === "rplidar-terrain-mapping")!;
    expect(app.name).toBe("Lidar (edited)");
  });

  it("rejects unknown examples", async () => {
    await expect(caller.appBuilder.installExampleApp({ appId: "no-such-example" })).rejects.toThrow(/No example app/);
  });

  it("the app bar no longer has a fixed lidar entry", () => {
    const home = readFileSync(path.resolve(import.meta.dirname, "../client/src/pages/Home.tsx"), "utf8");
    expect(home).not.toMatch(/LidarApp|id: "lidar"/);
    expect(RPLIDAR_TERRAIN_MAPPING.requires).toMatch(/pointcloud\/ingest/);
  });
});
