// LIDARR API
// https://lidarr.audio/docs/api/

import { Express } from "express";
import { ProcessingItemType } from "../types";

type LidarrArtist = { id: number; artistName: string };
type LidarrTrack = {
  id: number;
  title: string;
  duration: number;
  hasFile: boolean;
  trackFileId: number;
};
type LidarrTrackFile = { id: number; path: string };

const LIDARR_URL = process.env.LIDARR_URL; // e.g. http://lidarr:8686
const LIDARR_API_KEY = process.env.LIDARR_API_KEY;

// In case Lidarr and Tidarr mount your music library at different paths
const LIDARR_MUSIC_PATH = process.env.LIDARR_PATH_FROM; // e.g. /music
const TIDARR_MUSIC_PATH = process.env.LIDARR_PATH_TO; // e.g. /music

export const lidarrEnabled = () => !!LIDARR_URL && !!LIDARR_API_KEY;

async function lidarr<T>(path: string): Promise<T> {
  const res = await fetch(`${LIDARR_URL}/api/v1${path}`, {
    headers: { "X-Api-Key": LIDARR_API_KEY! },
  });

  if (!res.ok) throw new Error(`Lidarr ${path} -> ${res.status}`);

  return res.json() as Promise<T>;
}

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

// How long answers from Lidarr are reused. LIDARR_CACHE_TTL_MS overrides both
// (0 = always ask Lidarr again, which the e2e tests rely on).
const cacheTtl = (fallbackMs: number) => {
  const configured = process.env.LIDARR_CACHE_TTL_MS;
  return configured !== undefined && !isNaN(Number(configured))
    ? Number(configured)
    : fallbackMs;
};

let artistCache: { at: number; data: LidarrArtist[] } | null = null;
async function getArtists() {
  if (!artistCache || Date.now() - artistCache.at >= cacheTtl(5 * 60_000)) {
    artistCache = { at: Date.now(), data: await lidarr<LidarrArtist[]>("/artist") };
  }
  return artistCache.data;
}

// cache calls to lidarr
const artistDataCache = new Map<number, { at: number; tracks: LidarrTrack[]; files: LidarrTrackFile[] }>();
async function getArtistData(artistId: number) {
  const hit = artistDataCache.get(artistId);
  if (hit && Date.now() - hit.at < cacheTtl(60_000)) return hit;

  const [tracks, files] = await Promise.all([lidarr<LidarrTrack[]>(`/track?artistId=${artistId}`), lidarr<LidarrTrackFile[]>(`/trackfile?artistId=${artistId}`)]);
  const entry = { at: Date.now(), tracks, files };
  artistDataCache.set(artistId, entry);
  return entry;
}

function mapPath(p: string) {
  return LIDARR_MUSIC_PATH && TIDARR_MUSIC_PATH && p.startsWith(LIDARR_MUSIC_PATH) ? TIDARR_MUSIC_PATH + p.slice(LIDARR_MUSIC_PATH.length) : p;
}

export async function findExistingTrack(opts: { artist: string; title: string; durationSec?: number }): Promise<string | null> {
  if (!lidarrEnabled()) {
      console.log(`❌ [LIDARR] lidarr not connected, falling back to download.`)
      return null;
  }
  
  try {
    const wantArtist = normalize(opts.artist);
    const artist = (await getArtists()).find((a) => normalize(a.artistName) === wantArtist);
    if (!artist) {
      console.log(`❌ [LIDARR] Artist lookup failed.`)
      return null;
    }

    const wantTitle = normalize(opts.title);
    const artistData = await getArtistData(artist.id);
    const tracks = artistData.tracks;

    const match = tracks.find((t) => t.hasFile && normalize(t.title) === wantTitle);
    if (!match) {
      console.log(`❌ [LIDARR] song title lookup failed.`)
      return null;
    }

    const files = artistData.files;
    const file = files.find((f) => f.id === match.trackFileId);
    return file ? mapPath(file.path) : null;
  } catch (e) {
    return null; // never block downloads because Lidarr is down
  }
}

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

  console.log(`⏭️ [LIDARR] Already in library, skipping: ${existing}`);
  item.status = "finished";
  item.skipped = true;
  item.loading = false;
  app.locals.processingStack.actions.updateItem(item);
  return true;
}