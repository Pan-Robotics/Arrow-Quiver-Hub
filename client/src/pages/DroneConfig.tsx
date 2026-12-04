import { useState, useMemo, useEffect } from "react";
import { io } from "socket.io-client";
import { trpc } from "@/lib/trpc";
import { DronePayloadCommands } from "@/components/DronePayloadCommands";
import { AddExistingDroneDialog, ShareDroneDialog } from "@/components/ExistingDroneDialogs";
import { buildCompanionEnvironment, buildCompanionInstallCommand, companionDefaults, defaultFcWebserverUrl, formatEnvironmentValue, hubAddressWarning } from "@/lib/companionEnvironment";
import { useAuth } from "@/_core/hooks/useAuth";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { toast } from "sonner";
import {
  Key,
  Plus,
  Radar,
  Share2,
  Copy,
  Eye,
  EyeOff,
  Shield,
  ShieldOff,
  Trash2,
  Upload,
  FileText,
  History,
  Settings,
  Globe,
  Wifi,
  Terminal,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  Pencil,
  Check,
  X,
  Zap,
  Loader2,
  CircleCheck,
  CircleX,
  Clock,
  Radio,
  HardDrive,
  Activity,
  Video,
  Cpu,
  Database,
  ChevronDown,
  ChevronRight,
  Network,
  Lock,
  Unlock,
} from "lucide-react";

type ControlStatusUI = {
  droneId: string;
  state: "none" | "requesting" | "held" | "denied";
  haveControl: boolean;
  heldBy: string | null;
  leaseId: string | null;
  leaseExpiresAt: number | null;
  connected: boolean;
};

export default function DroneConfig() {
  const { user, loading: authLoading, isAuthenticated } = useAuth();

  const [selectedDrone, setSelectedDrone] = useState<string>("quiver_001");
  const [file, setFile] = useState<File | null>(null);
  const [targetPath, setTargetPath] = useState<string>("/home/pi/config/");
  const [description, setDescription] = useState<string>("");
  const [uploading, setUploading] = useState(false);

  // API key state
  const [showNewKeyDialog, setShowNewKeyDialog] = useState(false);
  const [newKeyDescription, setNewKeyDescription] = useState("");
  const [newlyCreatedKey, setNewlyCreatedKey] = useState<string | null>(null);
  const [visibleKeys, setVisibleKeys] = useState<Set<number>>(new Set());

  // New drone registration
  const [showRegisterDialog, setShowRegisterDialog] = useState(false);
  const [showAddExistingDialog, setShowAddExistingDialog] = useState(false);
  const [showShareDialog, setShowShareDialog] = useState(false);
  const [newDroneId, setNewDroneId] = useState("");
  const [newDroneName, setNewDroneName] = useState("");

  // Edit drone state
  const [showEditDroneDialog, setShowEditDroneDialog] = useState(false);
  const [editDroneId, setEditDroneId] = useState("");
  const [editDroneName, setEditDroneName] = useState("");
  const [editDroneOriginalId, setEditDroneOriginalId] = useState("");

  // Inline edit API key description
  const [editingKeyId, setEditingKeyId] = useState<number | null>(null);
  const [editKeyDescription, setEditKeyDescription] = useState("");

  // Delete drone state
  const [showDeleteDroneDialog, setShowDeleteDroneDialog] = useState(false);
  const [confirmDeleteDroneId, setConfirmDeleteDroneId] = useState("");

  // Endpoint section expand/collapse state
  const [expandedSections, setExpandedSections] = useState<Set<string>>(new Set(["core"]));
  const toggleSection = (key: string) => {
    setExpandedSections(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  // Test connection state
  const [testResults, setTestResults] = useState<{
    success: boolean;
    drone_id: string;
    total_latency_ms: number;
    tests: { name: string; endpoint: string; status: "pass" | "fail" | "skip"; latency_ms: number; message: string }[];
    tested_at: string;
  } | null>(null);
  const [showTestResults, setShowTestResults] = useState(false);

  // Data plane & control (Tailscale Phase B2)
  const [dpMode, setDpMode] = useState<"push" | "pull">("push");
  const [dpHost, setDpHost] = useState("");
  const [dpPort, setDpPort] = useState<number>(8765);
  const [controlStatus, setControlStatus] = useState<ControlStatusUI | null>(null);

  const utils = trpc.useUtils();

  // Fetch drones
  const { data: dronesData } = trpc.drones.list.useQuery();
  const drones = dronesData?.drones || [];

  // Fetch API keys for selected drone
  const { data: apiKeysData, isLoading: apiKeysLoading } = trpc.drones.getApiKeys.useQuery(
    { droneId: selectedDrone },
    { enabled: !!selectedDrone && isAuthenticated }
  );
  const apiKeysList = apiKeysData?.keys || [];

  // Fetch jobs for selected drone
  const { data: jobsData } = trpc.droneJobs.getAllJobs.useQuery(
    { droneId: selectedDrone, limit: 20 },
    { enabled: !!selectedDrone }
  );
  const jobs = jobsData?.jobs || [];

  // Fetch files for selected drone
  const { data: filesData } = trpc.droneJobs.getFiles.useQuery(
    { droneId: selectedDrone },
    { enabled: !!selectedDrone }
  );
  const files = filesData?.files || [];

  // Mutations
  const generateKeyMutation = trpc.drones.generateApiKey.useMutation({
    onSuccess: (data) => {
      setNewlyCreatedKey(data.apiKey.key);
      toast.success("API key generated successfully!");
      utils.drones.getApiKeys.invalidate({ droneId: selectedDrone });
    },
    onError: (error) => {
      toast.error(`Failed to generate API key: ${error.message}`);
    },
  });

  const revokeKeyMutation = trpc.drones.revokeApiKey.useMutation({
    onSuccess: () => {
      toast.success("API key revoked");
      utils.drones.getApiKeys.invalidate({ droneId: selectedDrone });
    },
    onError: (error) => {
      toast.error(`Failed to revoke key: ${error.message}`);
    },
  });

  const reactivateKeyMutation = trpc.drones.reactivateApiKey.useMutation({
    onSuccess: () => {
      toast.success("API key reactivated");
      utils.drones.getApiKeys.invalidate({ droneId: selectedDrone });
    },
    onError: (error) => {
      toast.error(`Failed to reactivate key: ${error.message}`);
    },
  });

  const deleteKeyMutation = trpc.drones.deleteApiKey.useMutation({
    onSuccess: () => {
      toast.success("API key deleted permanently");
      utils.drones.getApiKeys.invalidate({ droneId: selectedDrone });
    },
    onError: (error) => {
      toast.error(`Failed to delete key: ${error.message}`);
    },
  });

  const registerDroneMutation = trpc.drones.register.useMutation({
    onSuccess: () => {
      toast.success("Drone registered successfully!");
      setShowRegisterDialog(false);
      setNewDroneId("");
      setNewDroneName("");
      utils.drones.list.invalidate();
    },
    onError: (error) => {
      toast.error(`Failed to register drone: ${error.message}`);
    },
  });

  const updateDroneMutation = trpc.drones.update.useMutation({
    onSuccess: (data) => {
      toast.success("Drone updated successfully!");
      setShowEditDroneDialog(false);
      // If droneId changed, update the selected drone
      if (data.drone && data.drone.droneId !== editDroneOriginalId) {
        setSelectedDrone(data.drone.droneId);
      }
      utils.drones.list.invalidate();
      utils.drones.getApiKeys.invalidate();
    },
    onError: (error) => {
      toast.error(`Failed to update drone: ${error.message}`);
    },
  });

  const updateApiKeyDescMutation = trpc.drones.updateApiKeyDescription.useMutation({
    onSuccess: () => {
      toast.success("API key description updated");
      setEditingKeyId(null);
      setEditKeyDescription("");
      utils.drones.getApiKeys.invalidate({ droneId: selectedDrone });
    },
    onError: (error) => {
      toast.error(`Failed to update description: ${error.message}`);
    },
  });

  const deleteDroneMutation = trpc.drones.delete.useMutation({
    onSuccess: (data) => {
      const counts = data.deletedCounts;
      toast.success(
        `Drone "${data.droneId}" deleted along with ${counts.apiKeys} API keys, ${counts.scans} scans, ${counts.telemetry} telemetry records, ${counts.jobs} jobs, and ${counts.files} files.`
      );
      setShowDeleteDroneDialog(false);
      setConfirmDeleteDroneId("");
      utils.drones.list.invalidate();
      // Auto-select another drone or clear
      const remaining = drones.filter((d: any) => d.droneId !== data.droneId);
      if (remaining.length > 0) {
        setSelectedDrone(remaining[0].droneId);
      } else {
        setSelectedDrone("");
      }
    },
    onError: (error) => {
      toast.error(`Failed to delete drone: ${error.message}`);
    },
  });

  const testConnectionMutation = trpc.drones.testConnection.useMutation({
    onSuccess: (data) => {
      setTestResults(data);
      setShowTestResults(true);
      if (data.success) {
        toast.success(`All ${data.tests.length} connection tests passed (${data.total_latency_ms}ms)`);
      } else {
        const failed = data.tests.filter((t) => t.status === "fail").length;
        toast.error(`${failed} of ${data.tests.length} tests failed`);
      }
    },
    onError: (error) => {
      toast.error(`Connection test failed: ${error.message}`);
    },
  });

  const uploadFileMutation = trpc.droneJobs.uploadFile.useMutation({
    onSuccess: () => {
      toast.success("File uploaded successfully!");
      setFile(null);
      setDescription("");
      utils.droneJobs.getFiles.invalidate({ droneId: selectedDrone });
      utils.droneJobs.getAllJobs.invalidate({ droneId: selectedDrone });
    },
    onError: (error) => {
      toast.error(`Upload failed: ${error.message}`);
    },
  });

  const deleteFileMutation = trpc.droneJobs.deleteFile.useMutation({
    onSuccess: () => {
      toast.success("File deleted successfully!");
      utils.droneJobs.getFiles.invalidate({ droneId: selectedDrone });
    },
    onError: (error) => {
      toast.error(`Delete failed: ${error.message}`);
    },
  });

  // ── Data plane & control (Tailscale Phase B2) ──
  const selectedDroneObj = useMemo(
    () => drones.find((d: any) => d.droneId === selectedDrone),
    [drones, selectedDrone]
  );

  // Sync the data-plane form when the selected drone (or its stored config) changes.
  useEffect(() => {
    if (selectedDroneObj) {
      setDpMode((selectedDroneObj.ingestMode as "push" | "pull") ?? "push");
      setDpHost(selectedDroneObj.tailnetHost ?? "");
      setDpPort(selectedDroneObj.streamPort ?? 8765);
    }
  }, [
    selectedDroneObj?.droneId,
    selectedDroneObj?.ingestMode,
    selectedDroneObj?.tailnetHost,
    selectedDroneObj?.streamPort,
  ]);

  const { data: controlStatusData } = trpc.drones.controlStatus.useQuery(
    { droneId: selectedDrone },
    { enabled: !!selectedDrone, refetchInterval: 5000 }
  );
  useEffect(() => {
    if (controlStatusData?.status) setControlStatus(controlStatusData.status as ControlStatusUI);
  }, [controlStatusData]);

  // Live control-status updates over Socket.IO (lease grants/denials/revocations).
  useEffect(() => {
    if (!selectedDrone) return;
    const socket = io({ path: "/socket.io/", transports: ["websocket"] });
    socket.on("connect", () => socket.emit("subscribe_control", selectedDrone));
    socket.on("control_status", (s: ControlStatusUI) => {
      if (s.droneId === selectedDrone) setControlStatus(s);
    });
    return () => {
      socket.emit("unsubscribe_control", selectedDrone);
      socket.disconnect();
    };
  }, [selectedDrone]);

  const setConnectionMutation = trpc.drones.setConnection.useMutation({
    onSuccess: () => {
      toast.success("Data-plane settings saved");
      utils.drones.list.invalidate();
      utils.drones.controlStatus.invalidate({ droneId: selectedDrone });
    },
    onError: (error) => toast.error(`Failed to save: ${error.message}`),
  });

  const acquireControlMutation = trpc.drones.acquireControl.useMutation({
    onSuccess: (data) => {
      setControlStatus(data.status as ControlStatusUI);
      if (data.result.granted) toast.success("Control acquired");
      else toast.error(`Control denied${data.result.heldBy ? ` — held by ${data.result.heldBy}` : ""}`);
    },
    onError: (error) => toast.error(`Acquire failed: ${error.message}`),
  });

  const releaseControlMutation = trpc.drones.releaseControl.useMutation({
    onSuccess: (data) => {
      setControlStatus(data.status as ControlStatusUI);
      toast.success("Control released");
    },
    onError: (error) => toast.error(`Release failed: ${error.message}`),
  });

  const dpDirty =
    !!selectedDroneObj &&
    (dpMode !== ((selectedDroneObj.ingestMode as string) ?? "push") ||
      (dpHost || "") !== (selectedDroneObj.tailnetHost ?? "") ||
      dpPort !== (selectedDroneObj.streamPort ?? 8765));

  // The browser's own origin. Only a fallback: what a companion must be told is
  // the drone-facing address (tailnet first), see installHubUrl below.
  const browserOrigin = useMemo(() => {
    if (typeof window !== "undefined") {
      return window.location.origin;
    }
    return "";
  }, []);

  // Get the first active API key for the .env snippet
  const activeKey = apiKeysList.find((k: any) => k.isActive);

  // Single-command companion install. The Pi must reach the Hub by an address
  // on the drone subnet (or tailnet), which is not necessarily the address this
  // browser used, so the operator can override it.
  const [hubAddressOverride, setHubAddressOverride] = useState<string>("");
  const [includeKeyInCommand, setIncludeKeyInCommand] = useState<boolean>(false);
  // The Hub knows how it is reachable (tailnet first, then LAN); a drone is
  // almost never on the operator's LAN, so the tailnet address is the default.
  const hubAddressesQuery = trpc.system.hubAddresses.useQuery(undefined, { refetchInterval: 30_000 });
  const hubCandidates = hubAddressesQuery.data?.candidates ?? [];
  const preferredHubUrl = hubCandidates.find((c) => c.kind !== "loopback")?.url ?? browserOrigin;
  const installHubUrl = (hubAddressOverride.trim() || preferredHubUrl).replace(/\/+$/, "");
  // Every address shown to the operator for the companion (install command,
  // Connection Info endpoints, the .env snippet) is this one and only this one.
  const baseUrl = installHubUrl;
  const installWarning = hubAddressWarning(installHubUrl)
    ?? (hubAddressesQuery.data && !hubAddressesQuery.data.tailnet.online && !hubAddressesQuery.data.candidates.some((c) => c.kind === "configured")
      ? "This Hub has no Tailscale identity. A drone on its own 4G/Wi-Fi uplink cannot reach a LAN address; join the Hub to the tailnet (infra/tailscale/setup-hub-tailscale.sh) or set PUBLIC_BASE_URL."
      : null);
  const installCommand = useMemo(
    () =>
      buildCompanionInstallCommand({
        hubUrl: installHubUrl,
        droneId: selectedDrone,
        apiKey: includeKeyInCommand ? activeKey?.key : undefined,
      }),
    [installHubUrl, selectedDrone, includeKeyInCommand, activeKey?.key],
  );

  // Build the .env snippet — comprehensive reference for all endpoints
  const envSnippet = useMemo(() => {
    const key = activeKey ? activeKey.key : "<generate-an-api-key>";
    const wsUrl = baseUrl.replace("http", "ws");
    const lines = [
      `# ═══════════════════════════════════════════════════════`,
      `# Quiver Hub — Companion Computer Configuration`,
      `# Drone: ${selectedDrone}`,
      `# Generated: ${new Date().toISOString().split("T")[0]}`,
      `# ═══════════════════════════════════════════════════════`,
      ``,
      `# ─── Core Connection ────────────────────────────────────`,
      buildCompanionEnvironment({ hubUrl: baseUrl, droneId: selectedDrone, apiKey: activeKey?.key }),
      ``,
      `# ─── Legacy aliases / custom-client endpoint reference ──`,
      `# Standard companion services use HUB_URL/WEB_SERVER_URL, DRONE_ID, API_KEY above.`,
      `QUIVER_HUB_URL=${formatEnvironmentValue(baseUrl)}`,
      `QUIVER_DRONE_ID=${formatEnvironmentValue(selectedDrone)}`,
      `QUIVER_API_KEY=${formatEnvironmentValue(key)}`,
      ``,
      `# ─── REST API: Core Data Pipelines ──────────────────────`,
      `# POST — Ingest RPLidar point cloud scans`,
      `QUIVER_POINTCLOUD_ENDPOINT=${baseUrl}/api/rest/pointcloud/ingest`,
      `# POST — Ingest MAVLink/UAVCAN telemetry`,
      `QUIVER_TELEMETRY_ENDPOINT=${baseUrl}/api/rest/telemetry/ingest`,
      `# POST — Ingest custom app payload data (replace {appId})`,
      `QUIVER_PAYLOAD_ENDPOINT=${baseUrl}/api/rest/payload/{appId}/ingest`,
      ``,
      `# ─── REST API: Camera Pipeline ──────────────────────────`,
      `# POST — Report camera status/metadata`,
      `QUIVER_CAMERA_STATUS_ENDPOINT=${baseUrl}/api/rest/camera/status`,
      `# POST — Register a WebRTC stream URL`,
      `QUIVER_CAMERA_STREAM_REGISTER=${baseUrl}/api/rest/camera/stream-register`,
      `# POST — Unregister a stream`,
      `QUIVER_CAMERA_STREAM_UNREGISTER=${baseUrl}/api/rest/camera/stream-unregister`,
      `# GET  — Get stream status for a drone`,
      `QUIVER_CAMERA_STREAM_STATUS=${baseUrl}/api/rest/camera/stream-status/${selectedDrone}`,
      `# POST — WHEP signaling proxy for WebRTC playback`,
      `QUIVER_CAMERA_WHEP_PROXY=${baseUrl}/api/rest/camera/whep-proxy/${selectedDrone}`,
      ``,
      `# ─── REST API: Logs & OTA Pipeline ──────────────────────`,
      `# POST — Report discovered FC log list from companion`,
      `QUIVER_FC_LOG_LIST_ENDPOINT=${baseUrl}/api/rest/logs/fc-list`,
      `# POST — Report FC log download/upload progress`,
      `QUIVER_FC_LOG_PROGRESS_ENDPOINT=${baseUrl}/api/rest/logs/fc-progress`,
      `# POST — Upload FC log file (base64 JSON — legacy fallback)`,
      `QUIVER_FC_LOG_UPLOAD_ENDPOINT=${baseUrl}/api/rest/logs/fc-upload`,
      `# POST — Upload FC log file (multipart form — preferred)`,
      `QUIVER_FC_LOG_UPLOAD_MULTIPART=${baseUrl}/api/rest/logs/fc-upload-multipart`,
      `# GET  — Download FC log to browser (session-auth proxy)`,
      `QUIVER_FC_LOG_DOWNLOAD=${baseUrl}/api/rest/logs/fc-download/{logId}`,
      `# POST — Report firmware flash progress`,
      `QUIVER_FIRMWARE_PROGRESS_ENDPOINT=${baseUrl}/api/rest/firmware/progress`,
      `# POST — Report system diagnostics + FC web server health`,
      `QUIVER_DIAGNOSTICS_ENDPOINT=${baseUrl}/api/rest/diagnostics/report`,
      ``,
      `# ─── REST API: Flight Analytics ─────────────────────────`,
      `# POST — Upload flight log for analysis (browser-only)`,
      `QUIVER_FLIGHTLOG_UPLOAD=${baseUrl}/api/rest/flightlog/upload`,
      ``,
      `# ─── REST API: System ────────────────────────────────────`,
      `# GET  — Health check`,
      `QUIVER_HEALTH_ENDPOINT=${baseUrl}/api/rest/health`,
      `# POST — Test API key + drone connectivity`,
      `QUIVER_TEST_CONNECTION=${baseUrl}/api/rest/test-connection`,
      ``,
      `# ─── WebSocket (Socket.IO) ──────────────────────────────`,
      `QUIVER_WS_URL=${wsUrl}`,
      `# Client events: subscribe, unsubscribe, subscribe_app,`,
      `#   unsubscribe_app, subscribe_camera, unsubscribe_camera,`,
      `#   subscribe_logs, unsubscribe_logs, subscribe_stream,`,
      `#   unsubscribe_stream`,
      `# Command events: camera_command, log_stream_request`,
      `# Companion events: register_companion, camera_status,`,
      `#   camera_response, log_stream_line`,
      `# Broadcast events: pointcloud, pointcloud_update,`,
      `#   telemetry, telemetry_update, app_data, camera_status,`,
      `#   camera_response, camera_stream, fc_log_progress,`,
      `#   firmware_progress, diagnostics, log_stream`,
      ``,
      `# ─── tRPC Job Polling ────────────────────────────────────`,
      `# Companion polls for pending jobs (scan_fc_logs,`,
      `#   download_fc_log, flash_firmware, deliver_file)`,
      `QUIVER_JOBS_ENDPOINT=${baseUrl}/api/trpc/droneJobs.getPendingJobs`,
      `QUIVER_JOBS_ACK_ENDPOINT=${baseUrl}/api/trpc/droneJobs.acknowledgeJob`,
      `QUIVER_JOBS_COMPLETE_ENDPOINT=${baseUrl}/api/trpc/droneJobs.completeJob`,
      `QUIVER_JOBS_FAIL_ENDPOINT=${baseUrl}/api/trpc/droneJobs.failJob`,
      ``,
      `# ─── FC Web Server (ArduPilot net_webserver.lua) ─────────`,
      `# HTTP server running on the flight controller for log access`,
      `# See docs/ARDUPILOT_WEBSERVER_SETUP.md for setup guide`,
      `# Default derived endpoint: ${defaultFcWebserverUrl}`,
      `# Change FC_IP / FC_WEBSERVER_PORT above; leave FC_WEBSERVER_URL commented.`,
      `# LOG_STORE_DIR above is the canonical FCLogSyncer cache directory.`,
    ];
    return lines.join("\n");
  }, [baseUrl, selectedDrone, activeKey]);

  // Copy to clipboard helper
  const copyToClipboard = (text: string, label: string) => {
    navigator.clipboard.writeText(text).then(() => {
      toast.success(`${label} copied to clipboard`);
    }).catch(() => {
      toast.error("Failed to copy to clipboard");
    });
  };

  // Toggle key visibility
  const toggleKeyVisibility = (keyId: number) => {
    setVisibleKeys((prev) => {
      const next = new Set(prev);
      if (next.has(keyId)) {
        next.delete(keyId);
      } else {
        next.add(keyId);
      }
      return next;
    });
  };

  // Mask API key
  const maskKey = (key: string) => {
    if (key.length <= 8) return "••••••••";
    return key.substring(0, 4) + "••••••••••••••••••••••••••••" + key.substring(key.length - 4);
  };

  // Handle file upload
  const handleUpload = async () => {
    if (!file) {
      toast.error("Please select a file");
      return;
    }
    if (!targetPath) {
      toast.error("Please specify target path");
      return;
    }

    setUploading(true);
    try {
      const reader = new FileReader();
      reader.onload = async () => {
        const base64 = (reader.result as string).split(",")[1];
        let mimeType = file.type;
        if (file.name.endsWith(".py")) {
          mimeType = "text/plain";
        }
        await uploadFileMutation.mutateAsync({
          droneId: selectedDrone,
          filename: file.name,
          content: base64,
          mimeType: mimeType || "application/octet-stream",
          description,
          targetPath: targetPath + file.name,
        });
        setUploading(false);
      };
      reader.onerror = () => {
        toast.error("Failed to read file");
        setUploading(false);
      };
      reader.readAsDataURL(file);
    } catch (error) {
      setUploading(false);
    }
  };

  const handleGenerateKey = () => {
    generateKeyMutation.mutate({
      droneId: selectedDrone,
      description: newKeyDescription || undefined,
    });
  };

  const handleTestConnection = () => {
    if (!activeKey) {
      toast.error("No active API key found. Generate one first.");
      return;
    }
    setTestResults(null);
    setShowTestResults(false);
    testConnectionMutation.mutate({
      droneId: selectedDrone,
      apiKey: activeKey.key,
    });
  };

  const formatTime = (date: Date | string) => {
    return new Date(date).toLocaleString();
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case "completed":
        return "bg-green-500/10 text-green-500";
      case "failed":
        return "bg-red-500/10 text-red-500";
      case "in_progress":
        return "bg-blue-500/10 text-blue-500";
      default:
        return "bg-yellow-500/10 text-yellow-500";
    }
  };

  return (
    <div className="min-h-screen bg-background p-6">
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header */}
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-bold">Drone Configuration</h1>
            <p className="text-muted-foreground">
              Manage API keys, view connection details, and configure your drones
            </p>
          </div>
          <div className="flex items-center gap-3">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setShowRegisterDialog(true)}
              disabled={!isAuthenticated}
            >
              <Plus className="w-4 h-4 mr-1" />
              Register Drone
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setShowAddExistingDialog(true)}
              disabled={!isAuthenticated}
            >
              <Radar className="w-4 h-4 mr-1" />
              Add Existing Drone
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setShowShareDialog(true)}
              disabled={!isAuthenticated || !selectedDrone}
            >
              <Share2 className="w-4 h-4 mr-1" />
              Share Drone
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const drone = drones.find((d: any) => d.droneId === selectedDrone);
                setEditDroneOriginalId(selectedDrone);
                setEditDroneId(selectedDrone);
                setEditDroneName(drone?.name || "");
                setShowEditDroneDialog(true);
              }}
              disabled={!isAuthenticated || !selectedDrone}
            >
              <Pencil className="w-4 h-4 mr-1" />
              Edit Drone
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setConfirmDeleteDroneId("");
                setShowDeleteDroneDialog(true);
              }}
              disabled={!isAuthenticated || !selectedDrone}
              className="text-destructive border-destructive/50 hover:bg-destructive/10"
            >
              <Trash2 className="w-4 h-4 mr-1" />
              Delete Drone
            </Button>
            <Select value={selectedDrone} onValueChange={setSelectedDrone}>
              <SelectTrigger className="w-[200px]">
                <SelectValue placeholder="Select drone" />
              </SelectTrigger>
              <SelectContent>
                {drones.map((drone: any) => (
                  <SelectItem key={drone.droneId} value={drone.droneId}>
                    {drone.name || drone.droneId}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {/* ============================================= */}
        {/* API KEYS & CONNECTION INFO - PROMINENT SECTION */}
        {/* ============================================= */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* API Keys Card */}
          <Card className="border-primary/30">
            <CardHeader>
              <div className="flex items-center justify-between">
                <div>
                  <CardTitle className="flex items-center gap-2">
                    <Key className="w-5 h-5 text-primary" />
                    API Keys
                  </CardTitle>
                  <CardDescription>
                    Generate and manage API keys for <span className="font-mono text-foreground">{selectedDrone}</span>
                  </CardDescription>
                </div>
                <Button
                  size="sm"
                  onClick={() => {
                    setNewKeyDescription("");
                    setNewlyCreatedKey(null);
                    setShowNewKeyDialog(true);
                  }}
                  disabled={!isAuthenticated}
                >
                  <Plus className="w-4 h-4 mr-1" />
                  Generate Key
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              {apiKeysLoading ? (
                <div className="flex items-center justify-center py-8">
                  <RefreshCw className="w-5 h-5 animate-spin text-muted-foreground" />
                </div>
              ) : apiKeysList.length === 0 ? (
                <div className="text-center py-8 space-y-3">
                  <Key className="w-10 h-10 mx-auto text-muted-foreground/50" />
                  <div>
                    <p className="text-sm font-medium">No API keys yet</p>
                    <p className="text-xs text-muted-foreground">
                      Generate an API key to connect this drone to the hub
                    </p>
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  {apiKeysList.map((apiKey: any) => (
                    <div
                      key={apiKey.id}
                      className={`p-3 border rounded-lg space-y-2 ${
                        apiKey.isActive
                          ? "border-border"
                          : "border-red-500/30 bg-red-500/5 opacity-60"
                      }`}
                    >
                      {/* Description row - inline editable */}
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2 flex-1 min-w-0">
                          {apiKey.isActive ? (
                            <CheckCircle2 className="w-4 h-4 text-green-500 shrink-0" />
                          ) : (
                            <AlertTriangle className="w-4 h-4 text-red-500 shrink-0" />
                          )}
                          {editingKeyId === apiKey.id ? (
                            <div className="flex items-center gap-1.5 flex-1 min-w-0">
                              <Input
                                value={editKeyDescription}
                                onChange={(e) => setEditKeyDescription(e.target.value)}
                                placeholder="Key description"
                                className="h-7 text-sm"
                                autoFocus
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    updateApiKeyDescMutation.mutate({
                                      keyId: apiKey.id,
                                      description: editKeyDescription || null,
                                    });
                                  } else if (e.key === "Escape") {
                                    setEditingKeyId(null);
                                  }
                                }}
                              />
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 text-green-500 hover:text-green-600 shrink-0"
                                onClick={() => {
                                  updateApiKeyDescMutation.mutate({
                                    keyId: apiKey.id,
                                    description: editKeyDescription || null,
                                  });
                                }}
                                disabled={updateApiKeyDescMutation.isPending}
                                title="Save"
                              >
                                <Check className="w-3.5 h-3.5" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 text-muted-foreground hover:text-foreground shrink-0"
                                onClick={() => setEditingKeyId(null)}
                                title="Cancel"
                              >
                                <X className="w-3.5 h-3.5" />
                              </Button>
                            </div>
                          ) : (
                            <>
                              <span className="text-sm font-medium truncate">
                                {apiKey.description || "API Key"}
                              </span>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-6 w-6 shrink-0"
                                onClick={() => {
                                  setEditingKeyId(apiKey.id);
                                  setEditKeyDescription(apiKey.description || "");
                                }}
                                title="Edit description"
                              >
                                <Pencil className="w-3 h-3" />
                              </Button>
                            </>
                          )}
                          <Badge
                            variant={apiKey.isActive ? "default" : "destructive"}
                            className="text-xs shrink-0"
                          >
                            {apiKey.isActive ? "Active" : "Revoked"}
                          </Badge>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            onClick={() => toggleKeyVisibility(apiKey.id)}
                            title={visibleKeys.has(apiKey.id) ? "Hide key" : "Show key"}
                          >
                            {visibleKeys.has(apiKey.id) ? (
                              <EyeOff className="w-3.5 h-3.5" />
                            ) : (
                              <Eye className="w-3.5 h-3.5" />
                            )}
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            onClick={() => copyToClipboard(apiKey.key, "API key")}
                            title="Copy key"
                          >
                            <Copy className="w-3.5 h-3.5" />
                          </Button>
                          {apiKey.isActive ? (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7 text-orange-500 hover:text-orange-600"
                              onClick={() => revokeKeyMutation.mutate({ keyId: apiKey.id })}
                              title="Revoke key"
                            >
                              <ShieldOff className="w-3.5 h-3.5" />
                            </Button>
                          ) : (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7 text-green-500 hover:text-green-600"
                              onClick={() => reactivateKeyMutation.mutate({ keyId: apiKey.id })}
                              title="Reactivate key"
                            >
                              <Shield className="w-3.5 h-3.5" />
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 text-red-500 hover:text-red-600"
                            onClick={() => {
                              if (confirm("Permanently delete this API key? This cannot be undone.")) {
                                deleteKeyMutation.mutate({ keyId: apiKey.id });
                              }
                            }}
                            title="Delete key permanently"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </Button>
                        </div>
                      </div>
                      <div className="font-mono text-xs bg-muted/50 rounded px-2 py-1.5 break-all">
                        {visibleKeys.has(apiKey.id) ? apiKey.key : maskKey(apiKey.key)}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Created: {formatTime(apiKey.createdAt)}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Single-command companion install */}
          <Card className="border-primary/30">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Terminal className="w-5 h-5 text-primary" />
                Install on the companion computer
              </CardTitle>
              <CardDescription>
                One command on the Raspberry Pi fetches the complete companion suite from this Hub, verifies it,
                configures <span className="font-mono text-foreground">{selectedDrone}</span> and installs the services.
                Re-running it updates an existing installation and keeps its <span className="font-mono">.env</span>.
                It never changes the Pi's network or Tailscale configuration.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="space-y-3">
                <div className="space-y-1">
                  <Label htmlFor="hub-address">Hub address as seen from the Pi</Label>
                  {hubCandidates.length > 0 && (
                    <div className="flex flex-wrap gap-1 pb-1">
                      {hubCandidates.map((c) => (
                        <Button
                          key={c.url}
                          type="button"
                          size="sm"
                          variant={installHubUrl === c.url ? "default" : "outline"}
                          className="h-7 text-xs font-mono"
                          title={c.label}
                          onClick={() => setHubAddressOverride(c.url)}
                        >
                          {c.kind === "tailnet-https" || c.kind === "tailnet" ? "tailnet · " : c.kind === "configured" ? "configured · " : c.kind === "lan" ? "LAN · " : ""}
                          {c.url}
                        </Button>
                      ))}
                    </div>
                  )}
                  <Input
                    id="hub-address"
                    value={hubAddressOverride}
                    placeholder={preferredHubUrl}
                    onChange={(e) => setHubAddressOverride(e.target.value)}
                    className="font-mono text-sm"
                  />
                </div>
                <label className="flex items-center gap-2 text-sm text-muted-foreground select-none">
                  <input
                    type="checkbox"
                    checked={includeKeyInCommand}
                    onChange={(e) => setIncludeKeyInCommand(e.target.checked)}
                    disabled={!activeKey}
                  />
                  Embed the API key in the command (otherwise the Pi prompts for it; the key then appears in the Pi's shell history)
                </label>
              </div>
              {installWarning && (
                <div className="flex items-start gap-2 rounded-md border border-yellow-500/40 bg-yellow-500/5 p-2 text-sm">
                  <AlertTriangle className="w-4 h-4 mt-0.5 text-yellow-500 shrink-0" />
                  <span>{installWarning}</span>
                </div>
              )}
              <div className="relative">
                <pre className="rounded-md bg-muted p-3 pr-12 text-xs font-mono whitespace-pre-wrap break-all">{installCommand}</pre>
                <Button
                  variant="ghost"
                  size="icon"
                  className="absolute right-2 top-2 h-7 w-7"
                  onClick={() => copyToClipboard(installCommand, "Install command")}
                >
                  <Copy className="w-4 h-4" />
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                On a Pi with a Tailscale identity the installer defaults to <strong>pull mode</strong>: it installs HubLink, registers the Pi's
                MagicDNS name here automatically, and this Hub dials in over the tailnet — the drone never needs to be on this network.
                Pass <span className="font-mono">--tailscale-authkey tskey-…</span> to join the tailnet during install, or <span className="font-mono">--push</span> to keep classic push mode.
              </p>
              <p className="text-xs text-muted-foreground">
                Installs the Hub client, telemetry forwarder and Logs &amp; OTA by default. Add
                <span className="font-mono"> --services hub,telemetry,logs-ota,camera</span> for the camera stack (registers at the Pi's tailnet name, else its drone-subnet address),
                <span className="font-mono"> --services hub,router,telemetry,logs-ota,mission</span> for Mission Planner (the router shares the FC's one MAVLink link;
                set it with <span className="font-mono">--set MAVLINK_ROUTER_UPSTREAM=tcp://&lt;FC_IP&gt;:5760</span> or <span className="font-mono">--set FC_CONNECTION=tcp</span>),
                <span className="font-mono"> --disable-uavcan</span> for a companion without a CAN bus, or
                <span className="font-mono"> --dry-run</span> to only verify the download and print the plan.
              </p>
            </CardContent>
          </Card>

          {/* Connection Info Card */}
          <Card className="border-primary/30">
            <CardHeader>
              <div className="flex items-center justify-between">
                <div>
                  <CardTitle className="flex items-center gap-2">
                    <Globe className="w-5 h-5 text-primary" />
                    Connection Info
                  </CardTitle>
                  <CardDescription>
                    Endpoints and configuration for <span className="font-mono text-foreground">{selectedDrone}</span>
                  </CardDescription>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    variant="default"
                    size="sm"
                    onClick={handleTestConnection}
                    disabled={testConnectionMutation.isPending || !activeKey}
                  >
                    {testConnectionMutation.isPending ? (
                      <Loader2 className="w-4 h-4 mr-1 animate-spin" />
                    ) : (
                      <Zap className="w-4 h-4 mr-1" />
                    )}
                    {testConnectionMutation.isPending ? "Testing..." : "Test Connection"}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => copyToClipboard(envSnippet, ".env configuration")}
                  >
                    <Copy className="w-4 h-4 mr-1" />
                    Copy .env
                  </Button>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              {/* Test Connection Results */}
              {showTestResults && testResults && (
                <div className={`border rounded-lg p-4 space-y-3 ${
                  testResults.success
                    ? "border-green-500/50 bg-green-500/5"
                    : "border-red-500/50 bg-red-500/5"
                }`}>
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      {testResults.success ? (
                        <CircleCheck className="w-5 h-5 text-green-500" />
                      ) : (
                        <CircleX className="w-5 h-5 text-red-500" />
                      )}
                      <span className="font-semibold text-sm">
                        {testResults.success ? "All Tests Passed" : "Some Tests Failed"}
                      </span>
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="text-xs text-muted-foreground flex items-center gap-1">
                        <Clock className="w-3 h-3" />
                        {testResults.total_latency_ms}ms total
                      </span>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6"
                        onClick={() => setShowTestResults(false)}
                      >
                        <X className="w-3.5 h-3.5" />
                      </Button>
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    {testResults.tests.map((test, i) => (
                      <div
                        key={i}
                        className="flex items-center justify-between py-1.5 px-3 rounded bg-background/50"
                      >
                        <div className="flex items-center gap-2 flex-1 min-w-0">
                          {test.status === "pass" ? (
                            <CircleCheck className="w-4 h-4 text-green-500 shrink-0" />
                          ) : test.status === "fail" ? (
                            <CircleX className="w-4 h-4 text-red-500 shrink-0" />
                          ) : (
                            <AlertTriangle className="w-4 h-4 text-yellow-500 shrink-0" />
                          )}
                          <div className="flex-1 min-w-0">
                            <span className="text-sm font-medium">{test.name}</span>
                            <p className="text-xs text-muted-foreground truncate">{test.message}</p>
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <code className="text-xs text-muted-foreground">{test.endpoint}</code>
                          <Badge
                            variant={test.status === "pass" ? "default" : "destructive"}
                            className="text-xs"
                          >
                            {test.latency_ms}ms
                          </Badge>
                        </div>
                      </div>
                    ))}
                  </div>
                  <p className="text-xs text-muted-foreground text-right">
                    Tested at {new Date(testResults.tested_at).toLocaleTimeString()}
                  </p>
                </div>
              )}

              {/* Quick Reference Endpoints — collapsible by category */}
              <div className="space-y-1">
                {/* Hub Base URL — always visible */}
                <div className="flex items-start gap-3 p-2.5 bg-muted/30 rounded-lg">
                  <Globe className="w-4 h-4 mt-0.5 text-blue-400 shrink-0" />
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-medium text-muted-foreground">Hub Base URL</p>
                    <div className="flex items-center gap-1.5">
                      <code className="text-sm font-mono break-all">{baseUrl}</code>
                      <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0" onClick={() => copyToClipboard(baseUrl, "Base URL")}><Copy className="w-3 h-3" /></Button>
                    </div>
                  </div>
                </div>

                {/* ── Core Data Pipelines ── */}
                <button onClick={() => toggleSection("core")} className="flex items-center gap-2 w-full py-1.5 px-1 text-xs font-semibold text-muted-foreground uppercase tracking-wider hover:text-foreground transition-colors">
                  {expandedSections.has("core") ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                  Core Data Pipelines
                  <Badge variant="outline" className="text-[10px] ml-auto">3 endpoints</Badge>
                </button>
                {expandedSections.has("core") && (
                  <div className="space-y-1 pl-1">
                    {[
                      { label: "Point Cloud Ingest", method: "POST", path: "/api/rest/pointcloud/ingest", color: "text-green-400", icon: <Radio className="w-4 h-4" /> },
                      { label: "Telemetry Ingest", method: "POST", path: "/api/rest/telemetry/ingest", color: "text-yellow-400", icon: <Activity className="w-4 h-4" /> },
                      { label: "Custom Payload Ingest", method: "POST", path: "/api/rest/payload/{appId}/ingest", color: "text-orange-400", icon: <Database className="w-4 h-4" /> },
                    ].map((ep) => (
                      <div key={ep.path} className="flex items-start gap-3 p-2 bg-muted/20 rounded-lg">
                        <span className={`mt-0.5 shrink-0 ${ep.color}`}>{ep.icon}</span>
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-medium text-muted-foreground">{ep.label}</p>
                          <div className="flex items-center gap-1.5">
                            <code className="text-xs font-mono break-all">{ep.method} {baseUrl}{ep.path}</code>
                            <Button variant="ghost" size="icon" className="h-5 w-5 shrink-0" onClick={() => copyToClipboard(`${baseUrl}${ep.path}`, ep.label)}><Copy className="w-3 h-3" /></Button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* ── Camera Pipeline ── */}
                <button onClick={() => toggleSection("camera")} className="flex items-center gap-2 w-full py-1.5 px-1 text-xs font-semibold text-muted-foreground uppercase tracking-wider hover:text-foreground transition-colors">
                  {expandedSections.has("camera") ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                  Camera Pipeline
                  <Badge variant="outline" className="text-[10px] ml-auto">5 endpoints</Badge>
                </button>
                {expandedSections.has("camera") && (
                  <div className="space-y-1 pl-1">
                    {[
                      { label: "Camera Status", method: "POST", path: "/api/rest/camera/status", color: "text-purple-400" },
                      { label: "Stream Register", method: "POST", path: "/api/rest/camera/stream-register", color: "text-purple-400" },
                      { label: "Stream Unregister", method: "POST", path: "/api/rest/camera/stream-unregister", color: "text-purple-400" },
                      { label: "Stream Status", method: "GET", path: `/api/rest/camera/stream-status/${selectedDrone}`, color: "text-purple-400" },
                      { label: "WHEP Proxy (WebRTC)", method: "POST", path: `/api/rest/camera/whep-proxy/${selectedDrone}`, color: "text-purple-400" },
                    ].map((ep) => (
                      <div key={ep.path} className="flex items-start gap-3 p-2 bg-muted/20 rounded-lg">
                        <Video className={`w-4 h-4 mt-0.5 shrink-0 ${ep.color}`} />
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-medium text-muted-foreground">{ep.label}</p>
                          <div className="flex items-center gap-1.5">
                            <code className="text-xs font-mono break-all">{ep.method} {baseUrl}{ep.path}</code>
                            <Button variant="ghost" size="icon" className="h-5 w-5 shrink-0" onClick={() => copyToClipboard(`${baseUrl}${ep.path}`, ep.label)}><Copy className="w-3 h-3" /></Button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* ── Logs & OTA Pipeline ── */}
                <button onClick={() => toggleSection("logs")} className="flex items-center gap-2 w-full py-1.5 px-1 text-xs font-semibold text-muted-foreground uppercase tracking-wider hover:text-foreground transition-colors">
                  {expandedSections.has("logs") ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                  Logs & OTA Pipeline
                  <Badge variant="outline" className="text-[10px] ml-auto">7 endpoints</Badge>
                </button>
                {expandedSections.has("logs") && (
                  <div className="space-y-1 pl-1">
                    {[
                      { label: "FC Log List", method: "POST", path: "/api/rest/logs/fc-list" },
                      { label: "FC Log Progress", method: "POST", path: "/api/rest/logs/fc-progress" },
                      { label: "FC Log Upload (JSON)", method: "POST", path: "/api/rest/logs/fc-upload" },
                      { label: "FC Log Upload (Multipart)", method: "POST", path: "/api/rest/logs/fc-upload-multipart" },
                      { label: "FC Log Download (Browser)", method: "GET", path: "/api/rest/logs/fc-download/{logId}" },
                      { label: "Firmware Progress", method: "POST", path: "/api/rest/firmware/progress" },
                      { label: "Diagnostics Report", method: "POST", path: "/api/rest/diagnostics/report" },
                    ].map((ep) => (
                      <div key={ep.path} className="flex items-start gap-3 p-2 bg-muted/20 rounded-lg">
                        <HardDrive className="w-4 h-4 mt-0.5 shrink-0 text-amber-400" />
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-medium text-muted-foreground">{ep.label}</p>
                          <div className="flex items-center gap-1.5">
                            <code className="text-xs font-mono break-all">{ep.method} {baseUrl}{ep.path}</code>
                            <Button variant="ghost" size="icon" className="h-5 w-5 shrink-0" onClick={() => copyToClipboard(`${baseUrl}${ep.path}`, ep.label)}><Copy className="w-3 h-3" /></Button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* ── System & Job Polling ── */}
                <button onClick={() => toggleSection("system")} className="flex items-center gap-2 w-full py-1.5 px-1 text-xs font-semibold text-muted-foreground uppercase tracking-wider hover:text-foreground transition-colors">
                  {expandedSections.has("system") ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                  System & Job Polling
                  <Badge variant="outline" className="text-[10px] ml-auto">6 endpoints</Badge>
                </button>
                {expandedSections.has("system") && (
                  <div className="space-y-1 pl-1">
                    {[
                      { label: "Health Check", method: "GET", path: "/api/rest/health", icon: <Activity className="w-4 h-4" />, color: "text-green-400" },
                      { label: "Test Connection", method: "POST", path: "/api/rest/test-connection", icon: <Zap className="w-4 h-4" />, color: "text-yellow-400" },
                      { label: "Flight Log Upload", method: "POST", path: "/api/rest/flightlog/upload", icon: <FileText className="w-4 h-4" />, color: "text-blue-400" },
                      { label: "Get Pending Jobs", method: "tRPC", path: "/api/trpc/droneJobs.getPendingJobs", icon: <RefreshCw className="w-4 h-4" />, color: "text-cyan-400" },
                      { label: "Acknowledge Job", method: "tRPC", path: "/api/trpc/droneJobs.acknowledgeJob", icon: <Check className="w-4 h-4" />, color: "text-cyan-400" },
                      { label: "Complete / Fail Job", method: "tRPC", path: "/api/trpc/droneJobs.completeJob", icon: <CircleCheck className="w-4 h-4" />, color: "text-cyan-400" },
                    ].map((ep) => (
                      <div key={ep.path} className="flex items-start gap-3 p-2 bg-muted/20 rounded-lg">
                        <span className={`mt-0.5 shrink-0 ${ep.color}`}>{ep.icon}</span>
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-medium text-muted-foreground">{ep.label}</p>
                          <div className="flex items-center gap-1.5">
                            <code className="text-xs font-mono break-all">{ep.method} {baseUrl}{ep.path}</code>
                            <Button variant="ghost" size="icon" className="h-5 w-5 shrink-0" onClick={() => copyToClipboard(`${baseUrl}${ep.path}`, ep.label)}><Copy className="w-3 h-3" /></Button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* ── WebSocket Events ── */}
                <button onClick={() => toggleSection("ws")} className="flex items-center gap-2 w-full py-1.5 px-1 text-xs font-semibold text-muted-foreground uppercase tracking-wider hover:text-foreground transition-colors">
                  {expandedSections.has("ws") ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                  WebSocket (Socket.IO)
                  <Badge variant="outline" className="text-[10px] ml-auto">17 events</Badge>
                </button>
                {expandedSections.has("ws") && (
                  <div className="space-y-2 pl-1">
                    <div className="flex items-start gap-3 p-2 bg-muted/20 rounded-lg">
                      <Wifi className="w-4 h-4 mt-0.5 shrink-0 text-cyan-400" />
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-medium text-muted-foreground">WebSocket URL</p>
                        <div className="flex items-center gap-1.5">
                          <code className="text-sm font-mono break-all">{baseUrl.replace("http", "ws")}</code>
                          <Button variant="ghost" size="icon" className="h-5 w-5 shrink-0" onClick={() => copyToClipboard(baseUrl.replace("http", "ws"), "WebSocket URL")}><Copy className="w-3 h-3" /></Button>
                        </div>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 gap-1.5">
                      <div className="p-2 bg-muted/10 rounded border border-border/50">
                        <p className="text-[10px] font-semibold text-muted-foreground uppercase mb-1">Subscribe / Unsubscribe</p>
                        <p className="text-xs font-mono text-muted-foreground">subscribe, unsubscribe, subscribe_app, unsubscribe_app, subscribe_camera, unsubscribe_camera, subscribe_logs, unsubscribe_logs, subscribe_stream, unsubscribe_stream</p>
                      </div>
                      <div className="p-2 bg-muted/10 rounded border border-border/50">
                        <p className="text-[10px] font-semibold text-muted-foreground uppercase mb-1">Commands (Client → Companion)</p>
                        <p className="text-xs font-mono text-muted-foreground">camera_command, log_stream_request</p>
                      </div>
                      <div className="p-2 bg-muted/10 rounded border border-border/50">
                        <p className="text-[10px] font-semibold text-muted-foreground uppercase mb-1">Companion → Server</p>
                        <p className="text-xs font-mono text-muted-foreground">register_companion, camera_status, camera_response, log_stream_line</p>
                      </div>
                      <div className="p-2 bg-muted/10 rounded border border-border/50">
                        <p className="text-[10px] font-semibold text-muted-foreground uppercase mb-1">Broadcasts (Server → Client)</p>
                        <p className="text-xs font-mono text-muted-foreground">pointcloud, pointcloud_update, telemetry, telemetry_update, app_data, camera_status, camera_response, camera_stream, fc_log_progress, firmware_progress, diagnostics, log_stream</p>
                      </div>
                    </div>
                  </div>
                )}

                {/* ── FC Web Server ── */}
                <button onClick={() => toggleSection("fc")} className="flex items-center gap-2 w-full py-1.5 px-1 text-xs font-semibold text-muted-foreground uppercase tracking-wider hover:text-foreground transition-colors">
                  {expandedSections.has("fc") ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                  FC Web Server (ArduPilot)
                  <Badge variant="outline" className="text-[10px] ml-auto">2 config</Badge>
                </button>
                {expandedSections.has("fc") && (
                  <div className="space-y-1 pl-1">
                    <div className="flex items-start gap-3 p-2 bg-muted/20 rounded-lg">
                      <Cpu className="w-4 h-4 mt-0.5 shrink-0 text-red-400" />
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-medium text-muted-foreground">FC Web Server URL</p>
                        <div className="flex items-center gap-1.5">
                          <code className="text-xs font-mono break-all">{defaultFcWebserverUrl}</code>
                          <Button variant="ghost" size="icon" className="h-5 w-5 shrink-0" onClick={() => copyToClipboard(defaultFcWebserverUrl, "FC Web Server URL")}><Copy className="w-3 h-3" /></Button>
                        </div>
                        <p className="text-[10px] text-muted-foreground mt-0.5">Default derived from FC_IP and FC_WEBSERVER_PORT in .env — see setup guide</p>
                      </div>
                    </div>
                    <div className="flex items-start gap-3 p-2 bg-muted/20 rounded-lg">
                      <HardDrive className="w-4 h-4 mt-0.5 shrink-0 text-red-400" />
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-medium text-muted-foreground">FC Log Store Directory</p>
                        <div className="flex items-center gap-1.5">
                          <code className="text-xs font-mono break-all">{companionDefaults.LOG_STORE_DIR}</code>
                          <Button variant="ghost" size="icon" className="h-5 w-5 shrink-0" onClick={() => copyToClipboard(companionDefaults.LOG_STORE_DIR, "FC Log Store Dir")}><Copy className="w-3 h-3" /></Button>
                        </div>
                        <p className="text-[10px] text-muted-foreground mt-0.5">LOG_STORE_DIR — local cache for FCLogSyncer background sync</p>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <Separator />

              {/* Full .env Snippet */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <p className="text-sm font-medium flex items-center gap-1.5">
                    <FileText className="w-4 h-4" />
                    .env File
                  </p>
                </div>
                <pre className="text-xs font-mono bg-muted/50 border rounded-lg p-3 overflow-x-auto whitespace-pre max-h-[400px] overflow-y-auto">
                  {envSnippet}
                </pre>
                <p className="text-xs text-muted-foreground mt-2">
                  Save as .env in your chosen companion installation folder and keep it private.
                  Installers fill in portable paths; the network remains static (no DHCP on the Pi).
                  Change IP/port settings above rather than uncommenting derived URL overrides, then restart affected services.
                  For firmware pulling, regenerate firmware_puller.param and import it through your GCS after target changes.
                </p>
              </div>
            </CardContent>
          </Card>
        </div>

        {/* ============================================= */}
        {/* DATA PLANE & CONTROL (Tailscale Phase B2) */}
        {/* ============================================= */}
        <Card className="border-primary/30">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Network className="w-5 h-5" />
              Data Plane & Control
            </CardTitle>
            <CardDescription>
              Choose how this drone exchanges data with the Hub. <strong>Push</strong> (default): the
              companion POSTs to the Hub. <strong>Pull</strong>: the Hub opens an outbound connection to the
              drone's tailnet stream service and can take single-writer control. See{" "}
              <span className="font-mono">docs/architecture/Quiver_Drone_Stream_Protocol.md</span>.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            {/* Mode + endpoint */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="space-y-1.5">
                <Label>Ingest mode</Label>
                <Select value={dpMode} onValueChange={(v) => setDpMode(v as "push" | "pull")}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="push">Push (companion → Hub)</SelectItem>
                    <SelectItem value="pull">Pull (Hub → drone)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>Tailnet host {dpMode === "pull" && <span className="text-destructive">*</span>}</Label>
                <Input
                  placeholder="quiver-001.tailnet.ts.net"
                  value={dpHost}
                  onChange={(e) => setDpHost(e.target.value)}
                  disabled={dpMode !== "pull"}
                />
              </div>
              <div className="space-y-1.5">
                <Label>Stream port</Label>
                <Input
                  type="number"
                  value={dpPort}
                  onChange={(e) => setDpPort(parseInt(e.target.value || "8765", 10))}
                  disabled={dpMode !== "pull"}
                />
              </div>
            </div>
            <div className="flex items-center gap-3">
              <Button
                size="sm"
                disabled={
                  !dpDirty ||
                  setConnectionMutation.isPending ||
                  (dpMode === "pull" && !dpHost.trim())
                }
                onClick={() =>
                  setConnectionMutation.mutate({
                    droneId: selectedDrone,
                    ingestMode: dpMode,
                    tailnetHost: dpMode === "pull" ? dpHost.trim() : null,
                    streamPort: dpPort,
                  })
                }
              >
                {setConnectionMutation.isPending ? (
                  <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />
                ) : (
                  <Check className="w-4 h-4 mr-1.5" />
                )}
                Save data-plane settings
              </Button>
              {dpDirty && <span className="text-xs text-muted-foreground">Unsaved changes</span>}
            </div>

            {/* Control lease — only meaningful in pull mode */}
            {dpMode === "pull" && (selectedDroneObj?.ingestMode as string) === "pull" && (
              <>
                <Separator />
                <div className="space-y-3">
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div className="flex items-center gap-2">
                      <Radio className="w-4 h-4 text-primary" />
                      <span className="text-sm font-medium">Single-writer control</span>
                      {controlStatus?.connected ? (
                        <Badge variant="outline" className="text-green-600 border-green-600/40">
                          <CircleCheck className="w-3 h-3 mr-1" /> stream connected
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="text-muted-foreground">
                          <CircleX className="w-3 h-3 mr-1" /> not connected
                        </Badge>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="default"
                        disabled={
                          !controlStatus?.connected ||
                          controlStatus?.haveControl ||
                          acquireControlMutation.isPending
                        }
                        onClick={() => acquireControlMutation.mutate({ droneId: selectedDrone })}
                      >
                        <Lock className="w-4 h-4 mr-1.5" /> Acquire
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!controlStatus?.haveControl || releaseControlMutation.isPending}
                        onClick={() => releaseControlMutation.mutate({ droneId: selectedDrone })}
                      >
                        <Unlock className="w-4 h-4 mr-1.5" /> Release
                      </Button>
                    </div>
                  </div>
                  <div className="text-sm text-muted-foreground">
                    {controlStatus?.haveControl ? (
                      <span className="text-green-600 font-medium">This Hub holds control — commands enabled.</span>
                    ) : controlStatus?.state === "denied" && controlStatus?.heldBy ? (
                      <span>
                        Control held by <span className="font-mono">{controlStatus.heldBy}</span>. You can monitor
                        but not command until it is released.
                      </span>
                    ) : controlStatus?.heldBy ? (
                      <span>
                        Held by <span className="font-mono">{controlStatus.heldBy}</span>.
                      </span>
                    ) : (
                      <span>Control is available. Acquire it to send commands; other Hubs may still monitor.</span>
                    )}
                  </div>

                  {/* Typed per-payload commands from the drone's capability manifest */}
                  <Separator />
                  <DronePayloadCommands
                    droneId={selectedDrone}
                    haveControl={!!controlStatus?.haveControl}
                  />
                </div>
              </>
            )}
          </CardContent>
        </Card>

        {/* ============================================= */}
        {/* FILE UPLOAD & MANAGEMENT */}
        {/* ============================================= */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* File Upload Card */}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Upload className="w-5 h-5" />
                Upload File
              </CardTitle>
              <CardDescription>
                Upload parser files, configuration files, or any other files to the drone
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label>File</Label>
                <Input
                  type="file"
                  onChange={(e) => setFile(e.target.files?.[0] || null)}
                  disabled={uploading}
                />
              </div>

              <div className="space-y-2">
                <Label>Target Path on Raspberry Pi</Label>
                <Input
                  value={targetPath}
                  onChange={(e) => setTargetPath(e.target.value)}
                  placeholder="/home/pi/config/"
                  disabled={uploading}
                />
                <p className="text-xs text-muted-foreground">
                  Specify the directory where the file should be saved on the Pi
                </p>
              </div>

              <div className="space-y-2">
                <Label>Description (Optional)</Label>
                <Textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="e.g., Updated parser for sensor data"
                  disabled={uploading}
                  rows={2}
                />
              </div>

              <Button
                onClick={handleUpload}
                disabled={!file || uploading}
                className="w-full"
              >
                {uploading ? "Uploading..." : "Upload File"}
              </Button>
            </CardContent>
          </Card>

          {/* Files List */}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <FileText className="w-5 h-5" />
                Uploaded Files
              </CardTitle>
              <CardDescription>
                Files available for download by the drone
              </CardDescription>
            </CardHeader>
            <CardContent>
              {files.length === 0 ? (
                <p className="text-sm text-muted-foreground text-center py-8">
                  No files uploaded yet
                </p>
              ) : (
                <div className="space-y-2 max-h-[300px] overflow-y-auto">
                  {files.map((file: any) => (
                    <div
                      key={file.id}
                      className="flex items-center justify-between p-3 border rounded-lg"
                    >
                      <div className="flex-1">
                        <p className="font-medium text-sm">{file.filename}</p>
                        <p className="text-xs text-muted-foreground">
                          {file.description || "No description"}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          Uploaded: {formatTime(file.createdAt)} &middot; Size:{" "}
                          {(file.fileSize / 1024).toFixed(2)} KB
                        </p>
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => deleteFileMutation.mutate({ fileId: file.fileId })}
                      >
                        <Trash2 className="w-4 h-4" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        {/* Job History */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <History className="w-5 h-5" />
              Job History
            </CardTitle>
            <CardDescription>
              Recent jobs sent to the drone
            </CardDescription>
          </CardHeader>
          <CardContent>
            {jobs.length === 0 ? (
              <p className="text-sm text-muted-foreground text-center py-8">
                No jobs yet
              </p>
            ) : (
              <div className="space-y-2 max-h-[400px] overflow-y-auto">
                {jobs.map((job: any) => (
                  <div
                    key={job.id}
                    className="flex items-start justify-between p-3 border rounded-lg"
                  >
                    <div className="flex-1">
                      <div className="flex items-center gap-2">
                        <p className="font-medium text-sm">{job.type}</p>
                        <span
                          className={`text-xs px-2 py-1 rounded-full ${getStatusColor(
                            job.status
                          )}`}
                        >
                          {job.status}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground mt-1">
                        Created: {formatTime(job.createdAt)}
                      </p>
                      {job.acknowledgedAt && (
                        <p className="text-xs text-muted-foreground">
                          Acknowledged: {formatTime(job.acknowledgedAt)}
                        </p>
                      )}
                      {job.completedAt && (
                        <p className="text-xs text-muted-foreground">
                          Completed: {formatTime(job.completedAt)}
                        </p>
                      )}
                      {job.errorMessage && (
                        <p className="text-xs text-red-500 mt-1">
                          Error: {job.errorMessage}
                        </p>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        {/* ============================================= */}
        {/* DIALOGS */}
        {/* ============================================= */}

        {/* Generate API Key Dialog */}
        <Dialog open={showNewKeyDialog} onOpenChange={setShowNewKeyDialog}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Key className="w-5 h-5" />
                Generate API Key
              </DialogTitle>
              <DialogDescription>
                Create a new API key for <span className="font-mono font-semibold">{selectedDrone}</span>.
                The key will be shown only once after creation.
              </DialogDescription>
            </DialogHeader>

            {newlyCreatedKey ? (
              <div className="space-y-4">
                <div className="p-4 bg-green-500/10 border border-green-500/30 rounded-lg space-y-2">
                  <div className="flex items-center gap-2 text-green-500">
                    <CheckCircle2 className="w-4 h-4" />
                    <span className="text-sm font-medium">Key generated successfully!</span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Copy this key now. It will not be shown in full again.
                  </p>
                </div>
                <div className="relative">
                  <pre className="text-xs font-mono bg-muted/50 border rounded-lg p-3 pr-10 break-all whitespace-pre-wrap">
                    {newlyCreatedKey}
                  </pre>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="absolute top-2 right-2 h-7 w-7"
                    onClick={() => copyToClipboard(newlyCreatedKey, "API key")}
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </Button>
                </div>
                <DialogFooter>
                  <Button
                    onClick={() => {
                      setShowNewKeyDialog(false);
                      setNewlyCreatedKey(null);
                    }}
                  >
                    Done
                  </Button>
                </DialogFooter>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="space-y-2">
                  <Label>Description (Optional)</Label>
                  <Input
                    value={newKeyDescription}
                    onChange={(e) => setNewKeyDescription(e.target.value)}
                    placeholder="e.g., RPLidar forwarder key"
                  />
                  <p className="text-xs text-muted-foreground">
                    A label to help you identify this key later
                  </p>
                </div>
                <DialogFooter>
                  <Button
                    variant="outline"
                    onClick={() => setShowNewKeyDialog(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    onClick={handleGenerateKey}
                    disabled={generateKeyMutation.isPending}
                  >
                    {generateKeyMutation.isPending ? "Generating..." : "Generate Key"}
                  </Button>
                </DialogFooter>
              </div>
            )}
          </DialogContent>
        </Dialog>

        <AddExistingDroneDialog
          open={showAddExistingDialog}
          onOpenChange={setShowAddExistingDialog}
          onAdded={droneId => setSelectedDrone(droneId)}
        />
        <ShareDroneDialog open={showShareDialog} onOpenChange={setShowShareDialog} droneId={selectedDrone} />

        {/* Register Drone Dialog */}
        <Dialog open={showRegisterDialog} onOpenChange={setShowRegisterDialog}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Register New Drone</DialogTitle>
              <DialogDescription>
                Add a new drone to the hub. You can generate API keys for it after registration.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <div className="space-y-2">
                <Label>Drone ID</Label>
                <Input
                  value={newDroneId}
                  onChange={(e) => setNewDroneId(e.target.value)}
                  placeholder="e.g., quiver_002"
                />
                <p className="text-xs text-muted-foreground">
                  Unique identifier used in API calls (lowercase, no spaces)
                </p>
              </div>
              <div className="space-y-2">
                <Label>Display Name (Optional)</Label>
                <Input
                  value={newDroneName}
                  onChange={(e) => setNewDroneName(e.target.value)}
                  placeholder="e.g., Field Survey Drone"
                />
              </div>
              <DialogFooter>
                <Button
                  variant="outline"
                  onClick={() => setShowRegisterDialog(false)}
                >
                  Cancel
                </Button>
                <Button
                  onClick={() =>
                    registerDroneMutation.mutate({
                      droneId: newDroneId,
                      name: newDroneName || undefined,
                    })
                  }
                  disabled={!newDroneId || registerDroneMutation.isPending}
                >
                  {registerDroneMutation.isPending ? "Registering..." : "Register"}
                </Button>
              </DialogFooter>
            </div>
          </DialogContent>
        </Dialog>

        {/* Delete Drone Confirmation Dialog */}
        <Dialog open={showDeleteDroneDialog} onOpenChange={setShowDeleteDroneDialog}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-destructive">
                <Trash2 className="w-5 h-5" />
                Delete Drone
              </DialogTitle>
              <DialogDescription>
                This action is <span className="font-semibold text-destructive">permanent and irreversible</span>.
                Deleting <span className="font-mono font-semibold">{selectedDrone}</span> will also remove:
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <div className="bg-destructive/5 border border-destructive/20 rounded-lg p-4 space-y-2">
                <div className="flex items-center gap-2 text-sm">
                  <Key className="w-4 h-4 text-muted-foreground" />
                  <span>All API keys for this drone</span>
                </div>
                <div className="flex items-center gap-2 text-sm">
                  <Globe className="w-4 h-4 text-muted-foreground" />
                  <span>All point cloud scan records</span>
                </div>
                <div className="flex items-center gap-2 text-sm">
                  <Wifi className="w-4 h-4 text-muted-foreground" />
                  <span>All telemetry data</span>
                </div>
                <div className="flex items-center gap-2 text-sm">
                  <History className="w-4 h-4 text-muted-foreground" />
                  <span>All job history</span>
                </div>
                <div className="flex items-center gap-2 text-sm">
                  <FileText className="w-4 h-4 text-muted-foreground" />
                  <span>All uploaded files</span>
                </div>
              </div>

              <div className="space-y-2">
                <Label>Type <span className="font-mono font-semibold text-foreground">{selectedDrone}</span> to confirm</Label>
                <Input
                  value={confirmDeleteDroneId}
                  onChange={(e) => setConfirmDeleteDroneId(e.target.value)}
                  placeholder={selectedDrone}
                  className="font-mono"
                />
              </div>

              <DialogFooter>
                <Button
                  variant="outline"
                  onClick={() => {
                    setShowDeleteDroneDialog(false);
                    setConfirmDeleteDroneId("");
                  }}
                >
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => {
                    deleteDroneMutation.mutate({
                      droneId: selectedDrone,
                      confirmDroneId: confirmDeleteDroneId,
                    });
                  }}
                  disabled={
                    confirmDeleteDroneId !== selectedDrone ||
                    deleteDroneMutation.isPending
                  }
                >
                  {deleteDroneMutation.isPending ? "Deleting..." : "Delete Permanently"}
                </Button>
              </DialogFooter>
            </div>
          </DialogContent>
        </Dialog>

        {/* Edit Drone Dialog */}
        <Dialog open={showEditDroneDialog} onOpenChange={setShowEditDroneDialog}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Pencil className="w-5 h-5" />
                Edit Drone
              </DialogTitle>
              <DialogDescription>
                Update the drone ID or display name for <span className="font-mono font-semibold">{editDroneOriginalId}</span>.
                Changing the Drone ID will also update all associated API keys.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <div className="space-y-2">
                <Label>Drone ID</Label>
                <Input
                  value={editDroneId}
                  onChange={(e) => setEditDroneId(e.target.value)}
                  placeholder="e.g., quiver_002"
                />
                <p className="text-xs text-muted-foreground">
                  Unique identifier used in API calls (lowercase, no spaces).
                  Changing this will update the .env configuration.
                </p>
              </div>
              <div className="space-y-2">
                <Label>Display Name</Label>
                <Input
                  value={editDroneName}
                  onChange={(e) => setEditDroneName(e.target.value)}
                  placeholder="e.g., Field Survey Drone"
                />
                <p className="text-xs text-muted-foreground">
                  A friendly name shown in the drone selector. Leave blank to use the Drone ID.
                </p>
              </div>
              <DialogFooter>
                <Button
                  variant="outline"
                  onClick={() => setShowEditDroneDialog(false)}
                >
                  Cancel
                </Button>
                <Button
                  onClick={() => {
                    updateDroneMutation.mutate({
                      currentDroneId: editDroneOriginalId,
                      droneId: editDroneId !== editDroneOriginalId ? editDroneId : undefined,
                      name: editDroneName || null,
                    });
                  }}
                  disabled={!editDroneId || updateDroneMutation.isPending}
                >
                  {updateDroneMutation.isPending ? "Saving..." : "Save Changes"}
                </Button>
              </DialogFooter>
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  );
}
