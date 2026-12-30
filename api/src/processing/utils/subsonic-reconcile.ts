// api/src/processing/utils/subsonic-reconcile.ts
//
// After a playlist sync, if Subsonic now owns a track that Tidarr downloaded
// earlier, retire Tidarr's copy and point every playlist at Subsonic's file.
//
// Env:
//   SUBSONIC_RECONCILE=true          enable (default: off)
//   SUBSONIC_RECONCILE_DELETE=true   actually remove files (default: dry run, log only)
//   SUBSONIC_RECONCILE_TRASH=/path   move files here instead of deleting (keeps the tree)
import fs from "fs";
import path from "path";

import { getAppInstance } from "../../helpers/app-instance";
import { normalize } from "../../services/subsonic";
import { ProcessingItemType } from "../../types";

import { logs } from "./logs";
import {
  clearPlaylistState,
  getPlaylistM3uRel,
  getPlaylistPlan,
  OldM3uEntry,
  peekOldPlaylistEntries,
  playlistM3uRelPath,
  PlaylistPlanEntry,
  setOldPlaylistEntries,
  takeOldPlaylistEntries,
  toM3uPath,
} from "./playlist-m3u";

const enabled = () => process.env.SUBSONIC_RECONCILE === "true";
const getBasePath = () =>
  process.env.M3U_BASEPATH_FILE?.replaceAll('"', "") || ".";

const libraryOf = () =>
  getAppInstance().locals.tiddlConfig?.download?.download_path as
    | string
    | undefined;

/** The playlist's m3u inside the library: where tiddl put it, else from its template. */
function playlistM3uPath(item: ProcessingItemType, library: string): string {
  return path.join(
    library,
    getPlaylistM3uRel(item.id) ?? playlistM3uRelPath(item),
  );
}

/** m3u entry -> absolute path (entries are relative to the library root, see replacePathInM3U). */
function resolveEntry(entry: string, library: string): string {
  if (path.isAbsolute(entry) && entry.startsWith(library)) return entry;
  const base = getBasePath();
  const rel =
    entry === base || entry.startsWith(base + "/")
      ? entry.slice(base.length).replace(/^\//, "")
      : entry;
  return path.resolve(library, rel);
}

function parseM3u(content: string): OldM3uEntry[] {
  const out: OldM3uEntry[] = [];
  let extinf: string | undefined;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF:")) {
      extinf = line.slice(line.indexOf(",") + 1);
    } else if (!line.startsWith("#")) {
      out.push({ entry: line, extinf });
      extinf = undefined;
    }
  }
  return out;
}

/**
 * Call BEFORE the sync overwrites the playlist m3u: remembers which files the
 * previous run listed, so they can be retired once Subsonic owns them.
 */
export function snapshotOldPlaylist(item: ProcessingItemType): void {
  if (!enabled() || peekOldPlaylistEntries(item.id)) return;
  const library = libraryOf();
  if (!library) return;
  try {
    const file = playlistM3uPath(item, library);
    if (!fs.existsSync(file)) return;
    setOldPlaylistEntries(item.id, parseM3u(fs.readFileSync(file, "utf-8")));
  } catch (e) {
    logs(item.id, `⚠️ [RECONCILE] Could not read previous m3u: ${(e as Error).message}`);
  }
}

// "05. Title (Version)" -> "Title (Version)"
const titleFromFile = (file: string) =>
  path
    .basename(file, path.extname(file))
    .replace(/^(\d+[-.]\s*)?\d+\s*[.\-]\s*/, "");

function sameTrack(plan: PlaylistPlanEntry, old: OldM3uEntry, abs: string, library: string) {
  const wantTitle = normalize(plan.title);
  const wantArtist = normalize(plan.artist);
  if (!wantTitle || !wantArtist) return false;

  if (old.extinf) {
    // EXTINF is "Artist - Title" (ours) or whatever tiddl writes: needs both parts
    const e = normalize(old.extinf);
    if (e.includes(wantTitle) && e.includes(wantArtist)) return true;
  }
  // Fallback: the title in the file name, artist somewhere in the folder path
  if (normalize(titleFromFile(abs)) !== wantTitle) return false;
  return normalize(path.relative(library, path.dirname(abs))).includes(wantArtist);
}

function sameFile(a: string, b: string): boolean {
  if (path.resolve(a) === path.resolve(b)) return true;
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    return sa.ino === sb.ino && sa.dev === sb.dev; // hard link / same file
  } catch {
    return false;
  }
}

function retire(abs: string, library: string): void {
  const trash = process.env.SUBSONIC_RECONCILE_TRASH;
  if (!trash) return fs.unlinkSync(abs);
  const dest = path.join(trash, path.relative(library, abs));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(abs, dest);
  } catch {
    fs.copyFileSync(abs, dest); // cross-device
    fs.unlinkSync(abs);
  }
}

function pruneEmptyDirs(start: string, library: string): void {
  let dir = start;
  while (dir.startsWith(library + path.sep)) {
    try {
      fs.rmdirSync(dir); // only succeeds when empty
    } catch {
      return;
    }
    dir = path.dirname(dir);
  }
}

/** Point every other playlist that listed a retired file at Subsonic's copy. */
function retargetOtherPlaylists(
  item: ProcessingItemType,
  library: string,
  moved: Map<string, string>, // old abs -> new m3u entry
): void {
  const dir = path.dirname(playlistM3uPath(item, library));
  if (!fs.existsSync(dir)) return;
  const current = playlistM3uPath(item, library);

  for (const f of fs.readdirSync(dir, { recursive: true }) as string[]) {
    if (!/\.m3u$/i.test(f)) continue;
    const file = path.join(dir, f);
    if (file === current) continue;
    try {
      let changed = 0;
      const lines = fs.readFileSync(file, "utf-8").split(/\r?\n/).map((l) => {
        const t = l.trim();
        if (!t || t.startsWith("#")) return l;
        const next = moved.get(resolveEntry(t, library));
        if (next) changed++;
        return next ?? l;
      });
      if (changed) {
        fs.writeFileSync(file, lines.join("\n"), "utf-8");
        logs(item.id, `🔁 [RECONCILE] Retargeted ${changed} entries in ${f}`);
      }
    } catch (e) {
      logs(item.id, `⚠️ [RECONCILE] Could not update ${f}: ${(e as Error).message}`);
    }
  }
}

/**
 * Call AFTER the new playlist m3u is in the library (post move, or all-exist).
 * Always ends by clearing the item's playlist state.
 */
export async function reconcilePlaylist(item: ProcessingItemType): Promise<void> {
  const plan = getPlaylistPlan(item.id);
  const old = takeOldPlaylistEntries(item.id);
  try {
    const library = libraryOf();
    if (!enabled() || !plan || !library) return;

    const newM3u = playlistM3uPath(item, library);
    if (!old?.length) {
      logs(
        item.id,
        `ℹ️ [RECONCILE] No previous m3u found for this playlist (expected ${path.relative(library, newM3u)}): nothing to compare. Normal on the first sync.`,
      );
      return;
    }
    if (!fs.existsSync(newM3u)) {
      logs(item.id, `⚠️ [RECONCILE] The new m3u is not in the library (${newM3u}): nothing done`);
      return;
    }
    const newContent = fs.readFileSync(newM3u, "utf-8");
    const apply = process.env.SUBSONIC_RECONCILE_DELETE === "true";

    const moved = new Map<string, string>();
    let alsoOwned = 0;
    for (const o of old) {
      const abs = resolveEntry(o.entry, library);
      if (!abs.startsWith(library + path.sep) || !fs.existsSync(abs)) continue;

      const match = plan.find(
        (p) => p.existingPath && sameTrack(p, o, abs, library),
      );
      if (!match?.existingPath) continue;
      alsoOwned++;

      const subsonicAbs = path.resolve(match.existingPath);
      if (sameFile(abs, subsonicAbs)) continue; // Subsonic already owns this very file

      // Never retire anything unless Subsonic's copy is really there and the new m3u points at it
      let subsonicSize = 0;
      try { subsonicSize = fs.statSync(subsonicAbs).size; } catch { /* missing */ }
      const newEntry = toM3uPath(subsonicAbs, library);
      if (!subsonicSize || !newContent.includes(newEntry)) {
        logs(item.id, `⚠️ [RECONCILE] Keeping ${o.entry}: Subsonic copy not verifiable`);
        continue;
      }

      if (!apply) {
        logs(item.id, `🧪 [RECONCILE] Would retire ${o.entry} -> ${newEntry} (set SUBSONIC_RECONCILE_DELETE=true)`);
        continue;
      }
      try {
        retire(abs, library);
        pruneEmptyDirs(path.dirname(abs), library);
        moved.set(abs, newEntry);
        logs(item.id, `🗑️ [RECONCILE] Retired ${o.entry} -> ${newEntry}`);
      } catch (e) {
        logs(item.id, `⚠️ [RECONCILE] Could not retire ${o.entry}: ${(e as Error).message}`);
      }
    }

    logs(
      item.id,
      `🔎 [RECONCILE] ${old.length} entries in the previous m3u, ${alsoOwned} also in the Subsonic library, ${moved.size} retired`,
    );
    if (moved.size) retargetOtherPlaylists(item, library, moved);
  } finally {
    clearPlaylistState(item.id);
  }
}
