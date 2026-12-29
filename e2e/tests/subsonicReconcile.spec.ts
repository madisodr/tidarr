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
  type TidarrHandle,
} from "./utils/subsonicHelpers";

/**
 * Subsonic reconcile.
 *
 * A song Tidarr downloaded earlier is later added to the Subsonic library (the
 * user got it another way, say through Lidarr, and the server scanned it). On
 * the next sync Tidarr should point the playlist at the library's file and
 * retire its own duplicate.
 */

test.describe.configure({ timeout: 120_000 });

const entry = (path: string) => `.${path.slice("/music".length)}`;

/** First nightly sync: the server has nothing, so Tidarr downloads everything. */
async function firstSync(tidarr: TidarrHandle, tracks: ReturnType<typeof seedRoadTrip>) {
  const api = tidarrApi(tidarr);
  const files = tidarrFiles(tidarr);
  await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
  await api.triggerSync();
  const item = await api.waitForItem(ROAD_TRIP.id);

  expect(item.status).toBe("finished");
  for (const t of [tracks.one, tracks.two, tracks.three]) {
    expect(await files.exists(tidarrPath(t))).toBe(true);
  }
  expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(
    [tracks.one, tracks.two, tracks.three].map((t) => entry(tidarrPath(t))),
  );
  return { api, files };
}

async function nextSync(api: ReturnType<typeof tidarrApi>) {
  await api.triggerSync();
  return api.waitForItem(ROAD_TRIP.id);
}

test.describe("Subsonic reconcile", () => {
  test("Should repoint the playlist and remove Tidarr's copy of a song the library got later", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const { api, files } = await firstSync(tidarr, tracks);

    await subsonicGains(fakeSubsonic, tidarr, [tracks.one]);
    const item = await nextSync(api);
    expect(item.status).toBe("finished");

    // Tidarr's duplicate is gone, the library's file is untouched
    expect(await files.exists(tidarrPath(tracks.one))).toBe(false);
    expect(await files.read(subsonicPath(tracks.one))).toBe(`subsonic:${tracks.one.id}`);
    // The songs the library does not have stay where they were
    expect(await files.exists(tidarrPath(tracks.two))).toBe(true);
    expect(await files.exists(tidarrPath(tracks.three))).toBe(true);

    // The playlist now points song one at the library
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual([
      entry(subsonicPath(tracks.one)),
      entry(tidarrPath(tracks.two)),
      entry(tidarrPath(tracks.three)),
    ]);

    // The second run only downloaded what the library is still missing
    const runs = await files.tiddlRuns();
    expect(runs).toHaveLength(2);
    expect(runs[0].tracks).toEqual([1001, 1002, 1003]);
    expect(runs[1].tracks).toEqual([1002, 1003]);
    expect(fakeTidal.deleted).toContain(fakeTidal.created[0]);

    await expect
      .poll(() => tidarr.logs())
      .toContain(`[RECONCILE] Retired ${entry(tidarrPath(tracks.one))}`);
  });

  test("Should remove the emptied album folder but keep folders that still hold songs", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const { api, files } = await firstSync(tidarr, tracks);

    // Artist Two's only song moves to the library: its Tidarr album folder is now empty
    await subsonicGains(fakeSubsonic, tidarr, [tracks.three]);
    await nextSync(api);

    expect(await files.exists(tidarrPath(tracks.three))).toBe(false);
    expect(await files.exists("/music/Artist Two/2018 - Album Two")).toBe(false);
    // The library's folder for that artist is still there
    expect(await files.exists(subsonicPath(tracks.three))).toBe(true);
    // Artist One's album still holds songs
    expect(await files.exists(tidarrPath(tracks.one))).toBe(true);
    expect(await files.exists("/music/Artist One/2020 - Album One")).toBe(true);
  });

  test("Should not download anything and retire every copy once the library has the whole playlist", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const { api, files } = await firstSync(tidarr, tracks);

    await subsonicGains(fakeSubsonic, tidarr, [tracks.one, tracks.two, tracks.three]);
    const item = await nextSync(api);

    expect(item.status).toBe("finished");
    expect(item.skipped).toBe(true);
    expect(await files.tiddlRuns()).toHaveLength(1); // only the first sync downloaded
    for (const t of [tracks.one, tracks.two, tracks.three]) {
      expect(await files.exists(tidarrPath(t))).toBe(false);
      expect(await files.exists(subsonicPath(t))).toBe(true);
    }
    expect(await files.exists("/music/Artist One/2020 - Album One")).toBe(false);
    expect(await files.exists("/music/Artist Two/2018 - Album Two")).toBe(false);
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(
      [tracks.one, tracks.two, tracks.three].map((t) => entry(subsonicPath(t))),
    );
  });

  test("Should also repoint other playlists that listed the retired file", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const { api, files } = await firstSync(tidarr, tracks);

    // Another playlist, synced earlier, lists two of the same songs
    const other = "/music/m3u/playlist/Gym.m3u";
    await files.write(
      other,
      ["#EXTM3U", entry(tidarrPath(tracks.one)), entry(tidarrPath(tracks.three))].join("\n") + "\n",
    );

    await subsonicGains(fakeSubsonic, tidarr, [tracks.one]);
    await nextSync(api);

    expect(await files.m3u(other)).toEqual([
      entry(subsonicPath(tracks.one)), // repointed
      entry(tidarrPath(tracks.three)), // untouched: the library does not have it
    ]);
  });

  test.describe("with an absolute M3U_BASEPATH_FILE", () => {
    test.use({ tidarrEnv: { M3U_BASEPATH_FILE: "/data/library" } });

    test("Should still find and retire the previous copy", async ({
      tidarr, fakeTidal, fakeSubsonic,
    }) => {
      const tracks = seedRoadTrip(fakeTidal);
      const api = tidarrApi(tidarr);
      const files = tidarrFiles(tidarr);
      await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
      await api.triggerSync();
      await api.waitForItem(ROAD_TRIP.id);
      expect(await files.exists(tidarrPath(tracks.one))).toBe(true);

      await subsonicGains(fakeSubsonic, tidarr, [tracks.one]);
      await nextSync(api);

      expect(await files.exists(tidarrPath(tracks.one))).toBe(false);
      expect((await files.m3u(ROAD_TRIP_M3U))[0]).toBe(
        `/data/library${subsonicPath(tracks.one).slice("/music".length)}`,
      );
    });
  });

  test.describe("with the library outside Tidarr's download folder", () => {
    test.use({
      tidarrEnv: {
        SUBSONIC_MUSIC_PATH: "/shared/subsonic-library",
        SUBSONIC_M3U_PATH_FROM: "/shared/subsonic-library",
        SUBSONIC_M3U_PATH_TO: "/mnt/media",
      },
    });

    test("Should point the playlist at the library's path as the media server sees it", async ({
      tidarr, fakeTidal, fakeSubsonic,
    }) => {
      const tracks = seedRoadTrip(fakeTidal);
      const { api, files } = await firstSync(tidarr, tracks);

      const relative = subsonicRelPath(tracks.one);
      fakeSubsonic.addSong({
        artist: tracks.one.artist,
        title: tracks.one.title,
        path: relative,
      });
      await files.write(`/shared/subsonic-library/${relative}`, "library copy");
      await nextSync(api);

      expect(await files.exists(tidarrPath(tracks.one))).toBe(false);
      expect(await files.read(`/shared/subsonic-library/${relative}`)).toBe("library copy");
      expect(await files.m3u(ROAD_TRIP_M3U)).toEqual([
        `/mnt/media/${relative}`,
        entry(tidarrPath(tracks.two)),
        entry(tidarrPath(tracks.three)),
      ]);
    });
  });

  // ------------------------------------------------------------ safeguards

  test("Should keep everything when the server is unreachable on the next sync", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const { api, files } = await firstSync(tidarr, tracks);

    await subsonicGains(fakeSubsonic, tidarr, [tracks.one]);
    await fakeSubsonic.stop();
    const item = await nextSync(api);

    expect(item.status).toBe("finished");
    for (const t of [tracks.one, tracks.two, tracks.three]) {
      expect(await files.exists(tidarrPath(t))).toBe(true);
    }
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(
      [tracks.one, tracks.two, tracks.three].map((t) => entry(tidarrPath(t))),
    );
    expect(tidarr.logs()).not.toContain("[RECONCILE] Retired");
  });

  test("Should keep everything when the server still does not have the songs", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const { api, files } = await firstSync(tidarr, tracks);

    // Known artist, still none of the playlist's songs
    const relative = "Artist One/Album One (2020)/09 - Another Song.flac";
    fakeSubsonic.addSong({ artist: "Artist One", title: "Another Song", path: relative });
    await files.write(`/music/${relative}`);
    await nextSync(api);

    for (const t of [tracks.one, tracks.two, tracks.three]) {
      expect(await files.exists(tidarrPath(t))).toBe(true);
    }
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(
      [tracks.one, tracks.two, tracks.three].map((t) => entry(tidarrPath(t))),
    );
    expect(tidarr.logs()).not.toContain("[RECONCILE] Retired");
  });

  test("Should keep Tidarr's copy when the server's file cannot be found on disk", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const { api, files } = await firstSync(tidarr, tracks);

    // The server indexed the song but its file is not visible to Tidarr
    fakeSubsonic.addSong({
      artist: "Artist One",
      title: "Song One",
      path: subsonicRelPath(tracks.one),
    });
    await nextSync(api);

    expect(await files.exists(tidarrPath(tracks.one))).toBe(true);
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(
      [tracks.one, tracks.two, tracks.three].map((t) => entry(tidarrPath(t))),
    );
    await expect.poll(() => tidarr.logs()).toContain("not visible to Tidarr");
    expect(tidarr.logs()).not.toContain("[RECONCILE] Retired");
  });

  test("Should leave the file alone when the server has indexed Tidarr's own copy", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const { api, files } = await firstSync(tidarr, tracks);

    // The server scanned the shared folder and now lists the very file Tidarr downloaded
    fakeSubsonic.addSong({
      artist: "Artist One",
      title: "Song One",
      path: tidarrPath(tracks.one).slice("/music/".length),
    });
    const item = await nextSync(api);

    expect(item.status).toBe("finished");
    expect(await files.exists(tidarrPath(tracks.one))).toBe(true);
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(
      [tracks.one, tracks.two, tracks.three].map((t) => entry(tidarrPath(t))),
    );
    expect(tidarr.logs()).not.toContain("[RECONCILE] Retired");
  });

  // -------------------------------------------------------- reconcile modes

  test.describe("when SUBSONIC_RECONCILE_DELETE is not set (dry run)", () => {
    test.use({ tidarrEnv: { SUBSONIC_RECONCILE_DELETE: null } });

    test("Should repoint the playlist, keep the duplicate and log what it would remove", async ({
      tidarr, fakeTidal, fakeSubsonic,
    }) => {
      const tracks = seedRoadTrip(fakeTidal);
      const { api, files } = await firstSync(tidarr, tracks);

      await subsonicGains(fakeSubsonic, tidarr, [tracks.one]);
      await nextSync(api);

      expect(await files.exists(tidarrPath(tracks.one))).toBe(true);
      expect((await files.m3u(ROAD_TRIP_M3U))[0]).toBe(entry(subsonicPath(tracks.one)));
      await expect
        .poll(() => tidarr.logs())
        .toContain(`[RECONCILE] Would retire ${entry(tidarrPath(tracks.one))}`);
    });
  });

  test.describe("when SUBSONIC_RECONCILE is not set", () => {
    test.use({ tidarrEnv: { SUBSONIC_RECONCILE: null } });

    test("Should repoint the playlist but never touch Tidarr's copy", async ({
      tidarr, fakeTidal, fakeSubsonic,
    }) => {
      const tracks = seedRoadTrip(fakeTidal);
      const { api, files } = await firstSync(tidarr, tracks);

      await subsonicGains(fakeSubsonic, tidarr, [tracks.one]);
      await nextSync(api);

      expect(await files.exists(tidarrPath(tracks.one))).toBe(true);
      expect((await files.m3u(ROAD_TRIP_M3U))[0]).toBe(entry(subsonicPath(tracks.one)));
      expect(tidarr.logs()).not.toContain("[RECONCILE]");
    });
  });

  test.describe("when SUBSONIC_RECONCILE_TRASH is set", () => {
    test.use({ tidarrEnv: { SUBSONIC_RECONCILE_TRASH: "/shared/trash" } });

    test("Should move the duplicate to the trash folder instead of deleting it", async ({
      tidarr, fakeTidal, fakeSubsonic,
    }) => {
      const tracks = seedRoadTrip(fakeTidal);
      const { api, files } = await firstSync(tidarr, tracks);

      await subsonicGains(fakeSubsonic, tidarr, [tracks.one]);
      await nextSync(api);

      expect(await files.exists(tidarrPath(tracks.one))).toBe(false);
      expect(
        await files.read("/shared/trash/Artist One/2020 - Album One/01. Song One.flac"),
      ).toContain("fake-tiddl:1001");
    });
  });
});
