// api/src/processing/utils/playlist-subsonic-filter.ts
import { TIDAL_API_URL } from "../../../constants";
import { getAppInstance } from "../../helpers/app-instance";
import { fetchAllTidalPages } from "../../helpers/fetch-tidal";
import { findExistingTrack } from "../../services/subsonic";
import { ProcessingItemType } from "../../types";
import { tempPlaylists, clearPlaylistState, PlaylistPlanEntry, setPlaylistPlan } from "./playlist-m3u";

import { logs } from "./logs";
import { snapshotOldPlaylist } from "./subsonic-reconcile";
import {
  addTracksToPlaylist,
  createNewPlaylist,
  deletePlaylist,
} from "./mix-to-playlist";

type PlaylistEntry = {
  type: string;
  item: {
    id: number;
    title: string;
    version?: string | null;
    duration?: number; // seconds
    artist?: { name?: string };
    artists?: Array<{ name?: string }>;
  };
};

export type PlaylistFilterResult =
  | { kind: "unchanged" } // download the original playlist
  | { kind: "all_exist" } // nothing to download
  | { kind: "filtered"; playlistId: string };



/**
 * Adds tracks to the temporary playlist. Tidal rejects the whole batch (404)
 * when one track has been withdrawn, so on a 404 the batch is split until the
 * withdrawn tracks are found. Returns their ids; any other error is thrown.
 */
/**
 * Tidal answers 412 when the playlist changed between reading its ETag and
 * adding to it (it lags behind our own previous request). Every attempt reads a
 * fresh ETag, so waiting a moment and retrying is enough.
 */
async function addWithEtagRetry(
  playlistId: string,
  ids: number[],
  itemId: string,
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await addTracksToPlaylist(
        playlistId as unknown as number,
        ids,
        itemId,
      );
    } catch (error) {
      if ((error as { status?: number }).status !== 412 || attempt >= 4) {
        throw error;
      }
      logs(itemId, `⚠️ [SUBSONIC] Tidal playlist changed (412), retrying...`);
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
}

async function addAvailableTracks(
  playlistId: string,
  ids: number[],
  itemId: string,
): Promise<number[]> {
  try {
    await addWithEtagRetry(playlistId, ids, itemId);
    return [];
  } catch (error) {
    if ((error as { status?: number }).status !== 404) throw error;
    if (ids.length === 1) return ids;
    const middle = Math.ceil(ids.length / 2);
    return [
      ...(await addAvailableTracks(playlistId, ids.slice(0, middle), itemId)),
      ...(await addAvailableTracks(playlistId, ids.slice(middle), itemId)),
    ];
  }
}

export async function filterPlaylistAgainstSubsonic(
  item: ProcessingItemType,
): Promise<PlaylistFilterResult> {
  const reused = tempPlaylists.get(item.id);
  if (reused) return { kind: "filtered", playlistId: reused };

  const country = getAppInstance().locals.tiddlConfig?.auth?.country_code;
  const sourceId = item.url.split("/").pop();
  if (!country || !sourceId) return { kind: "unchanged" };

  let tempId: string | undefined;
  try {
    logs(item.id, `🕖 [SUBSONIC] Checking playlist tracks against library...`);
    const entries = await fetchAllTidalPages<PlaylistEntry>(
      `${TIDAL_API_URL}/v1/playlists/${sourceId}/items?countryCode=${country}`,
      "playlist items",
    );

    // Videos can't go through a track-id playlist: don't risk dropping them
    if (entries.some((e) => e.type !== "track")) return { kind: "unchanged" };

    let plan: PlaylistPlanEntry[] = [];
    let missing: number[] = [];
    let existing = 0;
    for (const { item: t } of entries) {
      const artist = t.artists?.[0]?.name || t.artist?.name || "";
      const title = t.version ? `${t.title} (${t.version})` : t.title;
      logs(item.id, `⏭️ [SUBSONIC] Looking For: ${artist} - ${title}`);
      const path = await findExistingTrack({ artist, title, durationSec: t.duration });
      plan.push({
        trackId: t.id,
        artist,
        title,
        durationSec: t.duration,
        existingPath: path ?? undefined,
      });
      if (path) {
        existing++;
        logs(item.id, `⏭️ [SUBSONIC] ${artist} - ${title} → ${path}`);
      } else {
        missing.push(t.id);
      }
    }

    if (existing === 0) return { kind: "unchanged" };
    setPlaylistPlan(item.id, plan); // needed by both m3u paths
    snapshotOldPlaylist(item); // before the sync overwrites the playlist m3u
    if (missing.length === 0) return { kind: "all_exist" };

    tempId = await createNewPlaylist(item); // named after item.title
    if (!tempId) {
      clearPlaylistState(item.id);
      return { kind: "unchanged" };
    }

    const gone = await addAvailableTracks(tempId, missing, item.id);
    if (gone.length) {
      // No longer on Tidal, so tiddl cannot download them either: leave them
      // out of the plan (and the m3u) instead of giving up on the filter
      for (const id of gone) {
        const e = plan.find((p) => p.trackId === id);
        logs(
          item.id,
          `⚠️ [SUBSONIC] No longer on Tidal, leaving it out: ${e ? `${e.artist} - ${e.title}` : id}`,
        );
      }
      plan = plan.filter((p) => !gone.includes(p.trackId));
      missing = missing.filter((id) => !gone.includes(id));
    }
    setPlaylistPlan(item.id, plan);

    if (missing.length === 0) {
      // Nothing left to download: the library has everything that still exists
      await deletePlaylist(tempId, item.id);
      return { kind: "all_exist" };
    }

    tempPlaylists.set(item.id, tempId);
    logs(
      item.id,
      `✅ [SUBSONIC] ${existing} already in library, downloading ${missing.length}`,
    );
    return { kind: "filtered", playlistId: tempId };
  } catch (error) {
    logs(
      item.id,
      `⚠️ [SUBSONIC] Filter failed (${error instanceof Error ? error.message : String(error)}), downloading full playlist`,
    );
    clearPlaylistState(item.id);
    if (tempId) await deletePlaylist(tempId, item.id);
    return { kind: "unchanged" };
  }
}