import type { FakeLidarr } from "./utils/fakeLidarr";
import type { FakeTidalTrack } from "./utils/fakeTidal";

import { expect, test } from "../lidarr-isolation";

import {
  lidarrPath,
  ROAD_TRIP,
  ROAD_TRIP_M3U,
  seedRoadTrip,
  tidarrApi,
  tidarrFiles,
  tidarrPath,
  type TidarrHandle,
} from "./utils/lidarrHelpers";

/**
 * Lidarr reconcile.
 *
 * A song Tidarr downloaded earlier is later added to Lidarr (the user got it
 * through Lidarr). On the next sync Tidarr should point the playlist at
 * Lidarr's file and retire its own duplicate.
 */

test.describe.configure({ timeout: 120_000 });

const entry = (path: string) => `.${path.slice("/music".length)}`;

/** Lidarr "gains" songs: they exist in its database and on disk. */
async function lidarrGains(
  lidarr: FakeLidarr,
  tidarr: TidarrHandle,
  tracks: FakeTidalTrack[],
) {
  for (const track of tracks) {
    lidarr.addTrack(track.artist, { title: track.title, path: lidarrPath(track) });
    await tidarrFiles(tidarr).write(lidarrPath(track), `lidarr:${track.id}`);
  }
}

/** First nightly sync: Lidarr has nothing, so Tidarr downloads everything. */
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

test.describe("Lidarr reconcile", () => {
  test("Should repoint the playlist and remove Tidarr's copy of a song Lidarr got later", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const { api, files } = await firstSync(tidarr, tracks);

    await lidarrGains(fakeLidarr, tidarr, [tracks.one]);
    const item = await nextSync(api);
    expect(item.status).toBe("finished");

    // Tidarr's duplicate is gone, Lidarr's file is untouched
    expect(await files.exists(tidarrPath(tracks.one))).toBe(false);
    expect(await files.read(lidarrPath(tracks.one))).toBe(`lidarr:${tracks.one.id}`);
    // The songs Lidarr does not have stay where they were
    expect(await files.exists(tidarrPath(tracks.two))).toBe(true);
    expect(await files.exists(tidarrPath(tracks.three))).toBe(true);

    // The playlist now points song one at Lidarr
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual([
      entry(lidarrPath(tracks.one)),
      entry(tidarrPath(tracks.two)),
      entry(tidarrPath(tracks.three)),
    ]);

    // The second run only downloaded what Lidarr is still missing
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
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const { api, files } = await firstSync(tidarr, tracks);

    // Artist Two's only song moves to Lidarr: its Tidarr album folder is now empty
    await lidarrGains(fakeLidarr, tidarr, [tracks.three]);
    await nextSync(api);

    expect(await files.exists(tidarrPath(tracks.three))).toBe(false);
    expect(await files.exists("/music/Artist Two/2018 - Album Two")).toBe(false);
    // Lidarr's folder for that artist is still there
    expect(await files.exists(lidarrPath(tracks.three))).toBe(true);
    // Artist One's album still holds songs
    expect(await files.exists(tidarrPath(tracks.one))).toBe(true);
    expect(await files.exists("/music/Artist One/2020 - Album One")).toBe(true);
  });

  test("Should not download anything and retire every copy once Lidarr has the whole playlist", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const { api, files } = await firstSync(tidarr, tracks);

    await lidarrGains(fakeLidarr, tidarr, [tracks.one, tracks.two, tracks.three]);
    const item = await nextSync(api);

    expect(item.status).toBe("finished");
    expect(item.skipped).toBe(true);
    expect(await files.tiddlRuns()).toHaveLength(1); // only the first sync downloaded
    for (const t of [tracks.one, tracks.two, tracks.three]) {
      expect(await files.exists(tidarrPath(t))).toBe(false);
      expect(await files.exists(lidarrPath(t))).toBe(true);
    }
    expect(await files.exists("/music/Artist One/2020 - Album One")).toBe(false);
    expect(await files.exists("/music/Artist Two/2018 - Album Two")).toBe(false);
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(
      [tracks.one, tracks.two, tracks.three].map((t) => entry(lidarrPath(t))),
    );
  });

  test("Should also repoint other playlists that listed the retired file", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const { api, files } = await firstSync(tidarr, tracks);

    // Another playlist, synced earlier, lists two of the same songs
    const other = "/music/m3u/playlist/Gym.m3u";
    await files.write(
      other,
      ["#EXTM3U", entry(tidarrPath(tracks.one)), entry(tidarrPath(tracks.three))].join("\n") + "\n",
    );

    await lidarrGains(fakeLidarr, tidarr, [tracks.one]);
    await nextSync(api);

    expect(await files.m3u(other)).toEqual([
      entry(lidarrPath(tracks.one)), // repointed
      entry(tidarrPath(tracks.three)), // untouched: Lidarr does not have it
    ]);
  });

  test.describe("with an absolute M3U_BASEPATH_FILE", () => {
    test.use({ tidarrEnv: { M3U_BASEPATH_FILE: "/data/library" } });

    test("Should still find and retire the previous copy", async ({
      tidarr, fakeTidal, fakeLidarr,
    }) => {
      const tracks = seedRoadTrip(fakeTidal);
      const api = tidarrApi(tidarr);
      const files = tidarrFiles(tidarr);
      await api.watchPlaylist(ROAD_TRIP.id, ROAD_TRIP.title);
      await api.triggerSync();
      await api.waitForItem(ROAD_TRIP.id);
      expect(await files.exists(tidarrPath(tracks.one))).toBe(true);

      await lidarrGains(fakeLidarr, tidarr, [tracks.one]);
      await nextSync(api);

      expect(await files.exists(tidarrPath(tracks.one))).toBe(false);
      expect((await files.m3u(ROAD_TRIP_M3U))[0]).toBe(
        `/data/library${lidarrPath(tracks.one).slice("/music".length)}`,
      );
    });
  });

  // ------------------------------------------------------------ safeguards

  test("Should keep everything when Lidarr is unreachable on the next sync", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const { api, files } = await firstSync(tidarr, tracks);

    await lidarrGains(fakeLidarr, tidarr, [tracks.one]);
    await fakeLidarr.stop();
    const item = await nextSync(api);

    expect(item.status).toBe("finished");
    for (const t of [tracks.one, tracks.two, tracks.three]) {
      expect(await files.exists(tidarrPath(t))).toBe(true);
    }
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(
      [tracks.one, tracks.two, tracks.three].map((t) => entry(tidarrPath(t))),
    );
  });

  test("Should keep everything when Lidarr still does not have the songs", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const { api, files } = await firstSync(tidarr, tracks);

    fakeLidarr.addArtist("Artist One"); // known artist, still no songs
    await nextSync(api);

    for (const t of [tracks.one, tracks.two, tracks.three]) {
      expect(await files.exists(tidarrPath(t))).toBe(true);
    }
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(
      [tracks.one, tracks.two, tracks.three].map((t) => entry(tidarrPath(t))),
    );
    expect(tidarr.logs()).not.toContain("[RECONCILE] Retired");
  });

  test("Should keep Tidarr's copy when Lidarr's file cannot be found on disk", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const { api, files } = await firstSync(tidarr, tracks);

    // Lidarr's database lists the file but it is not visible to Tidarr
    fakeLidarr.addTrack("Artist One", { title: "Song One", path: lidarrPath(tracks.one) });
    await nextSync(api);

    expect(await files.exists(tidarrPath(tracks.one))).toBe(true);
    await expect.poll(() => tidarr.logs()).toContain("Lidarr copy not verifiable");
    expect(tidarr.logs()).not.toContain("[RECONCILE] Retired");
  });

  test("Should leave the file alone when Lidarr has adopted Tidarr's own copy", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    const tracks = seedRoadTrip(fakeTidal);
    const { api, files } = await firstSync(tidarr, tracks);

    // Lidarr rescanned the library and now tracks the very file Tidarr downloaded
    fakeLidarr.addTrack("Artist One", { title: "Song One", path: tidarrPath(tracks.one) });
    const item = await nextSync(api);

    expect(item.status).toBe("finished");
    expect(await files.exists(tidarrPath(tracks.one))).toBe(true);
    expect(await files.m3u(ROAD_TRIP_M3U)).toEqual(
      [tracks.one, tracks.two, tracks.three].map((t) => entry(tidarrPath(t))),
    );
    expect(tidarr.logs()).not.toContain("[RECONCILE] Retired");
  });

  // -------------------------------------------------------- reconcile modes

  test.describe("when LIDARR_RECONCILE_DELETE is not set (dry run)", () => {
    test.use({ tidarrEnv: { LIDARR_RECONCILE_DELETE: null } });

    test("Should repoint the playlist, keep the duplicate and log what it would remove", async ({
      tidarr, fakeTidal, fakeLidarr,
    }) => {
      const tracks = seedRoadTrip(fakeTidal);
      const { api, files } = await firstSync(tidarr, tracks);

      await lidarrGains(fakeLidarr, tidarr, [tracks.one]);
      await nextSync(api);

      expect(await files.exists(tidarrPath(tracks.one))).toBe(true);
      expect((await files.m3u(ROAD_TRIP_M3U))[0]).toBe(entry(lidarrPath(tracks.one)));
      await expect
        .poll(() => tidarr.logs())
        .toContain(`[RECONCILE] Would retire ${entry(tidarrPath(tracks.one))}`);
    });
  });

  test.describe("when LIDARR_RECONCILE is not set", () => {
    test.use({ tidarrEnv: { LIDARR_RECONCILE: null } });

    test("Should repoint the playlist but never touch Tidarr's copy", async ({
      tidarr, fakeTidal, fakeLidarr,
    }) => {
      const tracks = seedRoadTrip(fakeTidal);
      const { api, files } = await firstSync(tidarr, tracks);

      await lidarrGains(fakeLidarr, tidarr, [tracks.one]);
      await nextSync(api);

      expect(await files.exists(tidarrPath(tracks.one))).toBe(true);
      expect((await files.m3u(ROAD_TRIP_M3U))[0]).toBe(entry(lidarrPath(tracks.one)));
      expect(tidarr.logs()).not.toContain("[RECONCILE]");
    });
  });

  test.describe("when LIDARR_RECONCILE_TRASH is set", () => {
    test.use({ tidarrEnv: { LIDARR_RECONCILE_TRASH: "/shared/trash" } });

    test("Should move the duplicate to the trash folder instead of deleting it", async ({
      tidarr, fakeTidal, fakeLidarr,
    }) => {
      const tracks = seedRoadTrip(fakeTidal);
      const { api, files } = await firstSync(tidarr, tracks);

      await lidarrGains(fakeLidarr, tidarr, [tracks.one]);
      await nextSync(api);

      expect(await files.exists(tidarrPath(tracks.one))).toBe(false);
      expect(
        await files.read("/shared/trash/Artist One/2020 - Album One/01. Song One.flac"),
      ).toContain("fake-tiddl:1001");
    });
  });
});
