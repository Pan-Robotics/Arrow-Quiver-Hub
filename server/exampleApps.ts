/**
 * Example custom apps: complete App Builder definitions the App Store can
 * install with one click. Installing one creates an ordinary custom app (same
 * table, same renderer), so it can be opened in the App Builder, edited,
 * versioned or deleted like any app a user built, which is what makes it a
 * useful starting point.
 *
 * RPLidar Terrain Mapping used to be a hard-wired app on every Hub's app bar.
 * Most Quivers have no companion service feeding the point-cloud endpoint (on
 * the reference airframe the S2 lidar is wired to the FC for proximity), so it
 * now ships as an example instead.
 */

export interface ExampleAppDefinition {
  /** Store identifier, also the installed custom app's appId. */
  appId: string;
  name: string;
  description: string;
  category: string;
  /** What has to send data before the app shows anything. */
  requires: string;
  dataSource: "stream_subscription";
  dataSourceConfig: {
    streams: Array<{
      streamId: string;
      streamEvent: string;
      subscribeEvent: string;
      subscribeParam: string;
      selectedFields: string[];
      fieldAliases: Record<string, string>;
    }>;
    fieldMappings: Record<string, string>;
  };
  parserCode: string;
  dataSchema: Record<string, { type: string; description: string }>;
  uiSchema: {
    columns: number;
    widgets: Array<{
      id: string;
      type: string;
      position: { row: number; col: number; rowSpan?: number; colSpan?: number };
      config: Record<string, unknown>;
      dataBinding?: { field: string };
    }>;
  };
}

const RPLIDAR_SCHEMA: ExampleAppDefinition["dataSchema"] = {
  points: { type: "array", description: "Array of {angle, distance, quality, x, y} points (from RPLidar Point Cloud)" },
  point_count: { type: "number", description: "Total points in scan (from RPLidar Point Cloud)" },
  valid_points: { type: "number", description: "Valid (non-zero) points (from RPLidar Point Cloud)" },
  avg_distance: { type: "number", description: "Average distance in mm (from RPLidar Point Cloud)" },
  max_distance: { type: "number", description: "Maximum distance in mm (from RPLidar Point Cloud)" },
};

export const RPLIDAR_TERRAIN_MAPPING: ExampleAppDefinition = {
  appId: "rplidar-terrain-mapping",
  name: "RPLidar Terrain Mapping",
  description:
    "Example custom app: live 2D/3D view of RPLidar scans. Needs a companion forwarder that posts scans to " +
    "/api/rest/pointcloud/ingest (or a HubLink pointcloud frame). Open it in the App Builder to see how a " +
    "stream-subscription app is put together.",
  category: "Example",
  requires: "A lidar forwarder posting to /api/rest/pointcloud/ingest; no Quiver service does this by default.",
  dataSource: "stream_subscription",
  dataSourceConfig: {
    streams: [
      {
        streamId: "pointcloud",
        streamEvent: "pointcloud",
        subscribeEvent: "subscribe",
        subscribeParam: "drone_id",
        selectedFields: ["points", "stats.point_count", "stats.valid_points", "stats.avg_distance", "stats.max_distance"],
        fieldAliases: {},
      },
    ],
    fieldMappings: {
      points: "pointcloud:points",
      point_count: "pointcloud:stats.point_count",
      valid_points: "pointcloud:stats.valid_points",
      avg_distance: "pointcloud:stats.avg_distance",
      max_distance: "pointcloud:stats.max_distance",
    },
  },
  parserCode:
    "# Example app: subscribes to the built-in RPLidar point-cloud stream.\n" +
    "# No parser needed - data flows directly from the stream\n" +
    "def parse_payload(raw_data: dict) -> dict:\n    return raw_data\n\n" +
    `SCHEMA = ${JSON.stringify(RPLIDAR_SCHEMA, null, 4)}`,
  dataSchema: RPLIDAR_SCHEMA,
  uiSchema: {
    columns: 4,
    widgets: [
      { id: "status", type: "connection_status", position: { row: 1, col: 1 }, config: { label: "Lidar stream", staleThreshold: 10 } },
      { id: "points-total", type: "text", position: { row: 1, col: 2 }, config: { label: "Points", decimalPlaces: 0 }, dataBinding: { field: "point_count" } },
      { id: "points-valid", type: "text", position: { row: 1, col: 3 }, config: { label: "Valid points", decimalPlaces: 0 }, dataBinding: { field: "valid_points" } },
      { id: "range-avg", type: "text", position: { row: 1, col: 4 }, config: { label: "Average range", unit: "mm", decimalPlaces: 0 }, dataBinding: { field: "avg_distance" } },
      {
        id: "scan",
        type: "canvas",
        position: { row: 2, col: 1, colSpan: 4 },
        config: { label: "Scan", height: 520, colorMode: "distance", minDistance: 0, maxDistance: 12000, showGrid: true, showAxes: true },
        dataBinding: { field: "points" },
      },
    ],
  },
};

export const EXAMPLE_APPS: readonly ExampleAppDefinition[] = [RPLIDAR_TERRAIN_MAPPING];

export function getExampleApp(appId: string): ExampleAppDefinition | undefined {
  return EXAMPLE_APPS.find(app => app.appId === appId);
}
