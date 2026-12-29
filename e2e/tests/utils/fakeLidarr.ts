import http from "http";
import type { AddressInfo } from "net";

/**
 * Minimal stand-in for the Lidarr v1 API, covering only the three endpoints
 * Tidarr calls: /artist, /track and /trackfile.
 *
 * It runs inside the Playwright worker. The Tidarr container reaches it
 * through `host.docker.internal`.
 */
export class FakeLidarr {
  static readonly API_KEY = "test-lidarr-key";

  /** Every request path received, in order (e.g. "/api/v1/artist"). */
  readonly requests: string[] = [];
  /** When set, every request is answered with this HTTP status. */
  failWith: number | null = null;
  port = 0;

  private server: http.Server | null = null;
  private artists: { id: number; artistName: string }[] = [];
  private tracks: {
    id: number;
    artistId: number;
    title: string;
    duration: number;
    hasFile: boolean;
    trackFileId: number;
  }[] = [];
  private files: { id: number; artistId: number; path: string }[] = [];
  private nextId = 1;

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => this.handle(req, res));
    // Reuse the previous port after stop() so a restarted Lidarr is
    // reachable at the URL the Tidarr container was started with.
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.port, "0.0.0.0", resolve);
    });
    this.port = (this.server.address() as AddressInfo).port;
  }

  /** Simulates Lidarr being unreachable: connections are refused. */
  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  addArtist(artistName: string): number {
    const existing = this.artists.find((a) => a.artistName === artistName);
    if (existing) return existing.id;
    const id = this.nextId++;
    this.artists.push({ id, artistName });
    return id;
  }

  /**
   * Adds a track to Lidarr's database. With `hasFile` (default) it also
   * creates the track file Lidarr would report at `path`.
   */
  addTrack(
    artistName: string,
    opts: { title: string; path?: string; hasFile?: boolean; duration?: number },
  ): void {
    const artistId = this.addArtist(artistName);
    const hasFile = opts.hasFile ?? true;
    let trackFileId = 0;
    if (hasFile) {
      if (!opts.path) throw new Error("addTrack: a track with a file needs a path");
      trackFileId = this.nextId++;
      this.files.push({ id: trackFileId, artistId, path: opts.path });
    }
    this.tracks.push({
      id: this.nextId++,
      artistId,
      title: opts.title,
      duration: opts.duration ?? 200_000,
      hasFile,
      trackFileId,
    });
  }

  /** Requests made to one endpoint, e.g. count("/api/v1/track"). */
  count(path: string): number {
    return this.requests.filter((r) => r === path).length;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://fake-lidarr");
    this.requests.push(url.pathname);

    const send = (status: number, body?: unknown) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(body === undefined ? "" : JSON.stringify(body));
    };

    if (this.failWith) return send(this.failWith, { error: "forced failure" });
    if (req.headers["x-api-key"] !== FakeLidarr.API_KEY) {
      return send(401, { error: "Unauthorized" });
    }

    const artistId = Number(url.searchParams.get("artistId"));
    switch (url.pathname) {
      case "/api/v1/artist":
        return send(200, this.artists);
      case "/api/v1/track":
        return send(
          200,
          this.tracks
            .filter((t) => t.artistId === artistId)
            .map(({ artistId: _omit, ...track }) => track),
        );
      case "/api/v1/trackfile":
        return send(
          200,
          this.files
            .filter((f) => f.artistId === artistId)
            .map(({ artistId: _omit, ...file }) => file),
        );
      default:
        return send(404, { error: "not found" });
    }
  }
}
