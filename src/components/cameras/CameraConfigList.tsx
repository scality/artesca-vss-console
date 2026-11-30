"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { Loader2 } from "lucide-react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { classifyListState } from "@/lib/diagnostics/list-state";

// The camera configuration as the config store holds it — id, role,
// description, feed count, detection prompt — shown on /cameras while VSS is
// not running. Deliberately nothing observed: no REC / VLM / PERSISTED badge,
// no chain diagnosis, no recording or ingestion toggle (their icons are drawn
// from observed state), and no action at all, so the page neither shows a
// status it cannot vouch for nor offers an edit whose effect it cannot show.

const ConfigCameraSchema = z.object({
  id: z.string(),
  role: z.string(),
  description: z.string().optional(),
  feeds: z.array(z.unknown()),
  promptId: z.string().optional(),
});
export type ConfigCamera = z.infer<typeof ConfigCameraSchema>;

const ResponseSchema = z.object({
  cameras: z.array(ConfigCameraSchema),
  warnings: z.array(z.string()).optional(),
});

const PromptSetsSchema = z.object({ sets: z.array(z.object({ id: z.string(), name: z.string() })) });

/** Presentational: the read-only table. */
export function CameraConfigTable({
  cameras,
  warnings,
  promptNames,
}: {
  cameras: ConfigCamera[];
  warnings?: string[];
  promptNames: Map<string, string>;
}) {
  const listState = classifyListState(warnings, cameras.length);
  return (
    <div data-testid="camera-config-list" className="space-y-2">
      <div>
        <h3 className="text-sm font-semibold">Camera configuration</h3>
        <p className="text-xs text-muted-foreground">
          As stored by the console. Read-only while VSS is not running; recording and analysis status return with the live view.
        </p>
      </div>
      <div className="rounded-md border border-border overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Camera ID</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Description</TableHead>
              <TableHead>Feeds</TableHead>
              <TableHead>Detection prompt</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {listState === "error" ? (
              <TableRow>
                <TableCell colSpan={5} className="py-4 text-sm text-brand-red">
                  Persistence unavailable — the camera configuration could not be read (this is not an empty list).
                </TableCell>
              </TableRow>
            ) : listState === "empty" ? (
              <TableRow>
                <TableCell colSpan={5} className="py-4 text-center text-sm text-muted-foreground">
                  No cameras configured.
                </TableCell>
              </TableRow>
            ) : (
              cameras.map((c) => (
                <TableRow key={c.id}>
                  <TableCell className="font-mono text-sm font-medium">{c.id}</TableCell>
                  <TableCell>
                    <Badge variant="outline" className="text-xs">
                      {c.role}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">{c.description ?? "—"}</TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {c.feeds.length} feed{c.feeds.length !== 1 ? "s" : ""}
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {c.promptId ? (promptNames.get(c.promptId) ?? c.promptId) : "— none —"}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

/** Fetches the camera list and the prompt names, renders CameraConfigTable.
 *  Its own query key: what it reads while VSS is down never seeds the live
 *  table's ["cameras"] cache (nor is dropped with it). */
export function CameraConfigList() {
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["camera-config-only"],
    queryFn: async () => {
      const res = await fetch("/api/cameras");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return ResponseSchema.parse(await res.json());
    },
    staleTime: 30_000,
  });
  const { data: prompts } = useQuery({
    queryKey: ["prompt", "sets", "names"],
    queryFn: async () => {
      const res = await fetch("/api/prompt");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return PromptSetsSchema.parse(await res.json());
    },
    staleTime: 60_000,
  });
  const promptNames = React.useMemo(() => new Map((prompts?.sets ?? []).map((s) => [s.id, s.name])), [prompts]);

  if (isLoading) {
    return (
      <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        Loading the camera configuration…
      </div>
    );
  }
  if (isError || !data) {
    return (
      <p className="text-sm text-muted-foreground">
        Camera configuration unavailable: {error instanceof Error ? error.message : "unknown error"}
      </p>
    );
  }
  return <CameraConfigTable cameras={data.cameras} warnings={data.warnings} promptNames={promptNames} />;
}
