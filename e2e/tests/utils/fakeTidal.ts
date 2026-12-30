import http from "http";
import type { AddressInfo } from "net";

export type FakeTidalTrack = {
  id: number;
  artist: string;
  album: string;
  year: number;
  trackNumber: number;
  title: string;
  version?: string;
  duration?: number; // seconds
};

type FakePlaylist = {
  id: string;
  title: string;
  trackIds: number[];
  temporary: boolean;
};

/**
 * Stand-in for the parts of the Tidal API the Tidarr backend and the fake
 * `tiddl` use: playlist and track lookups, plus the playlist create / add /
 * delete calls behind Tidarr's temporary "only the missing tracks" playlists.
 *
 * The same server answers for TIDAL_API_URL and TIDAL_OPENAPI_URL.
 */
export class FakeTidal {
  port = 0;
  /** Temporary playlists Tidarr created, in order. */
  readonly created: string[] = [];
  /** Playlists Tidarr deleted, in order. */
  readonly deleted: string[] = [];

  private server: http.Server | null = null;
  private tracks = new Map<number, FakeTidalTrack>();
  private playlists = new Map<string, FakePlaylist>();
  private removed = new Set<string>(); // deleted, but kept for inspection
  private nextTemp = 1;

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => this.handle(req, res, Buffer.concat(chunks).toString()));
    });
    await new Promise<void>((resolve) =>
      this.server!.listen(0, "0.0.0.0", resolve),
    );
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  addTrack(track: FakeTidalTrack): FakeTidalTrack {
    this.tracks.set(track.id, track);
    return track;
  }

  addPlaylist(id: string, title: string, tracks: FakeTidalTrack[]): void {
    tracks.forEach((t) => this.addTrack(t));
    this.playlists.set(id, {
      id,
      title,
      trackIds: tracks.map((t) => t.id),
      temporary: false,
    });
  }

  /** The temporary playlist Tidarr created (even once deleted): its title and track ids. */
  /** Tracks Tidal no longer has: they cannot be added to a playlist (404). */
  readonly unavailable = new Set<number>();
  /** Make every add-to-playlist call fail with this status (e.g. 500). */
  addFailure: number | undefined;
  /** Reject this many add calls with 412 (stale ETag) before accepting. */
  staleEtags = 0;
  makeUnavailable(...ids: number[]) {
    ids.forEach((id) => this.unavailable.add(id));
  }

  temporaryPlaylist(): { id: string; title: string; trackIds: number[] } | undefined {
    const id = this.created[0];
    const playlist = id ? this.playlists.get(id) : undefined;
    return playlist && { id, title: playlist.title, trackIds: playlist.trackIds };
  }

  private trackJson(t: FakeTidalTrack) {
    return {
      id: t.id,
      title: t.title,
      version: t.version ?? null,
      duration: t.duration ?? 200,
      trackNumber: t.trackNumber,
      volumeNumber: 1,
      artist: { id: 1, name: t.artist },
      artists: [{ id: 1, name: t.artist, type: "MAIN" }],
      album: {
        id: t.id * 10,
        title: t.album,
        releaseDate: `${t.year}-01-01`,
      },
    };
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse, body: string) {
    const url = new URL(req.url ?? "/", "http://fake-tidal");
    const parts = url.pathname.split("/").filter(Boolean); // e.g. ["v1","playlists","id","items"]
    const json = (status: number, payload?: unknown, headers: Record<string, string> = {}) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      res.end(payload === undefined ? "" : JSON.stringify(payload));
    };

    // POST /v2/playlists  (openapi): create a temporary playlist
    if (req.method === "POST" && url.pathname === "/v2/playlists") {
      const name = JSON.parse(body)?.data?.attributes?.name ?? "Untitled";
      const id = `temp-playlist-${this.nextTemp++}`;
      this.playlists.set(id, { id, title: name, trackIds: [], temporary: true });
      this.created.push(id);
      return json(201, { data: { id, type: "playlists" } });
    }

    if (parts[0] === "v1" && parts[1] === "tracks" && parts[2]) {
      const track = this.tracks.get(Number(parts[2]));
      return track ? json(200, this.trackJson(track)) : json(404, { error: "no track" });
    }

    if (parts[0] === "v1" && parts[1] === "playlists" && parts[2]) {
      const playlist = this.playlists.get(parts[2]);
      if (!playlist || this.removed.has(playlist.id)) {
        return json(404, { error: "no playlist" });
      }

      if (parts[3] === "items") {
        if (req.method === "POST") {
          const ids = (new URLSearchParams(body).get("trackIds") ?? "")
            .split(",")
            .filter(Boolean)
            .map(Number);
          if (this.staleEtags > 0) {
            this.staleEtags--;
            return json(412, { status: 412 });
          }
          if (this.addFailure) return json(this.addFailure, { status: this.addFailure });
          // onArtifactNotFound=FAIL: one withdrawn track rejects the whole batch
          if (ids.some((id) => this.unavailable.has(id))) {
            return json(404, { status: 404, userMessage: "Track not found" });
          }
          playlist.trackIds.push(...ids);
          return json(200, { lastUpdated: Date.now(), addedItemIds: ids });
        }
        const limit = Number(url.searchParams.get("limit") ?? 100);
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const items = playlist.trackIds
          .map((id) => this.tracks.get(id)!)
          .map((t) => ({ type: "track", item: this.trackJson(t) }));
        return json(200, {
          limit,
          offset,
          totalNumberOfItems: items.length,
          items: items.slice(offset, offset + limit),
        });
      }

      if (req.method === "DELETE") {
        this.deleted.push(playlist.id);
        this.removed.add(playlist.id);
        return json(200, {});
      }
      return json(
        200,
        { uuid: playlist.id, title: playlist.title, numberOfTracks: playlist.trackIds.length },
        { ETag: '"fake-etag"' },
      );
    }

    return json(404, { error: `unhandled ${req.method} ${url.pathname}` });
  }
}
