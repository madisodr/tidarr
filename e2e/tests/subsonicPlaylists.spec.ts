import { expect, test } from "../subsonic-isolation";

import {
  ROAD_TRIP,
  ROAD_TRIP_M3U,
  seedRoadTrip,
  subsonicGains,
  subsonicPath,
  subsonicRelPath,
  tidarrApi,
  tidarrFiles,
  tidarrPath,
} from "./utils/subsonicHelpers";

/**
 * Subsonic duplicate check for synced playlists.
 *
 * Tracks the Subsonic library already has are left out of the download
 * (Tidarr downloads a temporary playlist holding only the missing ones) and the
 * playlist m3u still lists every track, pointing at the library's file for the
 * ones it owns.
 */

test.describe.configure({ timeout: 120_000 });

/** Entries Tidarr's own download produces, in playlist order. */
const allFromTidarr = (t: ReturnType<typeof seedRoadTrip>) =>
  [t.one, t.two, t.three].map((track) => `.${tidarrPath(track).slice("/music".length)}`);

const asM3uEntry = (path: string) => `.${path.slice("/music".length)}`;

test.describe("Subsonic duplicate check: playlists", () => {
  test("Should download the whole playlist when the server cannot be reached", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    await subsonicGains(fakeSubsonic, tidarr, [tracks.one]);
    await fakeSubsonic.stop();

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

  test("Should give up after one failed request instead of asking for every track", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    await subsonicGains(fakeSubsonic, tidarr, [tracks.one]);
    fakeSubsonic.failWith = 503;

    const api = tidarrApi(tidarr);
    const files = tidarrFiles(tidarr);
    await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
    await api.triggerSync();
    const item = await api.waitForItem(ROAD_TRIP.id);

    expect(item.status).toBe("finished");
    expect(fakeSubsonic.count("search3")).toBe(1); // not one failure per track
    expect((await files.tiddlRuns())[0].tracks).toEqual([1001, 1002, 1003]);
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(allFromTidarr(tracks));
  });

  test.describe("with a wrong password", () => {
    test.use({ tidarrEnv: { SUBSONIC_PASSWORD: "not-the-right-one" } });

    test("Should download the whole playlist", async ({ tidarr, fakeTidal, fakeSubsonic }) => {
      const tracks = seedRoadTrip(fakeTidal);
      await subsonicGains(fakeSubsonic, tidarr, [tracks.one]);

      const api = tidarrApi(tidarr);
      const files = tidarrFiles(tidarr);
      await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
      await api.triggerSync();
      const item = await api.waitForItem(ROAD_TRIP.id);

      expect(item.status).toBe("finished");
      expect(fakeSubsonic.count("search3")).toBe(1);
      expect((await files.tiddlRuns())[0].tracks).toEqual([1001, 1002, 1003]);
      expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(allFromTidarr(tracks));
    });
  });

  test.describe("without Subsonic configured", () => {
    test.use({
      tidarrEnv: { SUBSONIC_URL: null, SUBSONIC_USER: null, SUBSONIC_PASSWORD: null },
    });

    test("Should download the whole playlist and never contact the server", async ({
      tidarr, fakeTidal, fakeSubsonic,
    }) => {
      const tracks = seedRoadTrip(fakeTidal);
      await subsonicGains(fakeSubsonic, tidarr, [tracks.one]);

      const api = tidarrApi(tidarr);
      const files = tidarrFiles(tidarr);
      await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
      await api.triggerSync();
      await api.waitForItem(ROAD_TRIP.id);

      expect(fakeSubsonic.requests).toEqual([]);
      expect((await files.tiddlRuns())[0].tracks).toEqual([1001, 1002, 1003]);
      expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(allFromTidarr(tracks));
    });
  });

  test("Should download the whole playlist when the server has none of the artists", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const relative = "Somebody Else/Album (2001)/01 - Song One.flac";
    fakeSubsonic.addSong({
      artist: "Somebody Else",
      title: "Song One", // same title, different artist
      path: relative,
    });
    await tidarrFiles(tidarr).write(`/music/${relative}`);

    const api = tidarrApi(tidarr);
    const files = tidarrFiles(tidarr);
    await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
    await api.triggerSync();
    const item = await api.waitForItem(ROAD_TRIP.id);

    expect(item.status).toBe("finished");
    expect(fakeSubsonic.count("search3")).toBe(3); // every track was looked up
    expect((await files.tiddlRuns())[0].tracks).toEqual([1001, 1002, 1003]);
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(allFromTidarr(tracks));
    expect(fakeTidal.created).toEqual([]);
  });

  test("Should download the whole playlist when the server has the artists but none of the songs", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const other = "Artist One/Album One (2020)/09 - Another Song.flac";
    fakeSubsonic.addSong({ artist: "Artist One", title: "Another Song", path: other });
    await tidarrFiles(tidarr).write(`/music/${other}`);
    // Indexed by the server, but the file is not where Tidarr can see it
    fakeSubsonic.addSong({
      artist: "Artist Two",
      title: "Song Three",
      path: subsonicRelPath(tracks.three),
    });

    const api = tidarrApi(tidarr);
    const files = tidarrFiles(tidarr);
    await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
    await api.triggerSync();
    const item = await api.waitForItem(ROAD_TRIP.id);

    expect(item.status).toBe("finished");
    expect((await files.tiddlRuns())[0].tracks).toEqual([1001, 1002, 1003]);
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(allFromTidarr(tracks));
    expect(fakeTidal.created).toEqual([]);
  });

  test("Should download a song when the library only has a much longer cut of it", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    // A queued track has no duration to compare, a playlist entry does (200 s here)
    const tracks = seedRoadTrip(fakeTidal);
    const relative = subsonicRelPath(tracks.two);
    fakeSubsonic.addSong({ artist: "Artist One", title: "Song Two", path: relative, duration: 410 }); // live recording
    await tidarrFiles(tidarr).write(subsonicPath(tracks.two));

    const api = tidarrApi(tidarr);
    const files = tidarrFiles(tidarr);
    await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
    await api.triggerSync();
    await api.waitForItem(ROAD_TRIP.id);

    expect((await files.tiddlRuns())[0].tracks).toEqual([1001, 1002, 1003]);
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(allFromTidarr(tracks));
  });

  test("Should only download the songs the server is missing and list all of them in the m3u", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    // The library owns the middle track
    await subsonicGains(fakeSubsonic, tidarr, [tracks.two]);
    const files = tidarrFiles(tidarr);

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
    expect(await files.read(subsonicPath(tracks.two))).toBe(`subsonic:${tracks.two.id}`);

    // The playlist still lists every track, in order, pointing at the library for song two
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual([
      asM3uEntry(tidarrPath(tracks.one)),
      asM3uEntry(subsonicPath(tracks.two)),
      asM3uEntry(tidarrPath(tracks.three)),
    ]);
  });

  test("Should leave out a song that is no longer on Tidal and still skip the ones the library has", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    await subsonicGains(fakeSubsonic, tidarr, [tracks.two]);
    fakeTidal.makeUnavailable(tracks.three.id); // withdrawn: Tidal answers 404 for it

    const api = tidarrApi(tidarr);
    const files = tidarrFiles(tidarr);
    await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
    await api.triggerSync();
    const item = await api.waitForItem(ROAD_TRIP.id);

    expect(item.status).toBe("finished");
    // Not the whole playlist: just the one song that is both missing and available
    const runs = await files.tiddlRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0].url).toMatch(/^playlist\/temp-playlist-/);
    expect(runs[0].tracks).toEqual([1001]);
    expect(await files.exists(tidarrPath(tracks.two))).toBe(false);
    expect(await files.exists(tidarrPath(tracks.three))).toBe(false);
    // The playlist lists what exists, without the withdrawn song
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual([
      asM3uEntry(tidarrPath(tracks.one)),
      asM3uEntry(subsonicPath(tracks.two)),
    ]);
    await expect.poll(() => tidarr.logs()).toContain("No longer on Tidal, leaving it out: Artist Two - Song Three");
    expect(tidarr.logs()).not.toContain("Filter failed");
    expect(fakeTidal.deleted).toContain(fakeTidal.created[0]); // temporary playlist cleaned up
  });

  test("Should retry when Tidal answers 412 and still filter the playlist", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    await subsonicGains(fakeSubsonic, tidarr, [tracks.two]);
    fakeTidal.staleEtags = 2;

    const api = tidarrApi(tidarr);
    const files = tidarrFiles(tidarr);
    await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
    await api.triggerSync();
    const item = await api.waitForItem(ROAD_TRIP.id);

    expect(item.status).toBe("finished");
    const runs = await files.tiddlRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0].tracks).toEqual([1001, 1003]);
    expect(tidarr.logs()).not.toContain("Filter failed");
  });

  test("Should still download the whole playlist when Tidal fails for a reason other than a missing song", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    await subsonicGains(fakeSubsonic, tidarr, [tracks.two]);
    fakeTidal.addFailure = 500;

    const api = tidarrApi(tidarr);
    const files = tidarrFiles(tidarr);
    await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
    await api.triggerSync();
    const item = await api.waitForItem(ROAD_TRIP.id);

    expect(item.status).toBe("finished");
    const runs = await files.tiddlRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0].url).toBe(`playlist/${ROAD_TRIP.id}`);
    expect(tidarr.logs()).toContain("Filter failed");
  });

  test("Should not download anything when the only missing songs are gone from Tidal", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    await subsonicGains(fakeSubsonic, tidarr, [tracks.two]);
    fakeTidal.makeUnavailable(tracks.one.id, tracks.three.id);

    const api = tidarrApi(tidarr);
    const files = tidarrFiles(tidarr);
    await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
    await api.triggerSync();
    const item = await api.waitForItem(ROAD_TRIP.id);

    expect(item.status).toBe("finished");
    expect(item.skipped).toBe(true);
    expect(await files.tiddlRuns()).toEqual([]);
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual([asM3uEntry(subsonicPath(tracks.two))]);
    expect(fakeTidal.deleted).toContain(fakeTidal.created[0]); // the empty temporary playlist is removed
  });

  test("Should not download anything when the server has every song", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const files = tidarrFiles(tidarr);
    await subsonicGains(fakeSubsonic, tidarr, [tracks.one, tracks.two, tracks.three]);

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

    // The playlist is still written, entirely pointing at the library's files
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(
      [tracks.one, tracks.two, tracks.three].map((t) => asM3uEntry(subsonicPath(t))),
    );
  });

  test.describe("with an absolute M3U_BASEPATH_FILE", () => {
    test.use({ tidarrEnv: { M3U_BASEPATH_FILE: "/data/library" } });

    test("Should write m3u entries with that base path for Tidarr and library files alike", async ({
      tidarr, fakeTidal, fakeSubsonic,
    }) => {
      const tracks = seedRoadTrip(fakeTidal);
      await subsonicGains(fakeSubsonic, tidarr, [tracks.two]);

      const api = tidarrApi(tidarr);
      await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
      await api.triggerSync();
      await api.waitForItem(ROAD_TRIP.id);

      expect(await tidarrFiles(tidarr).m3u(ROAD_TRIP_M3U)).toEqual([
        `/data/library${tidarrPath(tracks.one).slice("/music".length)}`,
        `/data/library${subsonicPath(tracks.two).slice("/music".length)}`,
        `/data/library${tidarrPath(tracks.three).slice("/music".length)}`,
      ]);
    });
  });
});
