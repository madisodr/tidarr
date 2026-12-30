// api/src/processing/utils/playlist-m3u.ts
import fs from "fs";
import path from "path";

import { PROCESSING_PATH } from "../../../constants";
import { getAppInstance } from "../../helpers/app-instance";
import { ProcessingItemType } from "../../types";

import { logs } from "./logs";

export type PlaylistPlanEntry = {
  trackId: number;
  artist: string;
  title: string;
  durationSec?: number;
  existingPath?: string; // Tidarr-side path, set when the track is already in the library
};

// In memory: lost on restart, in which case tiddl's partial m3u is kept
const plans = new Map<string, PlaylistPlanEntry[]>();
export const tempPlaylists = new Map<string, string>();

export const setPlaylistPlan = (id: string, plan: PlaylistPlanEntry[]) =>
  plans.set(id, plan);
export const getPlaylistPlan = (id: string) => plans.get(id);

// What the previous sync's m3u listed (entry + EXTINF text), for subsonic-reconcile
export type OldM3uEntry = { entry: string; extinf?: string };
const oldEntries = new Map<string, OldM3uEntry[]>();
export const setOldPlaylistEntries = (id: string, e: OldM3uEntry[]) =>
  oldEntries.set(id, e);
export const takeOldPlaylistEntries = (id: string) => {
  const e = oldEntries.get(id);
  oldEntries.delete(id);
  return e;
};
export const peekOldPlaylistEntries = (id: string) => oldEntries.get(id);

// Where tiddl put the playlist's m3u (relative to the library), once a download has produced it
const m3uRelPaths = new Map<string, string>();
export const setPlaylistM3uRel = (id: string, rel: string) =>
  m3uRelPaths.set(id, rel);
export const getPlaylistM3uRel = (id: string) => m3uRelPaths.get(id);

/**
 * Where the playlist's m3u goes in the library, from tiddl's template
 * (e.g. "m3u/{type}/{playlist.title}"). Used when no download tells us.
 */
export function playlistM3uRelPath(item: ProcessingItemType): string {
  const template =
    getAppInstance().locals.tiddlConfig?.m3u?.templates?.playlist ??
    "Playlists/{playlist.title}";
  const safeTitle = (item.title || "Playlist").replace(/[\\/:*?"<>|]/g, "_");
  return `${template
    .replace(/\{type\}/g, "playlist")
    .replace(/\{playlist\.title\}/g, safeTitle)}.m3u`;
}

export const forgetTempPlaylist = (id: string) => tempPlaylists.delete(id);
export function clearPlaylistState(id: string) {
  plans.delete(id);
  tempPlaylists.delete(id);
  oldEntries.delete(id);
  m3uRelPaths.delete(id);
}

const getBasePath = () =>
  process.env.M3U_BASEPATH_FILE?.replaceAll('"', "") || ".";

// Same form as replacePathInM3U: {basePath}/{path relative to library root}
export function toM3uPath(existingPath: string, libraryPath: string): string {
  const rel = path.relative(libraryPath, existingPath);
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
    return `${getBasePath()}/${rel}`;
  }
  // Outside Tidarr's library: optional translation, else absolute
  const from = process.env.SUBSONIC_M3U_PATH_FROM;
  const to = process.env.SUBSONIC_M3U_PATH_TO;
  return from && to && existingPath.startsWith(from)
    ? to + existingPath.slice(from.length)
    : existingPath;
}

function buildM3u(
  plan: PlaylistPlanEntry[],
  downloaded: string[] | null, // tiddl's entries for the missing tracks, in order
  libraryPath: string,
): string {
  let next = 0;
  const lines = ["#EXTM3U"];
  for (const e of plan) {
    const file = e.existingPath
      ? toM3uPath(e.existingPath, libraryPath)
      : downloaded?.[next++];
    if (!file) continue; // not downloaded and not owned: leave it out
    lines.push(
      `#EXTINF:${Math.round(e.durationSec ?? -1)},${e.artist} - ${e.title}`,
      file,
    );
  }
  return lines.join("\n") + "\n";
}

const parseEntries = (content: string) =>
  content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));

function findM3u(root: string): string | null {
  const files = fs.readdirSync(root, { recursive: true }) as string[];
  const m3us = files.filter((f) => /\.m3u$/i.test(f));
  return m3us.length === 1 ? path.join(root, m3us[0]) : null;
}

/** Partial download: merge tiddl's m3u with the library-owned tracks. */
export async function rewritePlaylistM3u(
  item: ProcessingItemType,
): Promise<boolean> {
  const plan = plans.get(item.id);
  if (!plan) return false;

  const libraryPath =
    getAppInstance().locals.tiddlConfig?.download?.download_path;
  if (!libraryPath) return false;

  try {
    const m3uPath = findM3u(`${PROCESSING_PATH}/${item.id}`);
    if (!m3uPath) {
      logs(item.id, "⚠️ [SUBSONIC] No single m3u found, nothing to merge");
      return false;
    }

    setPlaylistM3uRel(
      item.id,
      path.relative(`${PROCESSING_PATH}/${item.id}`, m3uPath),
    );
    const downloaded = parseEntries(fs.readFileSync(m3uPath, "utf-8"));
    const missingCount = plan.filter((e) => !e.existingPath).length;
    if (downloaded.length !== missingCount) {
      logs(
        item.id,
        `⚠️ [SUBSONIC] m3u has ${downloaded.length} entries, expected ${missingCount}. Keeping tiddl's m3u`,
      );
      return false;
    }

    fs.writeFileSync(m3uPath, buildM3u(plan, downloaded, libraryPath), "utf-8");
    logs(item.id, `✅ [SUBSONIC] m3u rebuilt with ${plan.length} tracks`);
    return true;
  } catch (e) {
    logs(
      item.id,
      `⚠️ [SUBSONIC] m3u merge failed: ${e instanceof Error ? e.message : String(e)}`,
    );
    return false;
  }
}

/** Every track already owned: no download, so write the m3u straight into the library. */
export async function writeAllExistM3u(item: ProcessingItemType): Promise<void> {
  const plan = plans.get(item.id);
  if (!plan) return;

  const cfg = getAppInstance().locals.tiddlConfig;
  const libraryPath = cfg?.download?.download_path;
  if (!cfg?.m3u?.save || !libraryPath) return;
  const allowed = cfg.m3u.allowed;
  if (allowed?.length && !allowed.includes("playlist")) return;

  const m3uFilePath = path.join(libraryPath, playlistM3uRelPath(item));

  try {
    fs.mkdirSync(path.dirname(m3uFilePath), { recursive: true });
    fs.writeFileSync(m3uFilePath, buildM3u(plan, null, libraryPath), "utf-8");
    logs(item.id, `✅ [SUBSONIC] m3u written: ${path.relative(libraryPath, m3uFilePath)} (${plan.length} tracks)`);
  } catch (e) {
    logs(item.id, `⚠️ [SUBSONIC] m3u write failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}