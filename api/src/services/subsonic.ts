// SUBSONIC API (Navidrome, Gonic, Airsonic, ...)
// https://www.subsonic.org/pages/api.jsp
//
// Before downloading, Tidarr asks the Subsonic server whether it already has
// the track. Only the search3 endpoint is used.
//
// Env:
//   SUBSONIC_URL / SUBSONIC_USER / SUBSONIC_PASSWORD
//       Server and credentials. NAVIDROME_URL / _USER / _PASSWORD are used
//       when the SUBSONIC_* ones are not set.
//   SUBSONIC_MUSIC_PATH
//       Where the server's music folder is mounted inside Tidarr. Subsonic
//       servers report paths relative to it. Default: Tidarr's download path.
//   SUBSONIC_PATH_FROM / SUBSONIC_PATH_TO
//       Only for servers that report absolute paths (Airsonic): rewrites the
//       /from prefix to /to, for a library mounted at a different place.
//   SUBSONIC_EXCLUDE_LIBRARIES
//       Comma separated names (or ids) of server libraries to ignore, so that
//       Tidarr's own library is not mistaken for "already owned".
//       e.g. TidarrLibrary
//   SUBSONIC_LIBRARY_PATHS
//       Where each library is mounted in Tidarr, when its folder is not
//       <SUBSONIC_MUSIC_PATH>/<library name>. e.g. LidarrLibrary=/lidarr,Jp=/jp
import crypto from "crypto";
import { Express } from "express";
import fs from "fs";
import path from "path";

import { getAppInstance } from "../helpers/app-instance";
import { ProcessingItemType } from "../types";

type SubsonicSong = {
  id: string;
  title: string;
  artist?: string;
  albumArtist?: string;
  artists?: { name?: string }[]; // OpenSubsonic
  albumArtists?: { name?: string }[]; // OpenSubsonic
  album?: string;
  path?: string;
  duration?: number; // seconds
  isDir?: boolean;
};

const REQUEST_TIMEOUT_MS = 10_000;
const SEARCH_SONG_COUNT = 50;
// Tidal and the server rarely agree to the second, but a live or extended cut
// of the same title is far off
const DURATION_TOLERANCE_SEC = 15;

function credentials() {
  const url = process.env.SUBSONIC_URL || process.env.NAVIDROME_URL;
  const user = process.env.SUBSONIC_USER || process.env.NAVIDROME_USER;
  const password =
    process.env.SUBSONIC_PASSWORD || process.env.NAVIDROME_PASSWORD;
  return url && user && password
    ? { url: url.replace(/\/$/, ""), user, password }
    : null;
}

export const subsonicEnabled = () => credentials() !== null;

// Qualifiers that label an edition of a recording, not a different recording.
// Deliberately not every parenthesis: "(Live)", "(Remix)" or "(Acoustic)" are
// other recordings and must stay different.
const EDITION =
  "remaster|deluxe|version|edit|mono|stereo|bonus|explicit|clean|expanded|anniversary|album|single";

export const normalize = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // strip accents
    .replace(new RegExp(`\\([^)]*(${EDITION})[^)]*\\)`, "g"), "")
    .replace(/\[.*?\]/g, "")
    .replace(new RegExp(`\\s+-\\s+[^-]*(${EDITION})[^-]*$`), "")
    .replace(/\bfeat\.?.*$/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * One Subsonic API call. Subsonic answers HTTP 200 with status "failed" for
 * errors such as wrong credentials, so both kinds of failure throw.
 */
async function subsonic<T>(
  endpoint: string,
  params: Record<string, string | number>,
): Promise<T> {
  const cred = credentials();
  if (!cred) throw new Error("Subsonic is not configured");

  // Token authentication: the password itself never goes over the wire
  const salt = crypto.randomBytes(8).toString("hex");
  const query = new URLSearchParams({
    u: cred.user,
    t: crypto
      .createHash("md5")
      .update(cred.password + salt)
      .digest("hex"),
    s: salt,
    v: "1.16.1",
    c: "tidarr",
    f: "json",
    ...Object.fromEntries(
      Object.entries(params).map(([k, v]) => [k, String(v)]),
    ),
  });

  const res = await fetch(`${cred.url}/rest/${endpoint}?${query}`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Subsonic ${endpoint} -> HTTP ${res.status}`);

  const body = (await res.json())?.["subsonic-response"];
  if (body?.status !== "ok") {
    throw new Error(
      `Subsonic ${endpoint} -> ${body?.error?.message ?? "unexpected answer"} (code ${body?.error?.code ?? "?"})`,
    );
  }
  return body as T;
}

type MusicFolder = { id: string | number; name: string };

const list = (value?: string) =>
  (value ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

const excludedLibraries = () => list(process.env.SUBSONIC_EXCLUDE_LIBRARIES);

const isFolder = (folder: MusicFolder, wanted: string) =>
  wanted === String(folder.id) ||
  wanted.toLowerCase() === folder.name.toLowerCase();

let foldersCache: { at: number; folders: MusicFolder[] } | null = null;
async function musicFolders(): Promise<MusicFolder[]> {
  if (foldersCache && Date.now() - foldersCache.at < 5 * 60_000) {
    return foldersCache.folders;
  }
  const { musicFolders } = await subsonic<{
    musicFolders?: { musicFolder?: MusicFolder | MusicFolder[] };
  }>("getMusicFolders", {});
  const raw = musicFolders?.musicFolder ?? [];
  const folders = Array.isArray(raw) ? raw : [raw];
  foldersCache = { at: Date.now(), folders };
  return folders;
}

/** The libraries to search: all of them (null), or all but the excluded ones. */
async function librariesToSearch(): Promise<(MusicFolder | null)[]> {
  const excluded = excludedLibraries();
  if (!excluded.length) return [null];

  const all = await musicFolders();
  const unknown = excluded.filter((e) => !all.some((f) => isFolder(f, e)));
  if (unknown.length) {
    // Fail loudly rather than silently treating Tidarr's own library as owned
    throw new Error(
      `SUBSONIC_EXCLUDE_LIBRARIES: no library named ${unknown.join(", ")} (the server has: ${all.map((f) => f.name).join(", ") || "none"})`,
    );
  }
  return all.filter((f) => !excluded.some((e) => isFolder(f, e)));
}

const musicRoot = () =>
  process.env.SUBSONIC_MUSIC_PATH ||
  (getAppInstance().locals.tiddlConfig?.download?.download_path as
    | string
    | undefined) ||
  "/music";

/**
 * Path reported by the server -> where the file may be inside the Tidarr
 * container. With several libraries the server does not say which folder a
 * relative path belongs to, so the likely places are listed, best first.
 */
function toTidarrPaths(reported: string, folder: MusicFolder | null): string[] {
  if (path.isAbsolute(reported)) {
    const from = process.env.SUBSONIC_PATH_FROM;
    const to = process.env.SUBSONIC_PATH_TO;
    return [
      from && to && reported.startsWith(from)
        ? to + reported.slice(from.length)
        : reported,
    ];
  }

  const configured = list(process.env.SUBSONIC_LIBRARY_PATHS)
    .map((entry) => entry.split("="))
    .find(([name]) => folder && isFolder(folder, name.trim()));
  if (configured?.[1]) return [path.join(configured[1].trim(), reported)];

  const root = musicRoot();
  return folder
    ? [path.join(root, folder.name, reported), path.join(root, reported)]
    : [path.join(root, reported)];
}

/** Tidarr's own download folder: what it put there is not "already owned". */
function inTidarrLibrary(file: string): boolean {
  const own = getAppInstance().locals.tiddlConfig?.download?.download_path as
    | string
    | undefined;
  return !!own && file.startsWith(own.replace(/\/$/, "") + path.sep);
}

// "Artist feat. Guest", "A & B", "A, B": any of the names may be the one Tidal lists first
const splitArtists = (credit: string) =>
  credit.split(/\s*(?:,|&|;|\/|\bfeat\.?|\bft\.?|\bfeaturing\b)\s*/i);

function artistNames(song: SubsonicSong): string[] {
  const credits = [
    song.artist,
    song.albumArtist,
    ...(song.artists ?? []).map((a) => a.name),
    ...(song.albumArtists ?? []).map((a) => a.name),
  ].filter((c): c is string => !!c);
  return credits.flatMap((c) => [c, ...splitArtists(c)]).map(normalize);
}

/**
 * Returns the path (as Tidarr sees it) of a file the Subsonic server already
 * has for this track, or null when it has none.
 * Throws when the server cannot be asked (down, wrong credentials, ...), so
 * callers can tell "not in the library" from "could not check".
 */
export async function findExistingTrack(opts: {
  artist: string;
  title: string;
  durationSec?: number;
}): Promise<string | null> {
  if (!subsonicEnabled()) return null;

  const wantArtist = normalize(opts.artist);
  const wantTitle = normalize(opts.title);
  if (!wantArtist || !wantTitle) return null;

  const excluding = excludedLibraries().length > 0;
  let notVisible: string | null = null;

  for (const folder of await librariesToSearch()) {
    const { searchResult3 } = await subsonic<{
      searchResult3?: { song?: SubsonicSong[] };
    }>("search3", {
      query: `${wantArtist} ${wantTitle}`,
      songCount: SEARCH_SONG_COUNT,
      artistCount: 0,
      albumCount: 0,
      ...(folder ? { musicFolderId: folder.id } : {}),
    });

    const sameTrack = (song: SubsonicSong) =>
      !song.isDir &&
      !!song.path &&
      normalize(song.title) === wantTitle &&
      artistNames(song).includes(wantArtist) &&
      (!opts.durationSec ||
        !song.duration ||
        Math.abs(song.duration - opts.durationSec) <= DURATION_TOLERANCE_SEC);

    // The index can be ahead of (or behind) the disk: only trust a file Tidarr can see
    for (const song of (searchResult3?.song ?? []).filter(sameTrack)) {
      const places = toTidarrPaths(song.path!, folder).filter(
        // A guessed path can land in Tidarr's own folder: never count that
        (file) => !(excluding && inTidarrLibrary(file)),
      );
      
      const file = places.find((p) => fs.existsSync(p));
      if (file) return file;
      notVisible ??= places[0] ?? song.path!;
    }
  }

  if (notVisible) {
    console.log(
      `⚠️ [SUBSONIC] ${opts.artist} - ${opts.title} is indexed but its file is not visible to Tidarr (${notVisible}). Check SUBSONIC_MUSIC_PATH. Downloading it.`,
    );
  } 
  return null;
}

export async function skipIfInSubsonic(
  item: ProcessingItemType,
  app: Express,
): Promise<boolean> {
  // item.source === "lidarr": Lidarr itself asked for this download, it expects the file
  if (!subsonicEnabled() || item.type !== "track" || item.source === "lidarr") {
    return false;
  }

  let existing: string | null;
  try {
    existing = await findExistingTrack({
      artist: item.artist,
      title: item.title,
    });
  } catch (e) {
    // Never block downloads because the server is down
    console.log(
      `⚠️ [SUBSONIC] Could not check the library (${(e as Error).message}), downloading.`,
    );
    return false;
  }
  if (!existing) return false;

  console.log(`⏭️ [SUBSONIC] Already in library, skipping: ${existing}`);
  item.status = "finished";
  item.skipped = true;
  item.loading = false;
  app.locals.processingStack.actions.updateItem(item);
  return true;
}
