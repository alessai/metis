"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@metis/ui/components/alert-dialog";
import { Button } from "@metis/ui/components/button";
import { Switch } from "@metis/ui/components/switch";
import { useQuery } from "@tanstack/react-query";
import { Loader2, RefreshCw, Shield, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useWorkspaceScope } from "@/hooks/use-workspace-path";
import { orpc, rpc } from "@/lib/orpc";
import { refreshQuery } from "@/lib/query-client";

export function BusySyncCard({ canManage }: { canManage: boolean }) {
  const scope = useWorkspaceScope();
  const statusQuery = useQuery(rpc.workspaceCalendars.busySyncStatus.queryOptions({ input: scope }));
  const status = statusQuery.data ?? null;

  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);

  async function refresh() {
    await refreshQuery(rpc.workspaceCalendars.busySyncStatus.queryKey({ input: scope }));
  }

  async function toggleMember(calendarAccountId: string, enabled: boolean) {
    setTogglingId(calendarAccountId);
    try {
      await orpc.workspaceCalendars.setBusySyncMember({ ...scope, calendarAccountId, enabled });
      await refresh();
      toast.success(enabled ? "Added to cross-calendar Busy sync" : "Removed from Busy sync");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not update Busy sync member");
    } finally {
      setTogglingId(null);
    }
  }

  async function syncNow() {
    setSyncing(true);
    try {
      const res = await orpc.workspaceCalendars.runBusySync(scope);
      await refresh();
      if (res.skippedLocked) {
        toast.info("A Busy sync run is already in progress");
      } else if (res.errors.length > 0) {
        toast.warning(
          `Synced (${res.created} created, ${res.updated} updated, ${res.deleted} removed) with ${res.errors.length} issue(s)`,
        );
      } else {
        toast.success(
          `Busy sync complete: ${res.created} created, ${res.updated} updated, ${res.deleted} removed (${res.mirrorCount} active)`,
        );
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Busy sync failed");
    } finally {
      setSyncing(false);
    }
  }

  async function removeAllMirrors() {
    setConfirmRemove(false);
    setRemoving(true);
    try {
      const res = await orpc.workspaceCalendars.removeAllBusyMirrors(scope);
      await refresh();
      toast.success(`Removed ${res.deleted} mirror event(s)`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not remove mirrors");
    } finally {
      setRemoving(false);
    }
  }

  if (statusQuery.isPending && !status) {
    return (
      <div className="mb-6 rounded-xl border border-border bg-surface p-4">
        <Loader2 className="h-4 w-4 animate-spin opacity-50" />
      </div>
    );
  }

  if (!status) return null;

  const eligible = status.members.filter((m) => m.provider === "google" || m.provider === "microsoft");
  const enabledCount = eligible.filter((m) => m.enabled).length;

  return (
    <section className="mb-8 rounded-xl border border-border bg-surface p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[13px] font-medium text-foreground">
            <Shield className="h-4 w-4 text-primary" />
            Cross-calendar private Busy sync
          </div>
          <p className="mt-1 text-[12px] text-faint">
            Automatically mirrors confirmed timed events over the next 60 days as private
            &ldquo;Busy&rdquo; blocks across selected calendars — no titles, notes, or attendees are
            ever shared. Runs every minute in the background.
          </p>
        </div>

        {canManage && (
          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={syncing || removing || enabledCount < 2}
              onClick={syncNow}
            >
              {syncing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              Sync now
            </Button>
            {status.mirrorCount > 0 && (
              <Button
                variant="outline"
                size="sm"
                disabled={syncing || removing}
                onClick={() => setConfirmRemove(true)}
                className="text-destructive-text hover:bg-destructive/10"
              >
                {removing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                Remove all mirrors
              </Button>
            )}
          </div>
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-4 text-[11px] text-faint">
        <span>
          Participating: <strong className="text-foreground">{enabledCount}</strong> of {eligible.length}
        </span>
        <span>
          Active mirrors: <strong className="text-foreground tabular-nums">{status.mirrorCount}</strong>
        </span>
        <span>
          Last sync:{" "}
          <strong className="text-foreground">
            {status.lastSyncAt ? new Date(status.lastSyncAt).toLocaleString() : "Not run yet"}
          </strong>
        </span>
      </div>

      {status.lastError && (
        <div className="mt-3 rounded-lg border border-destructive/25 bg-destructive/8 px-3 py-2 text-[11px] text-destructive-text">
          {status.lastError}
        </div>
      )}

      {eligible.length < 2 ? (
        <p className="mt-3 text-[12px] text-faint">
          Connect at least two Google or Microsoft calendar accounts to enable Busy sync.
        </p>
      ) : (
        <div className="mt-4 divide-y divide-border-soft rounded-lg border border-border-soft">
          {eligible.map((member) => (
            <div key={member.calendarAccountId} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="min-w-0">
                <div className="truncate text-[12px] font-medium text-foreground">{member.email}</div>
                <div className="text-[10px] capitalize text-faint">{member.provider}</div>
              </div>
              <Switch
                checked={member.enabled}
                disabled={!canManage || togglingId === member.calendarAccountId}
                onCheckedChange={(checked) => void toggleMember(member.calendarAccountId, checked)}
                aria-label={`Include ${member.email} in Busy sync`}
              />
            </div>
          ))}
        </div>
      )}

      <AlertDialog open={confirmRemove} onOpenChange={setConfirmRemove}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove all Busy mirror events?</AlertDialogTitle>
            <AlertDialogDescription>
              This deletes all {status.mirrorCount} mirrored &ldquo;Busy&rdquo; events created by
              Metis across your calendars. Your original meetings are never touched.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={removeAllMirrors}
              className="bg-destructive text-white hover:bg-destructive/90"
            >
              Remove all mirrors
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
