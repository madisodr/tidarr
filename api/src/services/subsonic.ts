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

export const normalize = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // strip accents
    .replace(/\(.*?(remaster|deluxe|version|edit|mono|stereo).*?\)/g, "")
    .replace(/\[.*?\]/g, "")
    .replace(/\s+-\s+.*(remaster|version|edit).*$/g, "")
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

const musicRoot = () =>
  process.env.SUBSONIC_MUSIC_PATH ||
  (getAppInstance().locals.tiddlConfig?.download?.download_path as
    | string
    | undefined) ||
  "/music";

/** Path reported by the server -> path inside the Tidarr container. */
function toTidarrPath(reported: string): string {
  if (path.isAbsolute(reported)) {
    const from = process.env.SUBSONIC_PATH_FROM;
    const to = process.env.SUBSONIC_PATH_TO;
    return from && to && reported.startsWith(from)
      ? to + reported.slice(from.length)
      : reported;
  }
  return path.join(musicRoot(), reported);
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

  const { searchResult3 } = await subsonic<{
    searchResult3?: { song?: SubsonicSong[] };
  }>("search3", {
    query: `${wantArtist} ${wantTitle}`,
    songCount: SEARCH_SONG_COUNT,
    artistCount: 0,
    albumCount: 0,
  });

  const sameTrack = (song: SubsonicSong) =>
    !song.isDir &&
    !!song.path &&
    normalize(song.title) === wantTitle &&
    artistNames(song).includes(wantArtist) &&
    (!opts.durationSec ||
      !song.duration ||
      Math.abs(song.duration - opts.durationSec) <= DURATION_TOLERANCE_SEC);

  const candidates = (searchResult3?.song ?? []).filter(sameTrack);
  if (!candidates.length) {
    console.log(`❌ [SUBSONIC] Not found: ${opts.artist} - ${opts.title}`);
    return null;
  }

  // The index can be ahead of (or behind) the disk: only trust a file Tidarr can see
  for (const song of candidates) {
    const file = toTidarrPath(song.path!);
    if (fs.existsSync(file)) return file;
  }
  console.log(
    `⚠️ [SUBSONIC] ${opts.artist} - ${opts.title} is indexed but its file is not visible to Tidarr (${toTidarrPath(candidates[0].path!)}). Check SUBSONIC_MUSIC_PATH. Downloading it.`,
  );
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
