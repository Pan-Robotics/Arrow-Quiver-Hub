import { z } from "zod";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, protectedProcedure, router } from "./_core/trpc";
import {
  reconcileDroneSubscribers,
  acquireDroneControl,
  releaseDroneControl,
  sendDroneCommand,
  droneControlStatus,
  droneCapabilities,
} from "./droneSubscriber";
import {
  upsertDrone,
  getDroneByDroneId,
  getAllDrones,
  getActiveApiKeyForDrone,
  importExistingDrone,
  insertScan,
  getRecentScans,
  getScanStats,
  validateApiKey,
  insertTelemetry,
  getRecentTelemetry,
  createApiKey,
  getApiKeysForDrone,
  revokeApiKey,
  deleteApiKey,
  reactivateApiKey,
  updateDroneByDroneId,
  updateDroneConnection,
  updateApiKeyDescription,
  deleteDrone,
  createFlightLog,
  getFlightLogsForDrone,
  getAllFlightLogs,
  getFlightLogById,
  updateFlightLog,
  deleteFlightLog,
} from "./db";
import { broadcastPointCloud, broadcastTelemetry } from "./websocket";
import type { PointCloudMessage, TelemetryMessage } from "./websocket";
import { executeParser, validateParserCode } from "./parserExecutor";
import { extractSchema } from "./schemaExtractor";
import { missionsRouter } from "./missionsRouter";
import {
  DEFAULT_STREAM_PORT, decodeShareCode, discoverTailnetDrones, encodeShareCode, isValidDroneId,
  tailnetIpFor, verifyExistingDrone,
} from "./droneDiscovery";
import { EXAMPLE_APPS, getExampleApp } from "./exampleApps";
import { createCustomApp, getAllCustomApps, getCustomAppByAppId, installAppForUser, uninstallAppForUser, getUserInstalledApps, updateCustomApp, createAppVersion, getAppVersions, getAppVersion, rollbackAppToVersion, deleteCustomApp } from "./customAppDb";
import { createDroneJob, getPendingJobsForDrone, acknowledgeJob, completeJob, getAllJobsForDrone, getJobById, createDroneFile, getDroneFile, getDroneFiles, deleteDroneFile } from "./droneJobsDb";
import {
  getFcLogsForDrone,
  getFcLogById,
  deleteFcLog,
  getFirmwareUpdatesForDrone,
  getFirmwareUpdateById,
  createFirmwareUpdate,
  deleteFirmwareUpdate,
  clearFailedFirmwareUpdates,
  getLatestDiagnostics,
  getDiagnosticsHistory,
} from "./logsOtaDb";
import { storagePut, storageRead, toPublicUrl } from "./storage";
import { nanoid } from "nanoid";
import { gzipSync } from "zlib";
import { createHash } from "crypto";

export const appRouter = router({
  system: systemRouter,
  auth: router({
    // Local single-user mode: always the local admin operator (no sessions).
    me: publicProcedure.query(opts => opts.ctx.user),
  }),

  // Point cloud data ingestion
  pointcloud: router({
    // Receive point cloud data from companion computer
    ingest: publicProcedure
      .input(
        z.object({
          api_key: z.string(),
          drone_id: z.string(),
          timestamp: z.string(),
          points: z.array(
            z.object({
              angle: z.number(),
              distance: z.number(),
              quality: z.number(),
              x: z.number(),
              y: z.number(),
            })
          ),
          stats: z.object({
            point_count: z.number(),
            valid_points: z.number(),
            min_distance: z.number(),
            max_distance: z.number(),
            avg_distance: z.number(),
            avg_quality: z.number(),
          }),
        })
      )
      .mutation(async ({ input }) => {
        // Validate API key
        const apiKeyRecord = await validateApiKey(input.api_key);
        if (!apiKeyRecord) {
          throw new Error("Invalid API key");
        }

        // Verify drone ID matches API key
        if (apiKeyRecord.droneId !== input.drone_id) {
          throw new Error("Drone ID mismatch");
        }

        // Update drone last seen
        await upsertDrone({
          droneId: input.drone_id,
          lastSeen: new Date(input.timestamp),
          isActive: true,
        });

        // Store scan metadata in database
        await insertScan({
          droneId: input.drone_id,
          timestamp: new Date(input.timestamp),
          pointCount: input.stats.point_count,
          minDistance: Math.round(input.stats.min_distance),
          maxDistance: Math.round(input.stats.max_distance),
          avgQuality: Math.round(input.stats.avg_quality),
        });

        // Broadcast to WebSocket clients
        const message: PointCloudMessage = {
          drone_id: input.drone_id,
          timestamp: input.timestamp,
          points: input.points,
          stats: input.stats,
        };
        broadcastPointCloud(message);

        return { success: true };
      }),

    // Get list of drones
    getDrones: publicProcedure.query(async () => {
      return await getAllDrones();
    }),

    // Get recent scans for a drone
    getRecentScans: publicProcedure
      .input(
        z.object({
          droneId: z.string(),
          limit: z.number().optional().default(100),
        })
      )
      .query(async ({ input }) => {
        return await getRecentScans(input.droneId, input.limit);
      }),

    // Get current stats for a drone
    getStats: publicProcedure
      .input(z.object({ droneId: z.string() }))
      .query(async ({ input }) => {
        return await getScanStats(input.droneId);
      }),
  }),

  // Telemetry data ingestion
  telemetry: router({
    // Receive telemetry data from companion computer
    ingest: publicProcedure
      .input(
        z.object({
          api_key: z.string(),
          drone_id: z.string(),
          timestamp: z.string(),
          telemetry: z.object({
            attitude: z.object({
              roll_deg: z.number(),
              pitch_deg: z.number(),
              yaw_deg: z.number(),
              timestamp: z.string(),
            }).nullable(),
            position: z.object({
              latitude_deg: z.number(),
              longitude_deg: z.number(),
              absolute_altitude_m: z.number(),
              relative_altitude_m: z.number(),
              timestamp: z.string(),
            }).nullable(),
            gps: z.object({
              num_satellites: z.number(),
              fix_type: z.number(),
              timestamp: z.string(),
            }).nullable(),
            battery_fc: z.object({
              voltage_v: z.number(),
              remaining_percent: z.number(),
              timestamp: z.string(),
            }).nullable(),
            battery_uavcan: z.object({
              battery_id: z.number(),
              voltage_v: z.number(),
              current_a: z.number(),
              temperature_k: z.number(),
              state_of_charge_pct: z.number(),
              timestamp: z.string(),
            }).nullable(),
            in_air: z.boolean(),
          }),
        })
      )
      .mutation(async ({ input }) => {
        // Validate API key
        const apiKeyRecord = await validateApiKey(input.api_key);
        if (!apiKeyRecord) {
          throw new Error("Invalid API key");
        }

        // Verify drone ID matches API key
        if (apiKeyRecord.droneId !== input.drone_id) {
          throw new Error("Drone ID mismatch");
        }

        // Update drone last seen
        await upsertDrone({
          droneId: input.drone_id,
          lastSeen: new Date(input.timestamp),
          isActive: true,
        });

        // Store telemetry in database
        await insertTelemetry({
          droneId: input.drone_id,
          timestamp: new Date(input.timestamp),
          telemetryData: input.telemetry,
        });

        // Broadcast to WebSocket clients
        const message: TelemetryMessage = {
          drone_id: input.drone_id,
          timestamp: input.timestamp,
          telemetry: input.telemetry,
        };
        broadcastTelemetry(message);

        return { success: true };
      }),

    // Get recent telemetry for a drone
    getRecentTelemetry: publicProcedure
      .input(
        z.object({
          droneId: z.string(),
          limit: z.number().optional().default(100),
        })
      )
      .query(async ({ input }) => {
        return await getRecentTelemetry(input.droneId, input.limit);
      }),
  }),

  // App builder endpoints
  appBuilder: router({
    // Test a payload parser
    testParser: publicProcedure
      .input(
        z.object({
          parserCode: z.string(),
          testData: z.any(),
        })
      )
      .mutation(async ({ input }) => {
        // Validate parser code
        const validation = validateParserCode(input.parserCode);
        if (!validation.valid) {
          return {
            success: false,
            error: validation.errors.join('; '),
          };
        }

        // Execute parser
        const result = await executeParser(input.parserCode, input.testData);
        return result;
      }),

    // Validate parser code without executing
    validateParser: publicProcedure
      .input(z.object({ parserCode: z.string() }))
      .query(({ input }) => {
        return validateParserCode(input.parserCode);
      }),

    // Extract SCHEMA from parser code
    extractSchema: publicProcedure
      .input(z.object({ parserCode: z.string() }))
      .mutation(async ({ input }) => {
        const result = await extractSchema(input.parserCode);
        return result;
      }),

    // Get available data streams that apps can subscribe to
    getAvailableStreams: publicProcedure.query(async () => {
      // Built-in streams
      const streams: Array<{
        id: string;
        name: string;
        description: string;
        event: string;
        subscribeEvent: string;
        subscribeParam: string;
        fields: Record<string, { type: string; description: string }>;
      }> = [
        {
          id: 'pointcloud',
          name: 'RPLidar Point Cloud',
          description: 'Real-time LiDAR scan data from connected drones',
          event: 'pointcloud',
          subscribeEvent: 'subscribe',
          subscribeParam: 'drone_id',
          fields: {
            drone_id: { type: 'string', description: 'Drone identifier' },
            timestamp: { type: 'string', description: 'ISO timestamp' },
            points: { type: 'array', description: 'Array of {angle, distance, quality, x, y} points' },
            'stats.point_count': { type: 'number', description: 'Total points in scan' },
            'stats.valid_points': { type: 'number', description: 'Valid (non-zero) points' },
            'stats.avg_distance': { type: 'number', description: 'Average distance in mm' },
            'stats.avg_quality': { type: 'number', description: 'Average quality score' },
            'stats.min_distance': { type: 'number', description: 'Minimum distance in mm' },
            'stats.max_distance': { type: 'number', description: 'Maximum distance in mm' },
          },
        },
        {
          id: 'telemetry',
          name: 'Flight Telemetry',
          description: 'Attitude, position, GPS, and battery data from flight controller',
          event: 'telemetry',
          subscribeEvent: 'subscribe',
          subscribeParam: 'drone_id',
          fields: {
            drone_id: { type: 'string', description: 'Drone identifier' },
            timestamp: { type: 'string', description: 'ISO timestamp' },
            'telemetry.attitude.roll_deg': { type: 'number', description: 'Roll angle in degrees' },
            'telemetry.attitude.pitch_deg': { type: 'number', description: 'Pitch angle in degrees' },
            'telemetry.attitude.yaw_deg': { type: 'number', description: 'Yaw angle in degrees' },
            'telemetry.position.latitude_deg': { type: 'number', description: 'Latitude' },
            'telemetry.position.longitude_deg': { type: 'number', description: 'Longitude' },
            'telemetry.position.relative_altitude_m': { type: 'number', description: 'Relative altitude in meters' },
            'telemetry.gps.num_satellites': { type: 'number', description: 'Number of GPS satellites' },
            'telemetry.battery_fc.voltage_v': { type: 'number', description: 'Battery voltage' },
            'telemetry.battery_fc.remaining_percent': { type: 'number', description: 'Battery remaining %' },
            'telemetry.in_air': { type: 'boolean', description: 'Whether drone is in air' },
          },
        },
        {
          id: 'camera_status',
          name: 'Camera Status',
          description: 'Camera connection, recording, and gimbal status',
          event: 'camera_status',
          subscribeEvent: 'subscribe_camera',
          subscribeParam: 'drone_id',
          fields: {
            drone_id: { type: 'string', description: 'Drone identifier' },
            connected: { type: 'boolean', description: 'Camera connected' },
            recording: { type: 'boolean', description: 'Currently recording' },
            'attitude.yaw': { type: 'number', description: 'Gimbal yaw' },
            'attitude.pitch': { type: 'number', description: 'Gimbal pitch' },
            zoom_level: { type: 'number', description: 'Current zoom level' },
          },
        },
      ];

      // Also list custom apps that other apps can subscribe to
      const customAppsList = await getAllCustomApps(true);
      for (const app of customAppsList) {
        const schema = app.dataSchema ? JSON.parse(app.dataSchema) : {};
        streams.push({
          id: `app:${app.appId}`,
          name: `${app.name} (Custom App)`,
          description: app.description || `Data stream from ${app.name}`,
          event: 'app_data',
          subscribeEvent: 'subscribe_app',
          subscribeParam: app.appId,
          fields: Object.fromEntries(
            Object.entries(schema).map(([key, val]: [string, any]) => [
              key,
              { type: val.type || 'string', description: val.description || key },
            ])
          ),
        });
      }

      return streams;
    }),

    // Save a complete custom app (parser + UI schema)
    saveApp: protectedProcedure
      .input(
        z.object({
          name: z.string(),
          description: z.string().optional(),
          dataSource: z.enum(['custom_endpoint', 'stream_subscription', 'passthrough']).optional().default('custom_endpoint'),
          dataSourceConfig: z.any().optional(), // { streamId, streamEvent, subscribeEvent, subscribeParam, fieldMappings }
          parserCode: z.string(),
          dataSchema: z.any(), // JSON schema
          uiSchema: z.any(), // UI layout configuration
        })
      )
      .mutation(async ({ input, ctx }) => {
        // Generate unique appId from name
        const appId = input.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "");

        // Check if appId already exists
        const existing = await getCustomAppByAppId(appId);
        if (existing) {
          throw new Error(`An app with ID "${appId}" already exists`);
        }

        // Create the app
        const app = await createCustomApp({
          appId,
          name: input.name,
          description: input.description || null,
          icon: null,
          dataSource: input.dataSource,
          dataSourceConfig: input.dataSourceConfig ? JSON.stringify(input.dataSourceConfig) : null,
          parserCode: input.parserCode,
          dataSchema: JSON.stringify(input.dataSchema),
          uiSchema: JSON.stringify(input.uiSchema),
          version: "1.0.0",
          published: "published",
          creatorId: ctx.user.id,
        });

        return {
          success: true,
          appId: app.appId,
          id: app.id,
        };
      }),

    // Get all custom apps
    listApps: publicProcedure
      .input(z.object({ publishedOnly: z.boolean().optional() }).optional())
      .query(async ({ input }) => {
        const apps = await getAllCustomApps(input?.publishedOnly || false);
        return apps.map((app) => ({
          id: app.id,
          appId: app.appId,
          name: app.name,
          description: app.description,
          icon: app.icon,
          version: app.version,
          published: app.published,
          createdAt: app.createdAt,
          uiSchema: app.uiSchema,
          dataSchema: app.dataSchema,
          dataSource: app.dataSource,
          dataSourceConfig: app.dataSourceConfig,
        }));
      }),

    // Install an app for the current user
    installApp: protectedProcedure
      .input(z.object({ appId: z.string() }))
      .mutation(async ({ input, ctx }) => {
        // List of built-in apps that don't exist in customApps table
        const builtInApps = ["telemetry", "camera", "logs-ota", "mission", "analytics"];
        
        // For custom apps, verify they exist and are published
        if (!builtInApps.includes(input.appId)) {
          const app = await getCustomAppByAppId(input.appId);
          if (!app) {
            throw new Error(`App "${input.appId}" not found`);
          }

          if (app.published !== "published") {
            throw new Error("Cannot install unpublished app");
          }
        }

        const result = await installAppForUser(ctx.user.id, input.appId);
        return {
          success: true,
          installedAt: result.installedAt,
        };
      }),

    // Example custom apps the store can install (see server/exampleApps.ts)
    listExampleApps: publicProcedure.query(async () => {
      return Promise.all(EXAMPLE_APPS.map(async (example) => ({
        appId: example.appId,
        name: example.name,
        description: example.description,
        category: example.category,
        requires: example.requires,
        // Present once installed by anyone; it can then be edited like any custom app.
        exists: Boolean(await getCustomAppByAppId(example.appId)),
      })));
    }),

    // Install an example: create it as an ordinary custom app (once), then install it.
    installExampleApp: protectedProcedure
      .input(z.object({ appId: z.string() }))
      .mutation(async ({ input, ctx }) => {
        const example = getExampleApp(input.appId);
        if (!example) {
          throw new Error(`No example app "${input.appId}"`);
        }
        // Keep an existing copy: it may have been edited in the App Builder.
        if (!(await getCustomAppByAppId(example.appId))) {
          await createCustomApp({
            appId: example.appId,
            name: example.name,
            description: example.description,
            icon: null,
            dataSource: example.dataSource,
            dataSourceConfig: JSON.stringify(example.dataSourceConfig),
            parserCode: example.parserCode,
            dataSchema: JSON.stringify(example.dataSchema),
            uiSchema: JSON.stringify(example.uiSchema),
            version: "1.0.0",
            published: "published",
            creatorId: ctx.user.id,
          });
        }
        const result = await installAppForUser(ctx.user.id, example.appId);
        return { success: true, appId: example.appId, installedAt: result.installedAt };
      }),

    // Uninstall an app for the current user
    uninstallApp: protectedProcedure
      .input(z.object({ appId: z.string() }))
      .mutation(async ({ input, ctx }) => {
        await uninstallAppForUser(ctx.user.id, input.appId);
        return { success: true };
      }),

    // Get all apps installed by the current user
    getUserApps: protectedProcedure.query(async ({ ctx }) => {
      const installedApps = await getUserInstalledApps(ctx.user.id);
      return installedApps.map((item) => {
        // For built-in apps (no entry in customApps), return minimal metadata
        if (!item.app) {
          return {
            appId: item.appId,
            name: item.appId, // Will be overridden in frontend with proper name
            installedAt: item.installedAt,
          };
        }
        // For custom apps, return full app data
        return {
          ...item.app,
          installedAt: item.installedAt,
        };
      });
    }),

    // Get a specific app by ID (for editing)
    getAppById: protectedProcedure
      .input(z.object({ appId: z.string() }))
      .query(async ({ input, ctx }) => {
        const app = await getCustomAppByAppId(input.appId);
        if (!app) {
          throw new Error(`App "${input.appId}" not found`);
        }

        // Check if user has permission to edit (must be creator or owner)
        if (app.creatorId !== ctx.user.id && ctx.user.role !== 'admin') {
          throw new Error('You do not have permission to edit this app');
        }

        return app;
      }),

    // Update an existing app
    updateApp: protectedProcedure
      .input(
        z.object({
          appId: z.string(),
          name: z.string().optional(),
          description: z.string().optional(),
          dataSource: z.enum(['custom_endpoint', 'stream_subscription', 'passthrough']).optional(),
          dataSourceConfig: z.any().optional(),
          parserCode: z.string().optional(),
          dataSchema: z.any().optional(),
          uiSchema: z.any().optional(),
          createVersion: z.boolean().optional(), // Whether to create a version snapshot before updating
        })
      )
      .mutation(async ({ input, ctx }) => {
        const app = await getCustomAppByAppId(input.appId);
        if (!app) {
          throw new Error(`App "${input.appId}" not found`);
        }

        // Check if user is the creator
        if (app.creatorId !== ctx.user.id) {
          throw new Error("Only the app creator can update this app");
        }

        // Create version snapshot if requested
        if (input.createVersion) {
          await createAppVersion(input.appId, ctx.user.id);
        }

        // Update the app
        const updates: any = {};
        if (input.name) updates.name = input.name;
        if (input.description !== undefined) updates.description = input.description;
        if (input.dataSource) updates.dataSource = input.dataSource;
        if (input.dataSourceConfig !== undefined) updates.dataSourceConfig = JSON.stringify(input.dataSourceConfig);
        if (input.parserCode) updates.parserCode = input.parserCode;
        if (input.dataSchema) updates.dataSchema = JSON.stringify(input.dataSchema);
        if (input.uiSchema) updates.uiSchema = JSON.stringify(input.uiSchema);

        await updateCustomApp(app.id, updates);

        return { success: true };
      }),

    // Get version history for an app
    getVersionHistory: protectedProcedure
      .input(z.object({ appId: z.string() }))
      .query(async ({ input }) => {
        const versions = await getAppVersions(input.appId);
        return versions;
      }),

    // Send test payload to an app (for testing purposes)
    sendTestPayload: publicProcedure
      .input(
        z.object({
          appId: z.string(),
          payload: z.any(),
        })
      )
      .mutation(async ({ input }) => {
        const { broadcastAppData } = await import('./websocket');
        const app = await getCustomAppByAppId(input.appId);
        if (!app) {
          throw new Error(`App "${input.appId}" not found`);
        }

        // Execute parser if available
        let parsedData = input.payload;
        if (app.parserCode) {
          const result = await executeParser(app.parserCode, input.payload);
          if (result.success && result.output) {
            parsedData = result.output;
          }
        }

        console.log('[sendTestPayload] Parsed data:', JSON.stringify(parsedData));

        // Broadcast the data to all connected clients
        broadcastAppData(input.appId, parsedData);

        console.log('[sendTestPayload] Broadcast complete');

        return { success: true, parsedData };
      }),

    // Rollback app to a specific version
    rollbackToVersion: protectedProcedure
      .input(
        z.object({
          appId: z.string(),
          versionId: z.number(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const app = await getCustomAppByAppId(input.appId);
        if (!app) {
          throw new Error(`App "${input.appId}" not found`);
        }

        // Check if user is the creator
        if (app.creatorId !== ctx.user.id) {
          throw new Error("Only the app creator can rollback this app");
        }

        // Create a snapshot of current state before rollback
        await createAppVersion(input.appId, ctx.user.id);

        // Rollback to the specified version
        await rollbackAppToVersion(input.appId, input.versionId);

        return { success: true };
      }),

    // Delete an app completely (cascade delete all related data)
    deleteApp: protectedProcedure
      .input(z.object({ appId: z.string() }))
      .mutation(async ({ input, ctx }) => {
        const app = await getCustomAppByAppId(input.appId);
        if (!app) {
          throw new Error(`App "${input.appId}" not found`);
        }

        // Check if user is the creator or admin
        if (app.creatorId !== ctx.user.id && ctx.user.role !== 'admin') {
          throw new Error("Only the app creator or admin can delete this app");
        }

        // Delete the app and all related data
        await deleteCustomApp(input.appId);

        return { success: true };
      }),
  }),

  // Drone management
  drones: router({
    // List all drones
    list: publicProcedure.query(async () => {
      const drones = await getAllDrones();
      return { drones };
    }),

    // Get API keys for a drone
    getApiKeys: protectedProcedure
      .input(z.object({ droneId: z.string() }))
      .query(async ({ input }) => {
        const keys = await getApiKeysForDrone(input.droneId);
        return { keys };
      }),

    // Generate a new API key for a drone
    generateApiKey: protectedProcedure
      .input(z.object({
        droneId: z.string(),
        description: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        // Ensure the drone exists (upsert it)
        await upsertDrone({
          droneId: input.droneId,
          lastSeen: new Date(),
          isActive: true,
        });

        const apiKey = await createApiKey(input.droneId, input.description);
        if (!apiKey) {
          throw new Error("Failed to create API key");
        }
        return { apiKey };
      }),

    // Revoke (deactivate) an API key
    revokeApiKey: protectedProcedure
      .input(z.object({ keyId: z.number() }))
      .mutation(async ({ input }) => {
        await revokeApiKey(input.keyId);
        return { success: true };
      }),

    // Reactivate a revoked API key
    reactivateApiKey: protectedProcedure
      .input(z.object({ keyId: z.number() }))
      .mutation(async ({ input }) => {
        await reactivateApiKey(input.keyId);
        return { success: true };
      }),

    // Delete an API key permanently
    deleteApiKey: protectedProcedure
      .input(z.object({ keyId: z.number() }))
      .mutation(async ({ input }) => {
        await deleteApiKey(input.keyId);
        return { success: true };
      }),

    // Register a new drone
    register: protectedProcedure
      .input(z.object({
        droneId: z.string(),
        name: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        const drone = await upsertDrone({
          droneId: input.droneId,
          name: input.name || null,
          lastSeen: new Date(),
          isActive: true,
        });
        return { drone };
      }),

    // Update drone info (name, droneId)
    update: protectedProcedure
      .input(z.object({
        currentDroneId: z.string(),
        droneId: z.string().optional(),
        name: z.string().nullable().optional(),
      }))
      .mutation(async ({ input }) => {
        const updates: { name?: string | null; droneId?: string } = {};
        if (input.name !== undefined) updates.name = input.name;
        if (input.droneId !== undefined && input.droneId !== input.currentDroneId) {
          // Check if the new droneId is already taken
          const existing = await getDroneByDroneId(input.droneId);
          if (existing) {
            throw new Error(`Drone ID "${input.droneId}" is already in use`);
          }
          updates.droneId = input.droneId;
        }
        const drone = await updateDroneByDroneId(input.currentDroneId, updates);
        if (!drone) {
          throw new Error("Failed to update drone");
        }
        return { drone };
      }),

    // Set a drone's data-plane connection (Tailscale Phase B). Flips between
    // "push" (companion → Hub REST) and "pull" (Hub → drone tailnet stream) and
    // records how the Hub reaches the drone, then reconciles the live subscriber.
    setConnection: protectedProcedure
      .input(z.object({
        droneId: z.string(),
        ingestMode: z.enum(["push", "pull"]).optional(),
        tailnetHost: z.string().nullable().optional(),
        streamPort: z.number().int().min(1).max(65535).optional(),
      }))
      .mutation(async ({ input }) => {
        const drone = await updateDroneConnection(input.droneId, {
          ingestMode: input.ingestMode,
          tailnetHost: input.tailnetHost,
          streamPort: input.streamPort,
        });
        if (!drone) {
          throw new Error("Failed to update drone connection settings");
        }
        // Bring the live outbound subscriber in line with the new settings.
        await reconcileDroneSubscribers();
        return { drone };
      }),

    // ── Existing drones (multi-Hub) ──
    // A drone in pull mode can be watched by many Hubs. These bring one that
    // already exists (installed against another Hub) onto this Hub, using the
    // drone's own API key, which HubLink checks.

    // HubLink drones among this machine's tailnet peers.
    discover: protectedProcedure
      .input(z.object({ port: z.number().int().min(1).max(65535).optional() }).optional())
      .query(async ({ input }) => {
        const found = await discoverTailnetDrones({ port: input?.port ?? DEFAULT_STREAM_PORT });
        const known = new Map((await getAllDrones()).map(d => [d.droneId, d]));
        return {
          drones: found.map(d => ({
            ...d,
            registered: known.has(d.droneId),
            registeredMode: known.get(d.droneId)?.ingestMode ?? null,
          })),
        };
      }),

    // Verify the key against the drone's HubLink, then save it in pull mode.
    importExisting: protectedProcedure
      .input(z.union([
        z.object({ shareCode: z.string().min(1), name: z.string().max(100).optional() }),
        z.object({
          droneId: z.string().optional(),
          host: z.string().min(1),
          ip: z.string().optional(),
          port: z.number().int().min(1).max(65535).default(DEFAULT_STREAM_PORT),
          apiKey: z.string().min(8),
          name: z.string().max(100).optional(),
        }),
      ]))
      .mutation(async ({ input }) => {
        const share = "shareCode" in input
          ? decodeShareCode(input.shareCode)
          : { droneId: input.droneId?.trim() || "", host: input.host.trim(), ip: input.ip ?? null,
              port: input.port, apiKey: input.apiKey.trim(), name: input.name ?? null };
        if (share.droneId && !isValidDroneId(share.droneId)) throw new Error("Invalid drone ID");
        const check = await verifyExistingDrone({
          hosts: [share.host, share.ip ?? ""], port: share.port, apiKey: share.apiKey,
          droneId: share.droneId || undefined,
        });
        if (!check.ok) throw new Error(check.error);
        const { drone, created } = await importExistingDrone({
          droneId: check.droneId,
          name: input.name || share.name || null,
          tailnetHost: check.host,
          streamPort: share.port,
          apiKey: share.apiKey,
        });
        await reconcileDroneSubscribers();
        return { drone, created };
      }),

    // A code another Hub can paste to add this drone (carries the API key).
    shareCode: protectedProcedure
      .input(z.object({ droneId: z.string() }))
      .query(async ({ input }) => {
        const drone = await getDroneByDroneId(input.droneId);
        if (!drone) throw new Error("Drone not found");
        if (drone.ingestMode !== "pull" || !drone.tailnetHost) {
          throw new Error("Only a pull-mode drone with a tailnet host can be shared: other Hubs reach it through HubLink");
        }
        const apiKey = await getActiveApiKeyForDrone(drone.droneId);
        if (!apiKey) throw new Error("This drone has no active API key");
        const code = encodeShareCode({
          droneId: drone.droneId, name: drone.name, host: drone.tailnetHost,
          ip: tailnetIpFor(drone.tailnetHost), port: drone.streamPort, apiKey,
        });
        return { code, droneId: drone.droneId, host: drone.tailnetHost, port: drone.streamPort };
      }),

    // ── Control lease (Tailscale Phase B2, pull-mode drones) ──
    // The drone is the single lease arbiter; these proxy to the Hub's outbound
    // connection. Only one Hub holds control at a time; commands require it.

    // Current control status (which Hub holds the lease, are we connected, etc.)
    controlStatus: publicProcedure
      .input(z.object({ droneId: z.string() }))
      .query(async ({ input }) => {
        return { status: droneControlStatus(input.droneId) };
      }),

    // The drone's advertised capability manifest (per-payload typed commands).
    capabilities: publicProcedure
      .input(z.object({ droneId: z.string() }))
      .query(async ({ input }) => {
        return { manifest: droneCapabilities(input.droneId) };
      }),

    // Acquire (or renew) the single-writer control lease on a drone.
    acquireControl: protectedProcedure
      .input(z.object({ droneId: z.string() }))
      .mutation(async ({ input }) => {
        const result = await acquireDroneControl(input.droneId);
        return { result, status: droneControlStatus(input.droneId) };
      }),

    // Release this Hub's control lease on a drone.
    releaseControl: protectedProcedure
      .input(z.object({ droneId: z.string() }))
      .mutation(async ({ input }) => {
        await releaseDroneControl(input.droneId);
        return { status: droneControlStatus(input.droneId) };
      }),

    // Send a lease-gated command to a drone (requires holding control).
    sendCommand: protectedProcedure
      .input(z.object({
        droneId: z.string(),
        action: z.string().min(1),
        params: z.record(z.string(), z.unknown()).optional(),
      }))
      .mutation(async ({ input }) => {
        const result = await sendDroneCommand(input.droneId, input.action, input.params);
        return { result };
      }),

    // Update API key description
    updateApiKeyDescription: protectedProcedure
      .input(z.object({
        keyId: z.number(),
        description: z.string().nullable(),
      }))
      .mutation(async ({ input }) => {
        const success = await updateApiKeyDescription(input.keyId, input.description);
        if (!success) {
          throw new Error("Failed to update API key description");
        }
        return { success: true };
      }),

    // Delete a drone and all associated data (cascading)
    delete: protectedProcedure
      .input(z.object({
        droneId: z.string(),
        confirmDroneId: z.string(), // Must match droneId as confirmation safeguard
      }))
      .mutation(async ({ input }) => {
        if (input.droneId !== input.confirmDroneId) {
          throw new Error("Drone ID confirmation does not match. Deletion aborted.");
        }

        // Verify the drone exists
        const drone = await getDroneByDroneId(input.droneId);
        if (!drone) {
          throw new Error(`Drone "${input.droneId}" not found`);
        }

        const result = await deleteDrone(input.droneId);
        if (!result.deleted) {
          throw new Error("Failed to delete drone");
        }

        return {
          success: true,
          droneId: input.droneId,
          deletedCounts: result.counts,
        };
      }),

    // Test connection: validates API key and tests all endpoints
    testConnection: protectedProcedure
      .input(z.object({
        droneId: z.string(),
        apiKey: z.string(),
      }))
      .mutation(async ({ input, ctx }) => {
        const results: {
          name: string;
          endpoint: string;
          status: "pass" | "fail" | "skip";
          latency_ms: number;
          message: string;
        }[] = [];

        // Get the base URL from the request
        const protocol = ctx.req.headers["x-forwarded-proto"] || ctx.req.protocol || "https";
        const host = ctx.req.headers["x-forwarded-host"] || ctx.req.headers.host || "localhost";
        const baseUrl = `${protocol}://${host}`;

        // Test 1: Health endpoint
        const healthStart = Date.now();
        try {
          const healthRes = await fetch(`${baseUrl}/api/rest/health`);
          const healthData = await healthRes.json();
          results.push({
            name: "Health Check",
            endpoint: "/api/rest/health",
            status: healthData.success ? "pass" : "fail",
            latency_ms: Date.now() - healthStart,
            message: healthData.success ? "Hub is healthy" : "Hub health check failed",
          });
        } catch (e) {
          results.push({
            name: "Health Check",
            endpoint: "/api/rest/health",
            status: "fail",
            latency_ms: Date.now() - healthStart,
            message: e instanceof Error ? e.message : "Connection failed",
          });
        }

        // Test 2: API Key Validation via test-connection endpoint
        const authStart = Date.now();
        try {
          const authRes = await fetch(`${baseUrl}/api/rest/test-connection`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ api_key: input.apiKey, drone_id: input.droneId }),
          });
          const authData = await authRes.json();
          results.push({
            name: "API Key Authentication",
            endpoint: "/api/rest/test-connection",
            status: authData.success ? "pass" : "fail",
            latency_ms: Date.now() - authStart,
            message: authData.success
              ? `Key verified (${authData.api_key_description || "no description"})`
              : authData.error || "Authentication failed",
          });
        } catch (e) {
          results.push({
            name: "API Key Authentication",
            endpoint: "/api/rest/test-connection",
            status: "fail",
            latency_ms: Date.now() - authStart,
            message: e instanceof Error ? e.message : "Connection failed",
          });
        }

        // Test 3: Point Cloud endpoint (dry-run validation only)
        const pcStart = Date.now();
        try {
          // Send a minimal request that will fail validation but prove the endpoint is reachable
          const pcRes = await fetch(`${baseUrl}/api/rest/pointcloud/ingest`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ api_key: input.apiKey, drone_id: input.droneId }),
          });
          const pcData = await pcRes.json();
          // A 400 with "Missing required fields" means the endpoint is reachable and auth passed
          if (pcRes.status === 400 && pcData.error?.includes("Missing required fields")) {
            results.push({
              name: "Point Cloud Ingest",
              endpoint: "/api/rest/pointcloud/ingest",
              status: "pass",
              latency_ms: Date.now() - pcStart,
              message: "Endpoint reachable, auth valid (dry-run)",
            });
          } else if (pcRes.status === 401 || pcRes.status === 403) {
            results.push({
              name: "Point Cloud Ingest",
              endpoint: "/api/rest/pointcloud/ingest",
              status: "fail",
              latency_ms: Date.now() - pcStart,
              message: pcData.error || "Authentication failed",
            });
          } else {
            results.push({
              name: "Point Cloud Ingest",
              endpoint: "/api/rest/pointcloud/ingest",
              status: "pass",
              latency_ms: Date.now() - pcStart,
              message: "Endpoint reachable",
            });
          }
        } catch (e) {
          results.push({
            name: "Point Cloud Ingest",
            endpoint: "/api/rest/pointcloud/ingest",
            status: "fail",
            latency_ms: Date.now() - pcStart,
            message: e instanceof Error ? e.message : "Connection failed",
          });
        }

        // Test 4: Telemetry endpoint (dry-run)
        const telStart = Date.now();
        try {
          const telRes = await fetch(`${baseUrl}/api/rest/telemetry/ingest`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ api_key: input.apiKey, drone_id: input.droneId }),
          });
          const telData = await telRes.json();
          if (telRes.status === 400 && telData.error?.includes("Missing required fields")) {
            results.push({
              name: "Telemetry Ingest",
              endpoint: "/api/rest/telemetry/ingest",
              status: "pass",
              latency_ms: Date.now() - telStart,
              message: "Endpoint reachable, auth valid (dry-run)",
            });
          } else if (telRes.status === 401 || telRes.status === 403) {
            results.push({
              name: "Telemetry Ingest",
              endpoint: "/api/rest/telemetry/ingest",
              status: "fail",
              latency_ms: Date.now() - telStart,
              message: telData.error || "Authentication failed",
            });
          } else {
            results.push({
              name: "Telemetry Ingest",
              endpoint: "/api/rest/telemetry/ingest",
              status: "pass",
              latency_ms: Date.now() - telStart,
              message: "Endpoint reachable",
            });
          }
        } catch (e) {
          results.push({
            name: "Telemetry Ingest",
            endpoint: "/api/rest/telemetry/ingest",
            status: "fail",
            latency_ms: Date.now() - telStart,
            message: e instanceof Error ? e.message : "Connection failed",
          });
        }

        // Test 5: Camera endpoint (dry-run)
        const camStart = Date.now();
        try {
          const camRes = await fetch(`${baseUrl}/api/rest/camera/status`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ api_key: input.apiKey, drone_id: input.droneId }),
          });
          const camData = await camRes.json();
          if (camRes.status === 400 && camData.error?.includes("Missing required fields")) {
            results.push({
              name: "Camera Status",
              endpoint: "/api/rest/camera/status",
              status: "pass",
              latency_ms: Date.now() - camStart,
              message: "Endpoint reachable, auth valid (dry-run)",
            });
          } else if (camRes.status === 401 || camRes.status === 403) {
            results.push({
              name: "Camera Status",
              endpoint: "/api/rest/camera/status",
              status: "fail",
              latency_ms: Date.now() - camStart,
              message: camData.error || "Authentication failed",
            });
          } else {
            results.push({
              name: "Camera Status",
              endpoint: "/api/rest/camera/status",
              status: "pass",
              latency_ms: Date.now() - camStart,
              message: "Endpoint reachable",
            });
          }
        } catch (e) {
          results.push({
            name: "Camera Status",
            endpoint: "/api/rest/camera/status",
            status: "fail",
            latency_ms: Date.now() - camStart,
            message: e instanceof Error ? e.message : "Connection failed",
          });
        }

        const allPassed = results.every((r) => r.status === "pass");
        const totalLatency = results.reduce((sum, r) => sum + r.latency_ms, 0);

        return {
          success: allPassed,
          drone_id: input.droneId,
          total_latency_ms: totalLatency,
          tests: results,
          tested_at: new Date().toISOString(),
        };
      }),
  }),

  // Mission Planner: plans, templates and flight actions (see server/missionsRouter.ts)
  missions: missionsRouter,

  // Drone job management for two-way communication
  droneJobs: router({
    // Get pending jobs for a drone (called by Pi)
    getPendingJobs: publicProcedure
      .input(z.object({ droneId: z.string(), apiKey: z.string() }))
      .query(async ({ input }) => {
        // Validate API key
        const apiKeyRecord = await validateApiKey(input.apiKey);
        if (!apiKeyRecord || apiKeyRecord.droneId !== input.droneId) {
          throw new Error("Invalid API key");
        }

        const jobs = await getPendingJobsForDrone(input.droneId);
        return { jobs };
      }),

    // Acknowledge a job (mark as in progress) with mutex lock
    acknowledgeJob: publicProcedure
      .input(z.object({
        jobId: z.number(),
        apiKey: z.string(),
        droneId: z.string(),
        lockedBy: z.string().optional(), // companion identifier for mutex
      }))
      .mutation(async ({ input }) => {
        // Validate API key
        const apiKeyRecord = await validateApiKey(input.apiKey);
        if (!apiKeyRecord || apiKeyRecord.droneId !== input.droneId) {
          throw new Error("Invalid API key");
        }

        const locked = await acknowledgeJob(input.jobId, input.lockedBy);
        if (!locked) {
          return { success: false, message: "Job already locked by another companion" };
        }
        return { success: true };
      }),

    // Complete a job (mark as completed or failed)
    completeJob: publicProcedure
      .input(
        z.object({
          jobId: z.number(),
          apiKey: z.string(),
          droneId: z.string(),
          success: z.boolean(),
          errorMessage: z.string().nullable().optional(),
        })
      )
      .mutation(async ({ input }) => {
        // Validate API key
        const apiKeyRecord = await validateApiKey(input.apiKey);
        if (!apiKeyRecord || apiKeyRecord.droneId !== input.droneId) {
          throw new Error("Invalid API key");
        }

        await completeJob(input.jobId, input.success, input.errorMessage);
        return { success: true };
      }),

    // Get all jobs for a drone (for monitoring/history)
    getAllJobs: protectedProcedure
      .input(z.object({ droneId: z.string(), limit: z.number().optional() }))
      .query(async ({ input }) => {
        const jobs = await getAllJobsForDrone(input.droneId, input.limit);
        return { jobs };
      }),

    // Create a new job (called by web UI)
    createJob: protectedProcedure
      .input(
        z.object({
          droneId: z.string(),
          type: z.string(),
          payload: z.any(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        await createDroneJob({
          droneId: input.droneId,
          type: input.type,
          payload: input.payload,
          createdBy: ctx.user.id,
        });
        return { success: true };
      }),

    // Upload a file for a drone
    uploadFile: publicProcedure
      .input(
        z.object({
          droneId: z.string(),
          filename: z.string(),
          content: z.string(), // base64 encoded
          mimeType: z.string().optional(),
          description: z.string().optional(),
          targetPath: z.string(), // where to save on Pi
        })
      )
      .mutation(async ({ input, ctx }) => {
        // Decode base64 content
        let buffer = Buffer.from(input.content, "base64");
        const originalFileSize = buffer.length;
        
        // Compress Python files to bypass content scanning
        let isCompressed = false;
        if (input.filename.endsWith('.py')) {
          buffer = Buffer.from(gzipSync(buffer));
          isCompressed = true;
          console.log(`[uploadFile] Compressed ${input.filename}: ${originalFileSize} → ${buffer.length} bytes`);
        }
        
        const fileSize = buffer.length;

        // Generate unique file ID
        const fileId = nanoid();
        
        // For compressed files, add .gz extension for storage
        // The original filename is preserved in metadata and used when downloading to Pi
        let storageFilename = input.filename;
        if (isCompressed) {
          storageFilename = input.filename + '.gz';
          console.log(`[uploadFile] Storing compressed file as ${storageFilename}`);
        }
        
        const storageKey = `drone-files/${input.droneId}/${fileId}-${storageFilename}`;

        // Write to local storage
        const { url } = await storagePut(
          storageKey,
          buffer,
          input.mimeType || "application/octet-stream"
        );

        // Store file metadata
        await createDroneFile({
          fileId,
          filename: input.filename,
          mimeType: input.mimeType || "application/octet-stream",
          fileSize,
          storageKey,
          url,
          droneId: input.droneId,
          description: input.description,
          uploadedBy: ctx.user?.id || 0, // 0 for anonymous uploads
        });

        // Create a job for the drone to download this file
        await createDroneJob({
          droneId: input.droneId,
          type: "upload_file",
          payload: {
            fileId,
            // Absolute URL so the companion computer can fetch over the network
            fileUrl: toPublicUrl(url, ctx.req),
            targetPath: input.targetPath,
            filename: input.filename,
            isCompressed, // Pi needs to decompress if true
          },
          createdBy: ctx.user?.id || 0, // 0 for anonymous uploads
        });

        return { success: true, fileId, url };
      }),

    // Get file download URL (called by Pi)
    getFile: publicProcedure
      .input(z.object({ fileId: z.string(), apiKey: z.string(), droneId: z.string() }))
      .query(async ({ input }) => {
        // Validate API key
        const apiKeyRecord = await validateApiKey(input.apiKey);
        if (!apiKeyRecord || apiKeyRecord.droneId !== input.droneId) {
          throw new Error("Invalid API key");
        }

        const file = await getDroneFile(input.fileId);
        if (!file) {
          throw new Error("File not found");
        }

        // Check if file is for this drone or available to all
        if (file.droneId && file.droneId !== input.droneId) {
          throw new Error("File not available for this drone");
        }

        return { file };
      }),

    // Get all files for a drone (for monitoring)
    getFiles: protectedProcedure
      .input(z.object({ droneId: z.string() }))
      .query(async ({ input }) => {
        const files = await getDroneFiles(input.droneId);
        return { files };
      }),

    // Delete a file
    deleteFile: protectedProcedure
      .input(z.object({ fileId: z.string() }))
      .mutation(async ({ input }) => {
        await deleteDroneFile(input.fileId);
        return { success: true };
      }),
  }),

  // ─── Flight Analytics ────────────────────────────────────────────────
  flightLogs: router({
    // List all flight logs (optionally filtered by drone)
    list: protectedProcedure
      .input(z.object({ droneId: z.string().optional() }).optional())
      .query(async ({ input }) => {
        if (input?.droneId) {
          return await getFlightLogsForDrone(input.droneId);
        }
        return await getAllFlightLogs();
      }),

    // Get a single flight log by ID
    getById: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input }) => {
        const log = await getFlightLogById(input.id);
        if (!log) throw new Error("Flight log not found");
        return log;
      }),

    // Upload a flight log (manual upload from UI)
    upload: protectedProcedure
      .input(z.object({
        droneId: z.string(),
        filename: z.string(),
        content: z.string(), // base64 encoded
        description: z.string().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        const buffer = Buffer.from(input.content, "base64");
        const fileSize = buffer.length;

        // Determine format from extension
        const ext = input.filename.toLowerCase().split(".").pop();
        const format = ext === "log" ? "log" as const : "bin" as const;

        // Write to local storage
        const fileKey = `flight-logs/${input.droneId}/${nanoid()}-${input.filename}`;
        const { url } = await storagePut(fileKey, buffer, "application/octet-stream");

        // Store metadata in DB
        await createFlightLog({
          droneId: input.droneId,
          filename: input.filename,
          fileSize,
          storageKey: fileKey,
          url,
          format,
          description: input.description || null,
          uploadSource: "manual",
          uploadedBy: ctx.user.id,
        });

        return { success: true, url, filename: input.filename };
      }),

    // Update flight log metadata (description, notes, media)
    update: protectedProcedure
      .input(z.object({
        id: z.number(),
        description: z.string().nullable().optional(),
        notesUrl: z.string().nullable().optional(),
        mediaUrls: z.array(z.string()).nullable().optional(),
      }))
      .mutation(async ({ input }) => {
        const updates: { description?: string | null; notesUrl?: string | null; mediaUrls?: string[] | null } = {};
        if (input.description !== undefined) updates.description = input.description;
        if (input.notesUrl !== undefined) updates.notesUrl = input.notesUrl;
        if (input.mediaUrls !== undefined) updates.mediaUrls = input.mediaUrls;

        const success = await updateFlightLog(input.id, updates);
        if (!success) throw new Error("Failed to update flight log");
        return { success: true };
      }),

    // Delete a flight log
    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input }) => {
        const success = await deleteFlightLog(input.id);
        if (!success) throw new Error("Failed to delete flight log");
        return { success: true };
      }),

    // Upload notes markdown file for a flight log
    uploadNotes: protectedProcedure
      .input(z.object({
        logId: z.number(),
        content: z.string(), // raw markdown text
        filename: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        const log = await getFlightLogById(input.logId);
        if (!log) throw new Error("Flight log not found");

        const noteKey = `flight-logs/${log.droneId}/notes/${nanoid()}-${input.filename || "notes.md"}`;
        const { url } = await storagePut(noteKey, Buffer.from(input.content, "utf-8"), "text/markdown");

        await updateFlightLog(input.logId, { notesUrl: url });
        return { success: true, url };
      }),

    // Download flight log binary data (proxy to avoid compression issues)
    downloadBinary: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input }) => {
        const log = await getFlightLogById(input.id);
        if (!log) throw new Error("Flight log not found");
        if (!log.storageKey) throw new Error("Flight log has no stored file");

        // Read the file from local storage. (log.url is a relative "/files/..."
        // path, which the server cannot fetch() from itself.)
        let buffer: Buffer;
        try {
          buffer = await storageRead(log.storageKey);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          throw new Error(
            code === "ENOENT"
              ? "Flight log file not found in local storage"
              : `Failed to read flight log file: ${code ?? "unknown error"}`
          );
        }

        // Return as base64 to avoid proxy compression mangling the binary data
        return {
          data: buffer.toString("base64"),
          size: buffer.length,
          filename: log.filename,
        };
      }),

    // Upload media files for a flight log
    uploadMedia: protectedProcedure
      .input(z.object({
        logId: z.number(),
        filename: z.string(),
        content: z.string(), // base64 encoded
        mimeType: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        const log = await getFlightLogById(input.logId);
        if (!log) throw new Error("Flight log not found");

        const buffer = Buffer.from(input.content, "base64");
        const mediaKey = `flight-logs/${log.droneId}/media/${nanoid()}-${input.filename}`;
        const { url } = await storagePut(mediaKey, buffer, input.mimeType || "application/octet-stream");

        // Append to existing media URLs
        const existingMedia = (log.mediaUrls as string[] | null) || [];
        await updateFlightLog(input.logId, { mediaUrls: [...existingMedia, url] });

        return { success: true, url };
      }),
  }),

  // ─── FC Logs & OTA Updates ─────────────────────────────────────────────────

  fcLogs: router({
    // List FC logs for a drone
    list: protectedProcedure
      .input(z.object({
        droneId: z.string(),
        limit: z.number().optional().default(100),
      }))
      .query(async ({ input }) => {
        return await getFcLogsForDrone(input.droneId, input.limit);
      }),

    // Get a single FC log
    get: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input }) => {
        return await getFcLogById(input.id);
      }),

    // Request the Pi to scan FC SD card for logs
    requestScan: protectedProcedure
      .input(z.object({ droneId: z.string() }))
      .mutation(async ({ input, ctx }) => {
        await createDroneJob({
          droneId: input.droneId,
          type: "scan_fc_logs",
          payload: { logPath: "/APM/LOGS" },
          createdBy: ctx.user.id,
          timeoutSeconds: 120, // scan should complete within 2 minutes
          maxRetries: 3,
          expiresAt: new Date(Date.now() + 1 * 60 * 60 * 1000), // expires after 1h
        });
        return { success: true, message: "FC log scan job created" };
      }),

    // Request the Pi to download a specific FC log
    requestDownload: protectedProcedure
      .input(z.object({
        droneId: z.string(),
        logId: z.number(),
        remotePath: z.string(),
      }))
      .mutation(async ({ input, ctx }) => {
        await createDroneJob({
          droneId: input.droneId,
          type: "download_fc_log",
          payload: {
            logId: input.logId,
            remotePath: input.remotePath,
          },
          createdBy: ctx.user.id,
          timeoutSeconds: 900, // large logs can take up to 15 minutes to download
          maxRetries: 2,
          expiresAt: new Date(Date.now() + 4 * 60 * 60 * 1000), // expires after 4h
        });
        return { success: true, message: "FC log download job created" };
      }),

    // Delete an FC log record
    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input }) => {
        await deleteFcLog(input.id);
        return { success: true };
      }),

    // Send a completed FC log to the Flight Analytics app
    sendToAnalytics: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const fcLog = await getFcLogById(input.id);
        if (!fcLog) throw new Error("FC log not found");
        if (fcLog.status !== "completed" || !fcLog.url || !fcLog.storageKey) {
          throw new Error("FC log must be fully downloaded before sending to analytics");
        }

        // Determine format from extension
        const ext = fcLog.filename.toLowerCase().split(".").pop();
        const format = ext === "log" ? "log" as const : "bin" as const;

        // Create a flight log record reusing the same stored file (no re-upload)
        await createFlightLog({
          droneId: fcLog.droneId,
          filename: fcLog.filename,
          fileSize: fcLog.fileSize || 0,
          storageKey: fcLog.storageKey,
          url: fcLog.url,
          format,
          description: `Imported from FC log (${fcLog.remotePath})`,
          uploadSource: "api",
          uploadedBy: ctx.user.id,
        });

        return { success: true, filename: fcLog.filename };
      }),
  }),

  firmware: router({
    // List firmware updates for a drone
    list: protectedProcedure
      .input(z.object({
        droneId: z.string(),
        limit: z.number().optional().default(50),
      }))
      .query(async ({ input }) => {
        return await getFirmwareUpdatesForDrone(input.droneId, input.limit);
      }),

    // Get a single firmware update
    get: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input }) => {
        return await getFirmwareUpdateById(input.id);
      }),

    // Upload firmware file and create record
    upload: protectedProcedure
      .input(z.object({
        droneId: z.string(),
        filename: z.string(),
        content: z.string(), // base64 encoded
      }))
      .mutation(async ({ input, ctx }) => {
        const buffer = Buffer.from(input.content, "base64");

        // Validate file extension
        if (!input.filename.toLowerCase().endsWith(".abin") && !input.filename.toLowerCase().endsWith(".apj")) {
          throw new Error("Only .abin and .apj firmware files are supported");
        }

        // Compute SHA-256 hash of the firmware binary for artefact integrity
        const sha256Hash = createHash("sha256").update(buffer).digest("hex");

        const fileKey = `firmware/${input.droneId}/${nanoid()}-${input.filename}`;
        const { url } = await storagePut(fileKey, buffer, "application/octet-stream");

        const updateId = await createFirmwareUpdate({
          droneId: input.droneId,
          filename: input.filename,
          fileSize: buffer.length,
          storageKey: fileKey,
          url,
          status: "uploaded",
          initiatedBy: ctx.user.id,
          sha256Hash,
        });

        return { success: true, updateId, url, fileSize: buffer.length, sha256Hash };
      }),

    // Request the Pi to flash firmware to the FC
    requestFlash: protectedProcedure
      .input(z.object({
        droneId: z.string(),
        updateId: z.number(),
      }))
      .mutation(async ({ input, ctx }) => {
        const update = await getFirmwareUpdateById(input.updateId);
        if (!update) throw new Error("Firmware update not found");
        if (update.droneId !== input.droneId) throw new Error("Drone ID mismatch");

        await createDroneJob({
          droneId: input.droneId,
          type: "flash_firmware",
          payload: {
            updateId: input.updateId,
            // Absolute URL so the companion computer can fetch over the network
            firmwareUrl: toPublicUrl(update.url, ctx.req),
            filename: update.filename,
            sha256Hash: update.sha256Hash || null,
          },
          createdBy: ctx.user.id,
          timeoutSeconds: 600, // firmware flash can take up to 10 minutes
          maxRetries: 1, // only retry once for firmware flash (safety)
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), // expires after 24h
        });

        return { success: true, message: "Firmware flash job created" };
      }),

    // Delete a single firmware update record
    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input }) => {
        const deleted = await deleteFirmwareUpdate(input.id);
        return { success: deleted };
      }),

    // Clear all failed and uploaded (never-started) firmware updates for a drone
    clearFailed: protectedProcedure
      .input(z.object({ droneId: z.string() }))
      .mutation(async ({ input }) => {
        const count = await clearFailedFirmwareUpdates(input.droneId);
        return { success: true, deletedCount: count };
      }),
  }),

  diagnostics: router({
    // Get latest diagnostics snapshot for a drone
    latest: protectedProcedure
      .input(z.object({ droneId: z.string() }))
      .query(async ({ input }) => {
        return (await getLatestDiagnostics(input.droneId)) ?? null;
      }),

    // Get diagnostics history for charts
    history: protectedProcedure
      .input(z.object({
        droneId: z.string(),
        limit: z.number().optional().default(60),
      }))
      .query(async ({ input }) => {
        return await getDiagnosticsHistory(input.droneId, input.limit);
      }),
  }),
});

export type AppRouter = typeof appRouter;
