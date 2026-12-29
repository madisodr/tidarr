import { expect, test } from "../lidarr-isolation";

import { lidarrPath, tidarrApi, tidarrFiles, tidarrPath } from "./utils/lidarrHelpers";

/**
 * Lidarr duplicate check for single tracks.
 *
 * Before downloading a track, Tidarr asks Lidarr whether it already has the
 * file. If so the download is skipped; in every other case (Lidarr down,
 * artist or song unknown) the track is downloaded as usual.
 */

test.describe.configure({ timeout: 120_000 });

const KARMA = {
  id: 5001,
  artist: "Radiohead",
  album: "OK Computer",
  year: 1997,
  trackNumber: 6,
  title: "Karma Police",
};
const KARMA_IN_LIDARR = lidarrPath(KARMA);

test.describe("Lidarr duplicate check: single tracks", () => {
  test("Should download the track when Lidarr cannot be reached", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    fakeTidal.addTrack(KARMA);
    fakeLidarr.addTrack("Radiohead", { title: KARMA.title, path: KARMA_IN_LIDARR });
    await fakeLidarr.stop(); // connection refused

    const api = tidarrApi(tidarr);
    await api.saveTrack(KARMA);
    const item = await api.waitForItem(String(KARMA.id));

    expect(item.status).toBe("finished");
    expect(item.skipped).toBeFalsy();
    expect(await tidarrFiles(tidarr).exists(tidarrPath(KARMA))).toBe(true);
  });

  test("Should download the track when Lidarr answers with a server error", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    fakeTidal.addTrack(KARMA);
    fakeLidarr.addTrack("Radiohead", { title: KARMA.title, path: KARMA_IN_LIDARR });
    fakeLidarr.failWith = 500;

    const api = tidarrApi(tidarr);
    await api.saveTrack(KARMA);
    const item = await api.waitForItem(String(KARMA.id));

    expect(fakeLidarr.count("/api/v1/artist")).toBeGreaterThan(0); // it did ask
    expect(item.status).toBe("finished");
    expect(item.skipped).toBeFalsy();
    expect(await tidarrFiles(tidarr).exists(tidarrPath(KARMA))).toBe(true);
  });

  test.describe("with a wrong Lidarr API key", () => {
    test.use({ tidarrEnv: { LIDARR_API_KEY: "not-the-right-key" } });

    test("Should download the track", async ({ tidarr, fakeTidal, fakeLidarr }) => {
      fakeTidal.addTrack(KARMA);
      fakeLidarr.addTrack("Radiohead", { title: KARMA.title, path: KARMA_IN_LIDARR });

      const api = tidarrApi(tidarr);
      await api.saveTrack(KARMA);
      const item = await api.waitForItem(String(KARMA.id));

      expect(item.status).toBe("finished");
      expect(item.skipped).toBeFalsy();
      expect(await tidarrFiles(tidarr).exists(tidarrPath(KARMA))).toBe(true);
    });
  });

  test.describe("without Lidarr configured", () => {
    test.use({ tidarrEnv: { LIDARR_URL: null, LIDARR_API_KEY: null } });

    test("Should download the track and never contact Lidarr", async ({
      tidarr, fakeTidal, fakeLidarr,
    }) => {
      fakeTidal.addTrack(KARMA);
      fakeLidarr.addTrack("Radiohead", { title: KARMA.title, path: KARMA_IN_LIDARR });

      const api = tidarrApi(tidarr);
      await api.saveTrack(KARMA);
      const item = await api.waitForItem(String(KARMA.id));

      expect(item.status).toBe("finished");
      expect(item.skipped).toBeFalsy();
      expect(fakeLidarr.requests).toEqual([]);
      expect(await tidarrFiles(tidarr).exists(tidarrPath(KARMA))).toBe(true);
    });
  });

  test("Should download the track when Lidarr does not have the artist", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    fakeTidal.addTrack(KARMA);
    fakeLidarr.addTrack("Some Other Band", {
      title: KARMA.title, // same song title, different artist
      path: "/music/Some Other Band/Album (2000)/01 - Karma Police.flac",
    });

    const api = tidarrApi(tidarr);
    await api.saveTrack(KARMA);
    const item = await api.waitForItem(String(KARMA.id));

    expect(item.status).toBe("finished");
    expect(item.skipped).toBeFalsy();
    expect(fakeLidarr.count("/api/v1/artist")).toBeGreaterThan(0);
    expect(fakeLidarr.count("/api/v1/track")).toBe(0); // stopped at the artist lookup
    expect(await tidarrFiles(tidarr).exists(tidarrPath(KARMA))).toBe(true);
  });

  test("Should download the track when Lidarr has the artist but not the song", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    fakeTidal.addTrack(KARMA);
    fakeLidarr.addTrack("Radiohead", {
      title: "Paranoid Android",
      path: "/music/Radiohead/OK Computer (1997)/02 - Paranoid Android.flac",
    });

    const api = tidarrApi(tidarr);
    await api.saveTrack(KARMA);
    const item = await api.waitForItem(String(KARMA.id));

    expect(item.status).toBe("finished");
    expect(item.skipped).toBeFalsy();
    expect(fakeLidarr.count("/api/v1/track")).toBeGreaterThan(0); // it did look at the tracks
    expect(await tidarrFiles(tidarr).exists(tidarrPath(KARMA))).toBe(true);
  });

  test("Should download the track when Lidarr lists the song but has no file for it", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    fakeTidal.addTrack(KARMA);
    fakeLidarr.addTrack("Radiohead", { title: KARMA.title, hasFile: false });

    const api = tidarrApi(tidarr);
    await api.saveTrack(KARMA);
    const item = await api.waitForItem(String(KARMA.id));

    expect(item.status).toBe("finished");
    expect(item.skipped).toBeFalsy();
    expect(await tidarrFiles(tidarr).exists(tidarrPath(KARMA))).toBe(true);
  });

  test("Should skip the download when Lidarr already has the song", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    fakeTidal.addTrack(KARMA);
    fakeLidarr.addTrack("Radiohead", { title: KARMA.title, path: KARMA_IN_LIDARR });
    const files = tidarrFiles(tidarr);
    await files.write(KARMA_IN_LIDARR, "the file Lidarr already has");

    const api = tidarrApi(tidarr);
    await api.saveTrack(KARMA);
    const item = await api.waitForItem(String(KARMA.id));

    expect(item.status).toBe("finished");
    expect(item.skipped).toBe(true);
    // tiddl was never started, nothing new landed in the library
    expect(await files.tiddlRuns()).toEqual([]);
    expect(await files.exists(tidarrPath(KARMA))).toBe(false);
    expect(await files.read(KARMA_IN_LIDARR)).toBe("the file Lidarr already has");
    // ...and the existing file's path is reported
    await expect
      .poll(() => tidarr.logs())
      .toContain(`Already in library, skipping: ${KARMA_IN_LIDARR}`);
  });

  test("Should match the song despite accents, case and edition suffixes", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    const track = {
      id: 5002, artist: "BEYONCE", album: "Cafe Album", year: 2011,
      trackNumber: 1, title: "Cafe Del Mar (Remastered 2011)",
    };
    const inLidarr = "/music/Beyoncé/Café Album (2011)/01 - Café del Mar.flac";
    fakeTidal.addTrack(track);
    fakeLidarr.addTrack("Beyoncé", { title: "Café del Mar", path: inLidarr });

    const api = tidarrApi(tidarr);
    await api.saveTrack(track);
    const item = await api.waitForItem(String(track.id));

    expect(item.skipped).toBe(true);
    expect(await tidarrFiles(tidarr).tiddlRuns()).toEqual([]);
    await expect.poll(() => tidarr.logs()).toContain(`skipping: ${inLidarr}`);
  });

  test.describe("with different mount points for Lidarr and Tidarr", () => {
    test.use({
      tidarrEnv: { LIDARR_PATH_FROM: "/lidarr-library", LIDARR_PATH_TO: "/music" },
    });

    test("Should report the path as Tidarr sees it", async ({
      tidarr, fakeTidal, fakeLidarr,
    }) => {
      fakeTidal.addTrack(KARMA);
      fakeLidarr.addTrack("Radiohead", {
        title: KARMA.title,
        path: "/lidarr-library/Radiohead/OK Computer (1997)/06 - Karma Police.flac",
      });

      const api = tidarrApi(tidarr);
      await api.saveTrack(KARMA);
      const item = await api.waitForItem(String(KARMA.id));

      expect(item.skipped).toBe(true);
      await expect
        .poll(() => tidarr.logs())
        .toContain(`skipping: ${KARMA_IN_LIDARR}`);
    });
  });

  test("Should keep going after a skip: only the missing track is downloaded", async ({
    tidarr, fakeTidal, fakeLidarr,
  }) => {
    const wonderwall = {
      id: 5003, artist: "Oasis", album: "Morning Glory", year: 1995,
      trackNumber: 3, title: "Wonderwall",
    };
    fakeTidal.addTrack(KARMA);
    fakeTidal.addTrack(wonderwall);
    fakeLidarr.addTrack("Radiohead", { title: KARMA.title, path: KARMA_IN_LIDARR });

    const api = tidarrApi(tidarr);
    const files = tidarrFiles(tidarr);
    await api.saveTrack(KARMA); // owned: skipped
    await api.saveTrack(wonderwall); // not owned: downloaded afterwards

    const [owned, missing] = [
      await api.waitForItem(String(KARMA.id)),
      await api.waitForItem(String(wonderwall.id)),
    ];

    expect(owned.skipped).toBe(true);
    expect(missing.status).toBe("finished");
    expect(missing.skipped).toBeFalsy();
    expect((await files.tiddlRuns()).map((r) => r.tracks)).toEqual([[wonderwall.id]]);
    expect(await files.exists(tidarrPath(wonderwall))).toBe(true);
    expect(await files.exists(tidarrPath(KARMA))).toBe(false);
  });
});
