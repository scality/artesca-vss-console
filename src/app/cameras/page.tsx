"use client";

import { redirect } from "next/navigation";
import { useKiosk } from "@/components/KioskProvider";
import { Shell } from "@/components/Shell";
import { VssGate } from "@/components/VssGate";
import { CameraTable } from "@/components/cameras/CameraTable";
import { CameraConfigList } from "@/components/cameras/CameraConfigList";
import { CamerasSubnav } from "@/components/cameras/CamerasSubnav";

// Per-camera status (REC, VLM, PERSISTED, the chain diagnosis) is true only
// while VSS runs. Otherwise the page shows the VSS state and the stored camera
// configuration, read-only, and switches to the live table once VSS runs.
export default function CamerasPage() {
  const { kiosk } = useKiosk();
  if (kiosk) redirect("/");

  return (
    <Shell>
      <div className="max-w-6xl mx-auto space-y-4">
        <CamerasSubnav />
        <VssGate
          subject="Live camera status"
          resetKeys={[["cameras"], ["camera-chain"]]}
          renderNotLive={(notice) => (
            <div className="space-y-6">
              <div>
                <h2 className="text-lg font-semibold">Cameras</h2>
                <p className="text-sm text-muted-foreground">Manage camera feeds and sensor registration.</p>
              </div>
              {notice}
              <CameraConfigList />
            </div>
          )}
        >
          <CameraTable />
        </VssGate>
      </div>
    </Shell>
  );
}
