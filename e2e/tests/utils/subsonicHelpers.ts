import { expect } from "@playwright/test";

import type { FakeSubsonic } from "./fakeSubsonic";
import type { FakeTidal, FakeTidalTrack } from "./fakeTidal";

/**
 * What the Subsonic e2e fixture hands to a test: a running Tidarr instance
 * plus a way to look inside (and write to) its filesystem.
 */
export interface TidarrHandle {
  /** Base URL of the Tidarr server, e.g. http://localhost:49153 */
  url: string;
  /** Runs a shell command as the user Tidarr runs as. */
  exec(command: string): Promise<{ output: string; exitCode: number }>;
  /** Everything the Tidarr process has printed so far. */
  logs(): string;
}

export type QueueItem = {
  id: string;
  type: string;
  status: string;
  skipped?: boolean;
  errorStage?: string;
  [key: string]: unknown;
};

const sq = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

// ---------------------------------------------------------------- Tidarr API

export function tidarrApi(tidarr: TidarrHandle) {
  async function call(method: string, path: string, body?: unknown) {
    const response = await fetch(`${tidarr.url}/api${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.ok, `${method} /api${path} -> ${response.status}`).toBe(true);
    return response;
  }

  async function queue(): Promise<QueueItem[]> {
    return (await (await call("GET", "/queue/list")).json()).queue;
  }

  return {
    queue,

    /** Queue one item, as the "download" buttons do. */
    async save(item: Record<string, unknown>) {
      await call("POST", "/save", {
        item: {
          status: "queue_download",
          quality: "high",
          loading: true,
          error: false,
          ...item,
        },
      });
    },

    /** Queue a single track. */
    async saveTrack(track: FakeTidalTrack) {
      await this.save({
        id: String(track.id),
        type: "track",
        artist: track.artist,
        title: track.title,
        url: `track/${track.id}`,
      });
    },

    /** Add a playlist to the watch list (the nightly sync). */
    async watchPlaylist(id: string, title: string) {
      await call("POST", "/sync/save", {
        item: { id, title, type: "playlist", url: `playlist/${id}`, quality: "high" },
      });
    },

    /** Runs the nightly sync job now. */
    async triggerSync() {
      await call("POST", "/sync/trigger");
    },

    /** Waits until an item is finished (or failed) and returns it. */
    async waitForItem(id: string, timeoutMs = 60_000): Promise<QueueItem> {
      const deadline = Date.now() + timeoutMs;
      let last: QueueItem | undefined;
      while (Date.now() < deadline) {
        last = (await queue()).find((i) => i.id === id);
        if (last && ["finished", "error"].includes(last.status)) return last;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      throw new Error(
        `Item ${id} did not finish in ${timeoutMs}ms. Last state: ${JSON.stringify(last)}\n` +
          `--- Tidarr logs (tail) ---\n${tidarr.logs().slice(-4000)}`,
      );
    },
  };
}

// ------------------------------------------------------------ Tidarr files

export function tidarrFiles(tidarr: TidarrHandle) {
  return {
    async exists(path: string) {
      return (await tidarr.exec(`test -e ${sq(path)}`)).exitCode === 0;
    },

    async read(path: string) {
      const { output, exitCode } = await tidarr.exec(`cat ${sq(path)}`);
      expect(exitCode, `cannot read ${path}`).toBe(0);
      return output;
    },

    async write(path: string, content = "fake audio") {
      const dir = path.slice(0, path.lastIndexOf("/"));
      const encoded = Buffer.from(content).toString("base64");
      const { exitCode, output } = await tidarr.exec(
        `mkdir -p ${sq(dir)} && printf %s ${sq(encoded)} | base64 -d > ${sq(path)}`,
      );
      expect(exitCode, `cannot write ${path}: ${output}`).toBe(0);
    },

    /** Every file under a directory, sorted ([] if it does not exist). */
    async list(dir: string): Promise<string[]> {
      const { output } = await tidarr.exec(
        `test -d ${sq(dir)} && find ${sq(dir)} -type f | sort || true`,
      );
      return output.split("\n").filter(Boolean);
    },

    /** The entries of an m3u (comment lines removed). */
    async m3u(path: string): Promise<string[]> {
      return (await this.read(path))
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"));
    },

    /** Every tiddl download the fake tiddl performed. */
    async tiddlRuns(): Promise<{ url: string; kind: string; tracks: number[]; playlist_title?: string }[]> {
      if (!(await this.exists("/shared/fake-tiddl.log"))) return [];
      return (await this.read("/shared/fake-tiddl.log"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
  };
}

// ----------------------------------------------------------------- fixtures

/** Three tracks over two artists/albums, matching the fake tiddl's layout. */
export function roadTripTracks() {
  return {
    one: {
      id: 1001, artist: "Artist One", album: "Album One", year: 2020,
      trackNumber: 1, title: "Song One",
    } as FakeTidalTrack,
    two: {
      id: 1002, artist: "Artist One", album: "Album One", year: 2020,
      trackNumber: 2, title: "Song Two",
    } as FakeTidalTrack,
    three: {
      id: 1003, artist: "Artist Two", album: "Album Two", year: 2018,
      trackNumber: 1, title: "Song Three",
    } as FakeTidalTrack,
  };
}

export const ROAD_TRIP = { id: "road-trip-playlist", title: "Road Trip" };
export const ROAD_TRIP_M3U = "/music/m3u/playlist/Road Trip.m3u";

/** Where the fake tiddl puts a downloaded track (Tidarr's own copy). */
export const tidarrPath = (t: FakeTidalTrack) =>
  `/music/${t.artist}/${t.year} - ${t.album}/${String(t.trackNumber).padStart(2, "0")}. ${t.title}.flac`;

/**
 * Where the Subsonic library keeps a track (another tool filed it, with its own
 * naming), as Tidarr sees it.
 */
export const subsonicPath = (t: FakeTidalTrack) =>
  `/music/${t.artist}/${t.album} (${t.year})/${String(t.trackNumber).padStart(2, "0")} - ${t.title}.flac`;

/** The same file as the Subsonic server reports it: relative to its music folder. */
export const subsonicRelPath = (t: FakeTidalTrack) => subsonicPath(t).slice("/music/".length);

/** Creates the Road Trip playlist in the fake Tidal. */
export function seedRoadTrip(fakeTidal: FakeTidal) {
  const tracks = roadTripTracks();
  fakeTidal.addPlaylist(ROAD_TRIP.id, ROAD_TRIP.title, [tracks.one, tracks.two, tracks.three]);
  return tracks;
}

/** The Subsonic library gains songs: indexed by the server and present on disk. */
export async function subsonicGains(
  subsonic: FakeSubsonic,
  tidarr: TidarrHandle,
  tracks: FakeTidalTrack[],
) {
  for (const track of tracks) {
    subsonic.addSong({
      artist: track.artist,
      title: track.title,
      album: track.album,
      path: subsonicRelPath(track),
    });
    await tidarrFiles(tidarr).write(subsonicPath(track), `subsonic:${track.id}`);
  }
}
