"use client";

import { useEffect } from "react";
import { isInHost } from "@/lib/host/detect";
import { onStorageHealth } from "@/lib/storage/host-storage";
import { pruneSettledSales } from "@/lib/storage/database";

/**
 * Keeps the sales table from growing without end (see `pruneSettledSales`):
 * once per launch, and again the first time the host says its store is full,
 * since the room freed there may be what the next sale needs.
 */
export function SalesRetentionBoot() {
  useEffect(() => {
    if (!isInHost()) return;
    const prune = (why: string) =>
      pruneSettledSales()
        .then((dropped) => {
          if (dropped > 0) console.log(`[Storage] dropped ${dropped} old sale(s) already in a closed report (${why})`);
        })
        .catch((err) => console.warn(`[Storage] pruning old sales failed (${why}):`, err));

    void prune("launch");
    let prunedOnFull = false;
    return onStorageHealth((health) => {
      if (health.ok || health.kind !== "full" || prunedOnFull) return;
      prunedOnFull = true;
      void prune("store full");
    });
  }, []);

  return null;
}
