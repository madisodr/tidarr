import { expect, test } from "../lidarr-isolation";

import {
  lidarrPath,
  ROAD_TRIP,
  ROAD_TRIP_M3U,
  seedRoadTrip,
  tidarrApi,
  tidarrFiles,
  tidarrPath,
} from "./utils/lidarrHelpers";

/**
 * Lidarr duplicate check for synced playlists.
 *
 * Tracks Lidarr already has are left out of the download (Tidarr downloads a
 * temporary playlist holding only the missing ones) and the playlist m3u still
 * lists every track, pointing at Lidarr's file for the ones it owns.
 */

test.describe.configure({ timeout: 120_000 });

/** Entries Tidarr's own download produces, in playlist order. */
const allFromTidarr = (t: ReturnType<typeof seedRoadTrip>) =>
  [t.one, t.two, t.three].map((track) => `.${tidarrPath(track).slice("/music".length)}`);

const asM3uEntry = (path: string) => `.${path.slice("/music".length)}`;

test.describe("Lidarr duplicate check: playlists", () => {
  test("Should download the whole playlist when Lidarr cannot be reached", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    fakeLidarr.addTrack("Artist One", { title: "Song One", path: lidarrPath(tracks.one) });
    await fakeLidarr.stop();

    const api = tidarrApi(tidarr);
    const files = tidarrFiles(tidarr);
    await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
    await api.triggerSync();
    const item = await api.waitForItem(ROAD_TRIP.id);

    expect(item.status).toBe("finished");
    expect(await files.tiddlRuns()).toEqual([
      expect.objectContaining({ url: `playlist/${ROAD_TRIP.id}`, tracks: [1001, 1002, 1003] }),
    ]);
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(allFromTidarr(tracks));
    expect(fakeTidal.created).toEqual([]); // no temporary playlist needed
  });

  test("Should download the whole playlist when Lidarr answers with a server error", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    fakeLidarr.addTrack("Artist One", { title: "Song One", path: lidarrPath(tracks.one) });
    fakeLidarr.failWith = 503;

    const api = tidarrApi(tidarr);
    const files = tidarrFiles(tidarr);
    await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
    await api.triggerSync();
    const item = await api.waitForItem(ROAD_TRIP.id);

    expect(item.status).toBe("finished");
    expect((await files.tiddlRuns())[0].tracks).toEqual([1001, 1002, 1003]);
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(allFromTidarr(tracks));
  });

  test.describe("without Lidarr configured", () => {
    test.use({ tidarrEnv: { LIDARR_URL: null, LIDARR_API_KEY: null } });

    test("Should download the whole playlist and never contact Lidarr", async ({
      tidarr, fakeTidal, fakeLidarr,
    }) => {
      const tracks = seedRoadTrip(fakeTidal);
      fakeLidarr.addTrack("Artist One", { title: "Song One", path: lidarrPath(tracks.one) });

      const api = tidarrApi(tidarr);
      const files = tidarrFiles(tidarr);
      await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
      await api.triggerSync();
      await api.waitForItem(ROAD_TRIP.id);

      expect(fakeLidarr.requests).toEqual([]);
      expect((await files.tiddlRuns())[0].tracks).toEqual([1001, 1002, 1003]);
      expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(allFromTidarr(tracks));
    });
  });

  test("Should download the whole playlist when Lidarr has none of the artists", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    fakeLidarr.addTrack("Somebody Else", {
      title: "Song One", // same title, different artist
      path: "/music/Somebody Else/Album (2001)/01 - Song One.flac",
    });

    const api = tidarrApi(tidarr);
    const files = tidarrFiles(tidarr);
    await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
    await api.triggerSync();
    const item = await api.waitForItem(ROAD_TRIP.id);

    expect(item.status).toBe("finished");
    expect(fakeLidarr.count("/api/v1/track")).toBe(0);
    expect((await files.tiddlRuns())[0].tracks).toEqual([1001, 1002, 1003]);
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(allFromTidarr(tracks));
    expect(fakeTidal.created).toEqual([]);
  });

  test("Should download the whole playlist when Lidarr has the artists but none of the songs", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    fakeLidarr.addTrack("Artist One", {
      title: "Another Song",
      path: "/music/Artist One/Album One (2020)/09 - Another Song.flac",
    });
    // Listed by Lidarr but not downloaded (no file)
    fakeLidarr.addTrack("Artist Two", { title: "Song Three", hasFile: false });

    const api = tidarrApi(tidarr);
    const files = tidarrFiles(tidarr);
    await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
    await api.triggerSync();
    const item = await api.waitForItem(ROAD_TRIP.id);

    expect(item.status).toBe("finished");
    expect(fakeLidarr.count("/api/v1/track")).toBeGreaterThan(0);
    expect((await files.tiddlRuns())[0].tracks).toEqual([1001, 1002, 1003]);
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(allFromTidarr(tracks));
    expect(fakeTidal.created).toEqual([]);
  });

  test("Should only download the songs Lidarr is missing and list all of them in the m3u", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    // Lidarr owns the middle track
    fakeLidarr.addTrack("Artist One", { title: "Song Two", path: lidarrPath(tracks.two) });
    const files = tidarrFiles(tidarr);
    await files.write(lidarrPath(tracks.two), "lidarr's copy");

    const api = tidarrApi(tidarr);
    await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
    await api.triggerSync();
    const item = await api.waitForItem(ROAD_TRIP.id);

    expect(item.status).toBe("finished");
    expect(item.skipped).toBeFalsy();

    // Tidarr downloaded a temporary playlist with only the missing tracks
    const runs = await files.tiddlRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0].url).toMatch(/^playlist\/temp-playlist-/);
    expect(runs[0].tracks).toEqual([1001, 1003]);
    expect(fakeTidal.temporaryPlaylist()).toEqual({
      id: fakeTidal.created[0],
      title: ROAD_TRIP.title, // same name, so the m3u and folders are named as usual
      trackIds: [1001, 1003],
    });
    expect(fakeTidal.deleted).toContain(fakeTidal.created[0]); // cleaned up afterwards

    // Only the missing songs were copied into the library
    expect(await files.exists(tidarrPath(tracks.one))).toBe(true);
    expect(await files.exists(tidarrPath(tracks.three))).toBe(true);
    expect(await files.exists(tidarrPath(tracks.two))).toBe(false);
    expect(await files.read(lidarrPath(tracks.two))).toBe("lidarr's copy");

    // The playlist still lists every track, in order, pointing at Lidarr for song two
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual([
      asM3uEntry(tidarrPath(tracks.one)),
      asM3uEntry(lidarrPath(tracks.two)),
      asM3uEntry(tidarrPath(tracks.three)),
    ]);
  });

  test("Should not download anything when Lidarr has every song", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const files = tidarrFiles(tidarr);
    for (const track of [tracks.one, tracks.two, tracks.three]) {
      fakeLidarr.addTrack(track.artist, { title: track.title, path: lidarrPath(track) });
      await files.write(lidarrPath(track));
    }

    const api = tidarrApi(tidarr);
    await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
    await api.triggerSync();
    const item = await api.waitForItem(ROAD_TRIP.id);

    expect(item.status).toBe("finished");
    expect(item.skipped).toBe(true);
    expect(await files.tiddlRuns()).toEqual([]);
    expect(fakeTidal.created).toEqual([]);
    for (const track of [tracks.one, tracks.two, tracks.three]) {
      expect(await files.exists(tidarrPath(track))).toBe(false);
    }

    // The playlist is still written, entirely pointing at Lidarr's files
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(
      [tracks.one, tracks.two, tracks.three].map((t) => asM3uEntry(lidarrPath(t))),
    );
  });

  test.describe("with an absolute M3U_BASEPATH_FILE", () => {
    test.use({ tidarrEnv: { M3U_BASEPATH_FILE: "/data/library" } });

    test("Should write m3u entries with that base path for Tidarr and Lidarr files alike", async ({
      tidarr, fakeTidal, fakeLidarr,
    }) => {
      const tracks = seedRoadTrip(fakeTidal);
      fakeLidarr.addTrack("Artist One", { title: "Song Two", path: lidarrPath(tracks.two) });
      await tidarrFiles(tidarr).write(lidarrPath(tracks.two));

      const api = tidarrApi(tidarr);
      await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
      await api.triggerSync();
      await api.waitForItem(ROAD_TRIP.id);

      expect(await tidarrFiles(tidarr).m3u(ROAD_TRIP_M3U)).toEqual([
        `/data/library${tidarrPath(tracks.one).slice("/music".length)}`,
        `/data/library${lidarrPath(tracks.two).slice("/music".length)}`,
        `/data/library${tidarrPath(tracks.three).slice("/music".length)}`,
      ]);
    });
  });
});
