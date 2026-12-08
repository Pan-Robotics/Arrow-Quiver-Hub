/**
 * Bring an existing drone onto this Hub, and share one with another Hub.
 *
 * A pull-mode drone serves HubLink on the tailnet and many Hubs can watch it.
 * HubLink checks the drone's OWN API key, so another Hub adds it with that key:
 * picked from the drones discovered on this machine's tailnet, pasted as a
 * share code from a Hub that already has it, or entered by hand. The key is
 * verified against the drone before anything is saved.
 */
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "sonner";
import { Copy, Loader2, Radar, RefreshCw, Share2, ShieldAlert } from "lucide-react";

type Discovered = {
  droneId: string; host: string; ip: string | null; port: number; peerHostName: string; os: string;
  subscribers: number | null; leaseHeldBy: string | null; telemetryStale: boolean | null;
  registered: boolean; registeredMode: "push" | "pull" | null;
};

const TAILNET_NOTE =
  "This Hub will watch the drone over the tailnet and can take its control lease. Missions, FC logs, " +
  "firmware and file jobs still go to the Hub the drone was installed against (its HUB_URL), and the " +
  "camera stream is registered there.";

export function AddExistingDroneDialog({ open, onOpenChange, onAdded }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded: (droneId: string) => void;
}) {
  const [tab, setTab] = useState("discover");
  const [picked, setPicked] = useState<Discovered | null>(null);
  const [pickedKey, setPickedKey] = useState("");
  const [shareCode, setShareCode] = useState("");
  const [manual, setManual] = useState({ droneId: "", host: "", port: "8765", apiKey: "" });
  const [name, setName] = useState("");

  const discover = trpc.drones.discover.useQuery(undefined, { enabled: open && tab === "discover", staleTime: 10_000 });
  const utils = trpc.useUtils();
  const importDrone = trpc.drones.importExisting.useMutation({
    onSuccess: ({ drone, created }) => {
      toast.success(`${drone.droneId} ${created ? "added" : "updated"}: pulling from ${drone.tailnetHost}`);
      utils.drones.list.invalidate();
      utils.drones.discover.invalidate();
      onAdded(drone.droneId);
      reset();
      onOpenChange(false);
    },
    onError: err => toast.error(err.message),
  });

  function reset() {
    setPicked(null); setPickedKey(""); setShareCode(""); setName("");
    setManual({ droneId: "", host: "", port: "8765", apiKey: "" });
  }

  function submit() {
    const displayName = name.trim() || undefined;
    if (tab === "discover" && picked) {
      importDrone.mutate({ droneId: picked.droneId, host: picked.host, ip: picked.ip ?? undefined,
                           port: picked.port, apiKey: pickedKey, name: displayName });
    } else if (tab === "share") {
      importDrone.mutate({ shareCode, name: displayName });
    } else if (tab === "manual") {
      importDrone.mutate({ droneId: manual.droneId || undefined, host: manual.host,
                           port: Number(manual.port) || 8765, apiKey: manual.apiKey, name: displayName });
    }
  }

  const canSubmit = !importDrone.isPending && (
    (tab === "discover" && picked !== null && pickedKey.trim().length >= 8) ||
    (tab === "share" && shareCode.trim().length > 0) ||
    (tab === "manual" && manual.host.trim() !== "" && manual.apiKey.trim().length >= 8));

  return (
    <Dialog open={open} onOpenChange={value => { if (!value) reset(); onOpenChange(value); }}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Radar className="w-5 h-5" />Add Existing Drone</DialogTitle>
          <DialogDescription>
            Bring a drone that is already installed (for another Hub) onto this one. It must run in pull mode
            (HubLink) on a tailnet this machine is part of. You need the drone's own API key; the drone checks it
            before anything is saved.
          </DialogDescription>
        </DialogHeader>

        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="grid grid-cols-3 w-full">
            <TabsTrigger value="discover">On this tailnet</TabsTrigger>
            <TabsTrigger value="share">Share code</TabsTrigger>
            <TabsTrigger value="manual">Manual</TabsTrigger>
          </TabsList>

          <TabsContent value="discover" className="space-y-3 pt-2">
            <div className="flex items-center justify-between">
              <p className="text-xs text-muted-foreground">
                Drones answering on HubLink (port 8765) among this machine's online tailnet peers.
              </p>
              <Button variant="ghost" size="sm" onClick={() => discover.refetch()} disabled={discover.isFetching}>
                <RefreshCw className={`w-4 h-4 ${discover.isFetching ? "animate-spin" : ""}`} />
              </Button>
            </div>
            <div className="max-h-56 overflow-y-auto space-y-2">
              {discover.isLoading && (
                <p className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Scanning the tailnet…</p>
              )}
              {discover.isError && <p className="text-sm text-destructive">{discover.error.message}</p>}
              {discover.data && discover.data.drones.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  No HubLink drones found. Check that Tailscale is running on this machine, that the drone is
                  online on the same tailnet (or shared with it), and that it runs in pull mode.
                </p>
              )}
              {discover.data?.drones.map((d: Discovered) => (
                <button
                  key={`${d.droneId}@${d.host}`}
                  type="button"
                  onClick={() => setPicked(d)}
                  className={`w-full text-left rounded-md border p-3 transition-colors ${
                    picked?.droneId === d.droneId && picked?.host === d.host ? "border-primary bg-primary/5" : "hover:bg-muted/50"}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold">{d.droneId}</span>
                    <div className="flex gap-1">
                      {d.registered && <Badge variant="secondary">on this Hub ({d.registeredMode})</Badge>}
                      {d.telemetryStale === false ? <Badge className="bg-green-500/15 text-green-500">live</Badge>
                        : <Badge variant="outline">no recent telemetry</Badge>}
                    </div>
                  </div>
                  <div className="text-xs text-muted-foreground mt-1">
                    {d.host}{d.ip && d.ip !== d.host ? ` (${d.ip})` : ""}:{d.port} · {d.subscribers ?? 0} Hub(s) watching
                    {d.leaseHeldBy ? ` · control: ${d.leaseHeldBy}` : ""}
                  </div>
                </button>
              ))}
            </div>
            {picked && (
              <div className="space-y-2">
                <Label>API key of {picked.droneId}</Label>
                <Input type="password" value={pickedKey} onChange={e => setPickedKey(e.target.value)}
                       placeholder="The drone's own key (Drone Configuration on its Hub, or API_KEY in the Pi's .env)" />
              </div>
            )}
          </TabsContent>

          <TabsContent value="share" className="space-y-2 pt-2">
            <Label>Share code</Label>
            <Textarea rows={4} value={shareCode} onChange={e => setShareCode(e.target.value)}
                      placeholder="quiver-drone:1:…  (Share Drone on a Hub that already has it)" className="font-mono text-xs field-sizing-fixed break-all" />
          </TabsContent>

          <TabsContent value="manual" className="space-y-3 pt-2">
            <div className="grid grid-cols-3 gap-2">
              <div className="col-span-2 space-y-1">
                <Label>Tailnet host or IP</Label>
                <Input value={manual.host} onChange={e => setManual({ ...manual, host: e.target.value })}
                       placeholder="quiver-hou.example.ts.net or 100.x.y.z" />
              </div>
              <div className="space-y-1">
                <Label>Stream port</Label>
                <Input value={manual.port} onChange={e => setManual({ ...manual, port: e.target.value })} />
              </div>
            </div>
            <div className="space-y-1">
              <Label>Drone ID (optional, checked against the drone)</Label>
              <Input value={manual.droneId} onChange={e => setManual({ ...manual, droneId: e.target.value })} placeholder="e.g. quiver_001" />
            </div>
            <div className="space-y-1">
              <Label>API key</Label>
              <Input type="password" value={manual.apiKey} onChange={e => setManual({ ...manual, apiKey: e.target.value })} />
            </div>
          </TabsContent>
        </Tabs>

        <div className="space-y-1">
          <Label>Display name (optional)</Label>
          <Input value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Houston test Quiver" />
        </div>
        <p className="text-xs text-muted-foreground">{TAILNET_NOTE}</p>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={submit} disabled={!canSubmit}>
            {importDrone.isPending ? <><Loader2 className="w-4 h-4 mr-1 animate-spin" />Checking with the drone…</> : "Verify and add"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ShareDroneDialog({ open, onOpenChange, droneId }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  droneId: string;
}) {
  const share = trpc.drones.shareCode.useQuery({ droneId }, { enabled: open && !!droneId, retry: false });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Share2 className="w-5 h-5" />Share {droneId}</DialogTitle>
          <DialogDescription>
            Paste this code into <span className="font-medium">Add Existing Drone → Share code</span> on another Hub.
            That Hub must be on the same tailnet as the drone (or have the drone shared with it).
          </DialogDescription>
        </DialogHeader>
        {share.isLoading && <p className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />Preparing…</p>}
        {share.isError && <p className="text-sm text-destructive">{share.error.message}</p>}
        {share.data && (
          <div className="space-y-3 min-w-0">
            <Textarea readOnly rows={4} value={share.data.code} className="font-mono text-xs field-sizing-fixed break-all resize-none" onFocus={e => e.currentTarget.select()} />
            <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-xs">
              <ShieldAlert className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
              <span>
                The code contains the drone's API key. Anyone with it, on the drone's tailnet, can watch the drone and
                request its control lease. Send it only to operators you trust, over a private channel.
              </span>
            </div>
            <p className="text-xs text-muted-foreground break-all">
              Drone {share.data.droneId} at {share.data.host}:{share.data.port}
            </p>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Close</Button>
          <Button disabled={!share.data} onClick={() => {
            if (!share.data) return;
            navigator.clipboard.writeText(share.data.code).then(
              () => toast.success("Share code copied"),
              () => toast.error("Could not copy; select the code and copy it manually"));
          }}>
            <Copy className="w-4 h-4 mr-1" />Copy code
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
