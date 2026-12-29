import { Express } from "express";

import { tidalDL } from "../../services/tiddl";
import { ProcessingItemType } from "../../types";
import { getArtistAlbums } from "../utils/artist-discography";
import { getFavoriteAlbums } from "../utils/favorite-albums-to-queue";
import { logs } from "../utils/logs";
import {
  addTracksToPlaylist,
  createNewPlaylist,
  deletePlaylist,
  getTracksByMixId,
} from "../utils/mix-to-playlist";
import { filterPlaylistAgainstSubsonic } from "../utils/playlist-subsonic-filter";
import { writeAllExistM3u } from "../utils/playlist-m3u";
import { reconcilePlaylist } from "../utils/subsonic-reconcile";
import { skipIfInSubsonic, subsonicEnabled } from "../../services/subsonic";

/**
 * Prepares a mix for download by converting it to a Tidal playlist
 * @param item - The processing item with type "mix"
 * @returns The playlist ID or undefined if failed
 */
async function prepareMixToPlaylist(
  item: ProcessingItemType,
): Promise<string | undefined> {
  const tracks = await getTracksByMixId(item);
  const playlistId = await createNewPlaylist(item);

  if (tracks) {
    await addTracksToPlaylist(playlistId, tracks, item.id);
    return playlistId;
  }

  logs(item.id, `⚠️ [MIX]: No track found.`);
  item["status"] = "error";
  item["loading"] = false;
  if (playlistId) {
    deletePlaylist(playlistId, item.id);
  }
  return undefined;
}

/**
 * Handles the download process for an item
 * @param item - The processing item to download
 * @param app - Express app instance
 * @param onComplete - Callback when download completes
 * @returns The child process or undefined
 */
export async function handleDownload(
  item: ProcessingItemType,
  app: Express,
  onComplete: (playlistId?: string) => void,
) {
  let playlistId: string | undefined;

  // Handle artist type: expand discography into individual album queue items
  if (item.type === "artist" && process.env.ARTIST_SINGLE_DOWNLOAD !== "true") {
    await getArtistAlbums(item);
    await app.locals.processingStack.actions.removeItem(item.id);
    // removeItem triggers processQueue internally — no need to call onComplete
    return;
  }

  // Handle favorite_albums type: expand into individual album queue items
  if (item.type === "favorite_albums") {
    await getFavoriteAlbums(item);
    await app.locals.processingStack.actions.removeItem(item.id);
    // removeItem triggers processQueue internally — no need to call onComplete
    return;
  }

  // Synced playlists: leave out the tracks the Subsonic library already has
  if (item.type === "playlist" && subsonicEnabled() && item.source !== "lidarr") {
    const result = await filterPlaylistAgainstSubsonic(item);

    if (result.kind === "all_exist") {
      logs(item.id, "⏭️ [SUBSONIC] Every track already in library, nothing to download");
      await writeAllExistM3u(item);
      await reconcilePlaylist(item);
      item.status = "finished";
      item.skipped = true;
      item.loading = false;
      onComplete(); // queue-manager's finished early return handles it
      return;
    }

    if (result.kind === "filtered") {
      playlistId = result.playlistId;
      item.url = `playlist/${playlistId}`;
    }
  }

  // Single tracks: skip the download when the library already has it
  if (await skipIfInSubsonic(item, app)) {
    onComplete(); // let the queue manager advance
    return;
  }

  // Handle mix type: convert to playlist first
  if (item.type === "mix") {
    playlistId = await prepareMixToPlaylist(item);
    if (!playlistId) {
      // Go through onComplete so the queue manager's error handling applies
      onComplete();
      return;
    }
    item["url"] = `playlist/${playlistId}`;
  }

  // Start tiddl download
  const child = tidalDL(item.id, app, async () => {
    // Download completed, invoke callback
    onComplete(playlistId);
  });

  if (child) {
    item["process"] = child;
  }

  return child;
}
