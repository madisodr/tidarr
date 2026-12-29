import type { FakeSubsonic } from "./utils/fakeSubsonic";

import { expect, test } from "../subsonic-isolation";

import {
  ROAD_TRIP,
  ROAD_TRIP_M3U,
  seedRoadTrip,
  subsonicRelPath,
  tidarrApi,
  tidarrFiles,
  tidarrPath,
  type TidarrHandle,
} from "./utils/subsonicHelpers";

/**
 * Several libraries on the Subsonic server, one of them Tidarr's own.
 *
 *   TidarrLibrary    Tidarr downloads here (/music in the container)
 *   LidarrLibrary    filled by something else   (/shared/libs/LidarrLibrary)
 *   JapaneseLibrary  filled by something else   (/shared/libs/JapaneseLibrary)
 *
 * The server sees all three, so it also lists what Tidarr itself downloaded.
 * SUBSONIC_EXCLUDE_LIBRARIES keeps that out of the duplicate check: only the
 * other libraries count as "already owned".
 */

test.describe.configure({ timeout: 120_000 });

// A nested test.use() replaces tidarrEnv instead of adding to it: nested groups spread this
const LIBRARIES_ENV = {
  SUBSONIC_EXCLUDE_LIBRARIES: "TidarrLibrary",
  SUBSONIC_MUSIC_PATH: "/shared/libs", // libraries are <this>/<library name>
};

test.use({ tidarrEnv: LIBRARIES_ENV });

const KARMA = {
  id: 5001,
  artist: "Radiohead",
  album: "OK Computer",
  year: 1997,
  trackNumber: 6,
  title: "Karma Police",
};

/** Declares the three libraries (ids 1, 2, 3). */
function setUpLibraries(server: FakeSubsonic) {
  server.addLibrary("1", "TidarrLibrary");
  server.addLibrary("2", "LidarrLibrary");
  server.addLibrary("3", "JapaneseLibrary");
}

const inLibrary = (library: string, track: typeof KARMA) =>
  `/shared/libs/${library}/${subsonicRelPath(track)}`;

/** Which libraries the duplicate check searched, in order. */
const searchedLibraries = (server: FakeSubsonic) =>
  server.requests
    .filter((r) => r.endpoint === "search3")
    .map((r) => r.params.musicFolderId);

/** What the server lists for Tidarr's own download: its path inside TidarrLibrary. */
const tidarrsOwnCopy = (track: Parameters<typeof tidarrPath>[0]) =>
  tidarrPath(track).slice("/music/".length);

test.describe("Subsonic duplicate check: Tidarr's own library is excluded", () => {
  test("Should not count a song that only exists in Tidarr's own library", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    setUpLibraries(fakeSubsonic);
    fakeTidal.addTrack(KARMA);
    // Tidarr downloaded it earlier and the server indexed it
    fakeSubsonic.addSong({
      artist: KARMA.artist,
      title: KARMA.title,
      library: "TidarrLibrary",
      path: tidarrsOwnCopy(KARMA),
    });
    const files = tidarrFiles(tidarr);
    await files.write(tidarrPath(KARMA), "downloaded by Tidarr earlier");

    const api = tidarrApi(tidarr);
    await api.saveTrack(KARMA);
    const item = await api.waitForItem(String(KARMA.id));

    expect(item.skipped).toBeFalsy();
    expect((await files.tiddlRuns()).map((r) => r.tracks)).toEqual([[KARMA.id]]);
    // Only the other two libraries were searched, never Tidarr's
    expect(searchedLibraries(fakeSubsonic)).toEqual(["2", "3"]);
  });

  test("Should skip the download when another library has the song", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    setUpLibraries(fakeSubsonic);
    fakeTidal.addTrack(KARMA);
    fakeSubsonic.addSong({
      artist: KARMA.artist,
      title: KARMA.title,
      library: "LidarrLibrary",
      path: subsonicRelPath(KARMA),
    });
    const files = tidarrFiles(tidarr);
    await files.write(inLibrary("LidarrLibrary", KARMA), "lidarr's copy");

    const api = tidarrApi(tidarr);
    await api.saveTrack(KARMA);
    const item = await api.waitForItem(String(KARMA.id));

    expect(item.skipped).toBe(true);
    expect(await files.tiddlRuns()).toEqual([]);
    expect(searchedLibraries(fakeSubsonic)).toEqual(["2"]); // stopped at the first match
    await expect
      .poll(() => tidarr.logs())
      .toContain(`Already in library, skipping: ${inLibrary("LidarrLibrary", KARMA)}`);
  });

  test("Should keep looking in the remaining libraries", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    setUpLibraries(fakeSubsonic);
    const song = {
      id: 5010, artist: "Utada Hikaru", album: "First Love", year: 1999,
      trackNumber: 2, title: "Automatic",
    };
    fakeTidal.addTrack(song);
    fakeSubsonic.addSong({
      artist: song.artist,
      title: song.title,
      library: "JapaneseLibrary",
      path: subsonicRelPath(song),
    });
    await tidarrFiles(tidarr).write(inLibrary("JapaneseLibrary", song));

    const api = tidarrApi(tidarr);
    await api.saveTrack(song);
    const item = await api.waitForItem(String(song.id));

    expect(item.skipped).toBe(true);
    expect(searchedLibraries(fakeSubsonic)).toEqual(["2", "3"]);
  });

  test.describe("when the music root is Tidarr's own folder", () => {
    test.use({ tidarrEnv: { ...LIBRARIES_ENV, SUBSONIC_MUSIC_PATH: "/music" } });

    test("Should not count a guessed path that lands in Tidarr's own folder", async ({
      tidarr, fakeTidal, fakeSubsonic,
    }) => {
      setUpLibraries(fakeSubsonic);
      fakeTidal.addTrack(KARMA);
      // LidarrLibrary lists this relative path. Under /music it is the very file
      // Tidarr downloaded, but /music/LidarrLibrary/<path> does not exist
      fakeSubsonic.addSong({
        artist: KARMA.artist,
        title: KARMA.title,
        library: "LidarrLibrary",
        path: tidarrsOwnCopy(KARMA),
      });
      const files = tidarrFiles(tidarr);
      await files.write(tidarrPath(KARMA), "downloaded by Tidarr earlier");

      const api = tidarrApi(tidarr);
      await api.saveTrack(KARMA);
      const item = await api.waitForItem(String(KARMA.id));

      expect(item.skipped).toBeFalsy();
      expect((await files.tiddlRuns()).map((r) => r.tracks)).toEqual([[KARMA.id]]);
    });
  });

  test.describe("when the library is given by its id", () => {
    test.use({ tidarrEnv: { ...LIBRARIES_ENV, SUBSONIC_EXCLUDE_LIBRARIES: "1" } });

    test("Should exclude it just the same", async ({ tidarr, fakeTidal, fakeSubsonic }) => {
      setUpLibraries(fakeSubsonic);
      fakeTidal.addTrack(KARMA);

      const api = tidarrApi(tidarr);
      await api.saveTrack(KARMA);
      await api.waitForItem(String(KARMA.id));

      expect(searchedLibraries(fakeSubsonic)).toEqual(["2", "3"]);
    });
  });

  test.describe("when the library name is mistyped", () => {
    test.use({ tidarrEnv: { ...LIBRARIES_ENV, SUBSONIC_EXCLUDE_LIBRARIES: "TidarLibrary" } });

    test("Should download and say why, rather than searching Tidarr's own library", async ({
      tidarr, fakeTidal, fakeSubsonic,
    }) => {
      setUpLibraries(fakeSubsonic);
      fakeTidal.addTrack(KARMA);
      fakeSubsonic.addSong({
        artist: KARMA.artist,
        title: KARMA.title,
        library: "TidarrLibrary",
        path: tidarrsOwnCopy(KARMA),
      });
      await tidarrFiles(tidarr).write(tidarrPath(KARMA));

      const api = tidarrApi(tidarr);
      await api.saveTrack(KARMA);
      const item = await api.waitForItem(String(KARMA.id));

      expect(item.skipped).toBeFalsy();
      expect(fakeSubsonic.count("search3")).toBe(0);
      await expect.poll(() => tidarr.logs()).toContain("no library named TidarLibrary");
      await expect.poll(() => tidarr.logs()).toContain("the server has: TidarrLibrary, LidarrLibrary, JapaneseLibrary");
    });
  });

  test.describe("with each library mounted at its own place", () => {
    test.use({
      tidarrEnv: {
        ...LIBRARIES_ENV,
        SUBSONIC_MUSIC_PATH: null, // not needed: every library is mapped
        SUBSONIC_LIBRARY_PATHS: "LidarrLibrary=/shared/lidarr, JapaneseLibrary=/shared/jp",
      },
    });

    test("Should find the file where SUBSONIC_LIBRARY_PATHS says", async ({
      tidarr, fakeTidal, fakeSubsonic,
    }) => {
      setUpLibraries(fakeSubsonic);
      fakeTidal.addTrack(KARMA);
      fakeSubsonic.addSong({
        artist: KARMA.artist,
        title: KARMA.title,
        library: "LidarrLibrary",
        path: subsonicRelPath(KARMA),
      });
      const there = `/shared/lidarr/${subsonicRelPath(KARMA)}`;
      await tidarrFiles(tidarr).write(there);

      const api = tidarrApi(tidarr);
      await api.saveTrack(KARMA);
      const item = await api.waitForItem(String(KARMA.id));

      expect(item.skipped).toBe(true);
      await expect.poll(() => tidarr.logs()).toContain(`skipping: ${there}`);
    });
  });

  test.describe("without any exclusion", () => {
    test.use({ tidarrEnv: { ...LIBRARIES_ENV, SUBSONIC_EXCLUDE_LIBRARIES: null, SUBSONIC_MUSIC_PATH: "/music" } });

    test("Should search the whole server in one go, Tidarr's own library included", async ({
      tidarr, fakeTidal, fakeSubsonic,
    }) => {
      setUpLibraries(fakeSubsonic);
      fakeTidal.addTrack(KARMA);
      fakeSubsonic.addSong({
        artist: KARMA.artist,
        title: KARMA.title,
        library: "TidarrLibrary",
        path: tidarrsOwnCopy(KARMA),
      });
      await tidarrFiles(tidarr).write(tidarrPath(KARMA));

      const api = tidarrApi(tidarr);
      await api.saveTrack(KARMA);
      const item = await api.waitForItem(String(KARMA.id));

      expect(item.skipped).toBe(true); // the old behaviour: its own copy counts
      expect(searchedLibraries(fakeSubsonic)).toEqual([undefined]);
      expect(fakeSubsonic.count("getMusicFolders")).toBe(0);
    });
  });
});

test.describe("Subsonic reconcile: Tidarr's library is excluded", () => {
  // Playlists live in <library>/m3u/playlist, so "../.." is the library root
  test.use({ tidarrEnv: { ...LIBRARIES_ENV, M3U_BASEPATH_FILE: "../.." } });

  async function sync(api: ReturnType<typeof tidarrApi>) {
    await api.triggerSync();
    return api.waitForItem(ROAD_TRIP.id);
  }

  /** The server scans Tidarr's folder and lists what Tidarr downloaded. */
  function serverIndexesTidarrsDownloads(
    server: FakeSubsonic,
    tracks: ReturnType<typeof seedRoadTrip>,
  ) {
    for (const t of [tracks.one, tracks.two, tracks.three]) {
      server.addSong({
        artist: t.artist,
        title: t.title,
        library: "TidarrLibrary",
        path: tidarrsOwnCopy(t),
      });
    }
  }

  const entry = (path: string) => `../..${path.slice("/music".length)}`;

  /** True when the entry leads to a file from the folder the playlist is in. */
  async function resolvesFromPlaylist(tidarr: TidarrHandle, line: string) {
    const quoted = `'${line.replace(/'/g, `'\\''`)}'`;
    const { exitCode } = await tidarr.exec(`cd /music/m3u/playlist && test -f ${quoted}`);
    return exitCode === 0;
  }

  test("Should only retire Tidarr's copy once another library really has the song", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    setUpLibraries(fakeSubsonic);
    const tracks = seedRoadTrip(fakeTidal);
    const api = tidarrApi(tidarr);
    const files = tidarrFiles(tidarr);
    const allFromTidarr = [tracks.one, tracks.two, tracks.three].map((t) => entry(tidarrPath(t)));

    // 1. First sync: nothing owned elsewhere, everything is downloaded
    await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
    await sync(api);
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(allFromTidarr);

    // 2. The server scans Tidarr's folder. That changes nothing for Tidarr:
    //    it is not "owned", and nothing is retired
    serverIndexesTidarrsDownloads(fakeSubsonic, tracks);
    const second = await sync(api);
    expect(second.skipped).toBeFalsy();
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(allFromTidarr);
    for (const t of [tracks.one, tracks.two, tracks.three]) {
      expect(await files.exists(tidarrPath(t))).toBe(true);
    }
    expect(tidarr.logs()).not.toContain("[RECONCILE] Retired");

    // 3. LidarrLibrary gets song one: now Tidarr's copy is a duplicate
    fakeSubsonic.addSong({
      artist: tracks.one.artist,
      title: tracks.one.title,
      library: "LidarrLibrary",
      path: subsonicRelPath(tracks.one),
    });
    const theirs = inLibrary("LidarrLibrary", tracks.one);
    await files.write(theirs, "lidarr's copy");
    await sync(api);

    expect(await files.exists(tidarrPath(tracks.one))).toBe(false);
    expect(await files.read(theirs)).toBe("lidarr's copy");
    expect(await files.exists(tidarrPath(tracks.two))).toBe(true);
    // The other library is outside Tidarr's folder: the playlist gets a path
    // relative to itself, not an absolute one
    const m3u = await files.m3u(ROAD_TRIP_M3U);
    expect(m3u).toEqual([
      `../../../shared/libs/LidarrLibrary/${subsonicRelPath(tracks.one)}`,
      entry(tidarrPath(tracks.two)),
      entry(tidarrPath(tracks.three)),
    ]);
    for (const line of m3u) expect(await resolvesFromPlaylist(tidarr, line)).toBe(true);
  });

  test("Should write a path relative to the playlist for songs that are in another library", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    setUpLibraries(fakeSubsonic);
    const tracks = seedRoadTrip(fakeTidal);
    const files = tidarrFiles(tidarr);
    fakeSubsonic.addSong({
      artist: tracks.two.artist,
      title: tracks.two.title,
      library: "LidarrLibrary",
      path: subsonicRelPath(tracks.two),
    });
    await files.write(inLibrary("LidarrLibrary", tracks.two));

    const api = tidarrApi(tidarr);
    await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
    await sync(api);

    const m3u = await files.m3u(ROAD_TRIP_M3U);
    expect(m3u).toEqual([
      entry(tidarrPath(tracks.one)),
      `../../../shared/libs/LidarrLibrary/${subsonicRelPath(tracks.two)}`,
      entry(tidarrPath(tracks.three)),
    ]);
    // Opened from the playlist's own folder, every line reaches its file
    for (const line of m3u) expect(await resolvesFromPlaylist(tidarr, line)).toBe(true);
  });
});
