import { Express } from "express";
import { ProcessingItemType } from "../types";
import { lidarrEnabled, findExistingTrack } from "./lidarr";
import { logs } from "../processing/utils/logs";

export async function skipIfInLidarr(item: ProcessingItemType, app: Express): Promise<boolean> {
  // item.source === "lidarr" means Lidarr itself asked for this download
  if (!lidarrEnabled() || item.type !== "track" || item.source === "lidarr") {
    return false;
  }

  const existing = await findExistingTrack({
    artist: item.artist, // assumed field names, check ProcessingItemType
    title: item.title,
  });

    if (!existing) {
        return false;
    }

  logs(item.id, `⏭️ [LIDARR] Already in library, skipping: ${existing}`);
  item.status = "finished";
  item.skipped = true;
  item.loading = false;
  app.locals.processingStack.actions.updateItem(item);
  return true;
}