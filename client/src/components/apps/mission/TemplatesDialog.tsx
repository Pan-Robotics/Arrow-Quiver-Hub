import { useState } from "react";
import { Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { trpc } from "@/lib/trpc";
import { LIMITS, fromTemplate, toTemplate, type LatLng, type MissionPlan, type TemplateWaypoint } from "@shared/mission";

type Category = "survey" | "patrol" | "inspection" | "custom";

interface TemplatesDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  plan: MissionPlan;
  getMapCenter: () => LatLng | null;
  editPlan: (update: (plan: MissionPlan) => MissionPlan) => void;
}

export function TemplatesDialog({ open, onOpenChange, plan, getMapCenter, editPlan }: TemplatesDialogProps) {
  const utils = trpc.useUtils();
  const { data } = trpc.missions.templates.useQuery(undefined, { enabled: open });
  const save = trpc.missions.saveTemplate.useMutation({
    onSuccess: () => {
      toast.success("Template saved");
      setName("");
      utils.missions.templates.invalidate();
    },
    onError: (e) => toast.error(e.message),
  });
  const remove = trpc.missions.deleteTemplate.useMutation({ onSuccess: () => utils.missions.templates.invalidate() });
  const [name, setName] = useState("");
  const [category, setCategory] = useState<Category>("custom");

  const apply = (waypoints: TemplateWaypoint[], replace: boolean) => {
    const center = getMapCenter();
    if (!center) return;
    const placed = fromTemplate(waypoints, center);
    if (!replace && plan.waypoints.length + placed.length > LIMITS.maxWaypoints) {
      toast.error(`That would exceed ${LIMITS.maxWaypoints} waypoints.`);
      return;
    }
    editPlan((p) => ({ ...p, waypoints: replace ? placed : [...p.waypoints, ...placed] }));
    toast.success(`Placed ${placed.length} waypoints at the map centre`);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Templates</DialogTitle>
          <DialogDescription>Reusable waypoint shapes. Applying one places it centred on the current map view.</DialogDescription>
        </DialogHeader>

        <div className="max-h-72 space-y-2 overflow-y-auto">
          {(data?.templates ?? []).length === 0 && <p className="text-sm text-muted-foreground">No templates yet.</p>}
          {(data?.templates ?? []).map((t) => {
            const wps = t.waypoints as TemplateWaypoint[];
            return (
              <div key={t.id} className="flex items-center gap-2 rounded-md border p-2">
                <div className="flex-1">
                  <div className="text-sm font-medium">{t.name}</div>
                  <div className="text-xs capitalize text-muted-foreground">
                    {t.category} · {wps.length} waypoints
                  </div>
                </div>
                <Button size="sm" variant="outline" onClick={() => apply(wps, false)}>
                  Add
                </Button>
                <Button size="sm" variant="outline" onClick={() => apply(wps, true)}>
                  Replace
                </Button>
                <Button size="icon" variant="ghost" aria-label={`Delete ${t.name}`} onClick={() => remove.mutate({ id: t.id })}>
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            );
          })}
        </div>

        <div className="space-y-2 border-t pt-3">
          <Label className="text-sm">Save the current waypoints as a template</Label>
          <div className="flex gap-2">
            <Input placeholder="Template name" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
            <Select value={category} onValueChange={(v) => setCategory(v as Category)}>
              <SelectTrigger className="w-32">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="survey">Survey</SelectItem>
                <SelectItem value="patrol">Patrol</SelectItem>
                <SelectItem value="inspection">Inspection</SelectItem>
                <SelectItem value="custom">Custom</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <Button
            className="w-full"
            disabled={!name.trim() || plan.waypoints.length === 0 || save.isPending}
            onClick={() =>
              save.mutate({
                name: name.trim(),
                category,
                waypoints: toTemplate(plan.waypoints),
                defaultAltitude: plan.settings.defaultAltitude,
                defaultSpeed: plan.settings.defaultSpeed,
              })
            }
          >
            Save template ({plan.waypoints.length} waypoints)
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
