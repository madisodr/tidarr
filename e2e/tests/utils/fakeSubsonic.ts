import crypto from "crypto";
import http from "http";
import type { AddressInfo } from "net";

export type FakeSubsonicSong = {
  id: string;
  title: string;
  artist: string;
  albumArtist?: string;
  /** OpenSubsonic: every credited artist. */
  artists?: { name: string }[];
  album: string;
  /** Relative to the server's music folder, like Navidrome reports it. */
  path: string;
  /** Seconds. */
  duration: number;
  isDir: false;
  suffix: string;
  /** Id of the library (music folder) the song belongs to, if any. */
  libraryId?: string;
};

/**
 * Minimal stand-in for a Subsonic server (Navidrome and friends), covering
 * what Tidarr calls: search3 for the duplicate check, startScan after a download.
 *
 * Like the real thing it answers HTTP 200 with `status: "failed"` for errors
 * such as wrong credentials.
 *
 * It runs inside the Playwright worker. The Tidarr container reaches it
 * through `host.docker.internal`.
 */
export class FakeSubsonic {
  static readonly USER = "tidarr";
  static readonly PASSWORD = "sesame";

  /** Every request received, in order. */
  readonly requests: { endpoint: string; params: Record<string, string> }[] = [];
  /** When set, every request is answered with this HTTP status. */
  failWith: number | null = null;
  port = 0;

  private server: http.Server | null = null;
  private songs: FakeSubsonicSong[] = [];
  private libraries: { id: string; name: string }[] = [];
  private nextId = 1;

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => this.handle(req, res));
    // Reuse the previous port after stop() so a restarted server is
    // reachable at the URL the Tidarr container was started with.
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.port, "0.0.0.0", resolve);
    });
    this.port = (this.server.address() as AddressInfo).port;
  }

  /** Simulates the server being unreachable: connections are refused. */
  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Declares a library (music folder), as listed by getMusicFolders. */
  addLibrary(id: string, name: string): void {
    this.libraries.push({ id, name });
  }

  /** Adds a song to the server's index. `path` is relative to its music folder. */
  addSong(opts: {
    artist: string;
    title: string;
    path: string;
    album?: string;
    albumArtist?: string;
    artists?: string[];
    duration?: number;
    /** Name of a library declared with addLibrary. */
    library?: string;
  }): void {
    this.songs.push({
      id: `song-${this.nextId++}`,
      title: opts.title,
      artist: opts.artist,
      albumArtist: opts.albumArtist,
      artists: opts.artists?.map((name) => ({ name })),
      album: opts.album ?? "Some Album",
      path: opts.path,
      duration: opts.duration ?? 200,
      isDir: false,
      suffix: "flac",
      libraryId: opts.library
        ? this.libraries.find((l) => l.name === opts.library)?.id
        : undefined,
    });
  }

  /** Requests made to one endpoint, e.g. count("search3"). */
  count(endpoint: string): number {
    return this.requests.filter((r) => r.endpoint === endpoint).length;
  }

  private authenticated(params: Record<string, string>): boolean {
    if (params.u !== FakeSubsonic.USER) return false;
    if (params.t && params.s) {
      const expected = crypto
        .createHash("md5")
        .update(FakeSubsonic.PASSWORD + params.s)
        .digest("hex");
      return params.t === expected;
    }
    if (params.p) {
      const password = params.p.startsWith("enc:")
        ? Buffer.from(params.p.slice(4), "hex").toString()
        : params.p;
      return password === FakeSubsonic.PASSWORD;
    }
    return false;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://fake-subsonic");
    const params = Object.fromEntries(url.searchParams);
    const endpoint = url.pathname.replace(/^\/rest\//, "").replace(/\.view$/, "");
    this.requests.push({ endpoint, params });

    const send = (status: number, body?: unknown) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    const ok = (extra: object = {}) =>
      send(200, { "subsonic-response": { status: "ok", version: "1.16.1", ...extra } });

    if (this.failWith) return send(this.failWith, { error: "forced failure" });

    if (!this.authenticated(params)) {
      return send(200, {
        "subsonic-response": {
          status: "failed",
          version: "1.16.1",
          error: { code: 40, message: "Wrong username or password" },
        },
      });
    }

    switch (endpoint) {
      case "ping":
        return ok();
      case "startScan":
        return ok({ scanStatus: { scanning: true, count: 0 } });
      case "getMusicFolders":
        return ok({ musicFolders: { musicFolder: this.libraries } });
      case "search3":
        return ok({ searchResult3: this.search(params) });
      default:
        return send(200, {
          "subsonic-response": {
            status: "failed",
            version: "1.16.1",
            error: { code: 70, message: "not found" },
          },
        });
    }
  }

  /** Every word of the query must appear in the song's artist, title or album. */
  private search(params: Record<string, string>) {
    const fold = (s: string) =>
      s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const words = fold(params.query ?? "").split(/\s+/).filter(Boolean);
    const count = Number(params.songCount ?? 20);
    const offset = Number(params.songOffset ?? 0);

    const hits = this.songs.filter((s) => {
      if (params.musicFolderId && s.libraryId !== params.musicFolderId) return false;
      const text = fold(`${s.artist} ${s.albumArtist ?? ""} ${s.title} ${s.album}`);
      return words.every((w) => text.includes(w));
    });
    // Like Navidrome, the key is missing when there is nothing to list
    return hits.length
      ? { song: hits.slice(offset, offset + count).map(({ libraryId: _omit, ...song }) => song) }
      : {};
  }
}
