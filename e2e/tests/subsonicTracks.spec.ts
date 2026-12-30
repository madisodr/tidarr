import { expect, test } from "../subsonic-isolation";

import { FakeSubsonic } from "./utils/fakeSubsonic";
import {
  subsonicGains,
  subsonicPath,
  subsonicRelPath,
  tidarrApi,
  tidarrFiles,
  tidarrPath,
} from "./utils/subsonicHelpers";

/**
 * Subsonic duplicate check for single tracks.
 *
 * Before downloading a track, Tidarr asks the Subsonic server (Navidrome and
 * the like) whether it already has the file. If so the download is skipped; in
 * every other case (server down, wrong login, artist or song unknown, file not
 * visible to Tidarr) the track is downloaded as usual.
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
const KARMA_IN_LIBRARY = subsonicPath(KARMA);

const songOf = (track: typeof KARMA, extra: object = {}) => ({
  artist: track.artist,
  title: track.title,
  album: track.album,
  path: subsonicRelPath(track),
  ...extra,
});

test.describe("Subsonic duplicate check: single tracks", () => {
  test("Should download the track when the server cannot be reached", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    fakeTidal.addTrack(KARMA);
    fakeSubsonic.addSong(songOf(KARMA));
    await tidarrFiles(tidarr).write(KARMA_IN_LIBRARY);
    await fakeSubsonic.stop(); // connection refused

    const api = tidarrApi(tidarr);
    await api.saveTrack(KARMA);
    const item = await api.waitForItem(String(KARMA.id));

    expect(item.status).toBe("finished");
    expect(item.skipped).toBeFalsy();
    expect(await tidarrFiles(tidarr).exists(tidarrPath(KARMA))).toBe(true);
  });

  test("Should download the track when the server answers with an error", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    fakeTidal.addTrack(KARMA);
    fakeSubsonic.addSong(songOf(KARMA));
    await tidarrFiles(tidarr).write(KARMA_IN_LIBRARY);
    fakeSubsonic.failWith = 500;

    const api = tidarrApi(tidarr);
    await api.saveTrack(KARMA);
    const item = await api.waitForItem(String(KARMA.id));

    expect(fakeSubsonic.count("search3")).toBeGreaterThan(0); // it did ask
    expect(item.status).toBe("finished");
    expect(item.skipped).toBeFalsy();
    expect(await tidarrFiles(tidarr).exists(tidarrPath(KARMA))).toBe(true);
  });

  test.describe("with a wrong password", () => {
    // Subsonic answers HTTP 200 with status "failed" for bad credentials
    test.use({ tidarrEnv: { SUBSONIC_PASSWORD: "not-the-right-one" } });

    test("Should download the track", async ({ tidarr, fakeTidal, fakeSubsonic }) => {
      fakeTidal.addTrack(KARMA);
      fakeSubsonic.addSong(songOf(KARMA));
      await tidarrFiles(tidarr).write(KARMA_IN_LIBRARY);

      const api = tidarrApi(tidarr);
      await api.saveTrack(KARMA);
      const item = await api.waitForItem(String(KARMA.id));

      expect(fakeSubsonic.count("search3")).toBeGreaterThan(0);
      expect(item.status).toBe("finished");
      expect(item.skipped).toBeFalsy();
      expect(await tidarrFiles(tidarr).exists(tidarrPath(KARMA))).toBe(true);
    });
  });

  test.describe("without Subsonic configured", () => {
    test.use({
      tidarrEnv: { SUBSONIC_URL: null, SUBSONIC_USER: null, SUBSONIC_PASSWORD: null },
    });

    test("Should download the track and never contact the server", async ({
      tidarr, fakeTidal, fakeSubsonic,
    }) => {
      fakeTidal.addTrack(KARMA);
      fakeSubsonic.addSong(songOf(KARMA));
      await tidarrFiles(tidarr).write(KARMA_IN_LIBRARY);

      const api = tidarrApi(tidarr);
      await api.saveTrack(KARMA);
      const item = await api.waitForItem(String(KARMA.id));

      expect(item.status).toBe("finished");
      expect(item.skipped).toBeFalsy();
      expect(fakeSubsonic.requests).toEqual([]);
      expect(await tidarrFiles(tidarr).exists(tidarrPath(KARMA))).toBe(true);
    });
  });

  test.describe("with only the Navidrome settings", () => {
    // $FAKE_SUBSONIC_* are replaced by the fixture with the fake server's address
    test.use({
      tidarrEnv: {
        SUBSONIC_URL: null,
        SUBSONIC_USER: null,
        SUBSONIC_PASSWORD: null,
        NAVIDROME_URL: "$FAKE_SUBSONIC_URL",
        NAVIDROME_USER: "$FAKE_SUBSONIC_USER",
        NAVIDROME_PASSWORD: "$FAKE_SUBSONIC_PASSWORD",
      },
    });

    test("Should use them for the duplicate check", async ({
      tidarr, fakeTidal, fakeSubsonic,
    }) => {
      fakeTidal.addTrack(KARMA);
      await subsonicGains(fakeSubsonic, tidarr, [KARMA]);

      const api = tidarrApi(tidarr);
      await api.saveTrack(KARMA);
      const item = await api.waitForItem(String(KARMA.id));

      expect(item.skipped).toBe(true);
      expect(await tidarrFiles(tidarr).tiddlRuns()).toEqual([]);
    });
  });

  test("Should download the track when the server does not have the artist", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    fakeTidal.addTrack(KARMA);
    fakeSubsonic.addSong({
      artist: "Some Other Band",
      title: KARMA.title, // same song title, different artist
      path: "Some Other Band/Album (2000)/01 - Karma Police.flac",
    });
    await tidarrFiles(tidarr).write("/music/Some Other Band/Album (2000)/01 - Karma Police.flac");

    const api = tidarrApi(tidarr);
    await api.saveTrack(KARMA);
    const item = await api.waitForItem(String(KARMA.id));

    expect(item.status).toBe("finished");
    expect(item.skipped).toBeFalsy();
    expect(fakeSubsonic.count("search3")).toBeGreaterThan(0);
    expect(await tidarrFiles(tidarr).exists(tidarrPath(KARMA))).toBe(true);
  });

  test("Should not mistake a similar artist for the right one", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    fakeTidal.addTrack(KARMA);
    // The search finds this one ("radiohead" and "karma police" are in it) but it is not Radiohead
    const tribute = "Radiohead Tribute Band/Karma Police Covers (2005)/01 - Karma Police.flac";
    fakeSubsonic.addSong({ artist: "Radiohead Tribute Band", title: KARMA.title, path: tribute });
    await tidarrFiles(tidarr).write(`/music/${tribute}`);

    const api = tidarrApi(tidarr);
    await api.saveTrack(KARMA);
    const item = await api.waitForItem(String(KARMA.id));

    expect(item.skipped).toBeFalsy();
    expect(await tidarrFiles(tidarr).exists(tidarrPath(KARMA))).toBe(true);
  });

  test("Should download the track when the server has the artist but not the song", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    fakeTidal.addTrack(KARMA);
    fakeSubsonic.addSong({
      artist: "Radiohead",
      title: "Paranoid Android",
      path: "Radiohead/OK Computer (1997)/02 - Paranoid Android.flac",
    });
    await tidarrFiles(tidarr).write("/music/Radiohead/OK Computer (1997)/02 - Paranoid Android.flac");

    const api = tidarrApi(tidarr);
    await api.saveTrack(KARMA);
    const item = await api.waitForItem(String(KARMA.id));

    expect(item.status).toBe("finished");
    expect(item.skipped).toBeFalsy();
    expect(await tidarrFiles(tidarr).exists(tidarrPath(KARMA))).toBe(true);
  });

  test("Should download the track when the server's file is not visible to Tidarr", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    // Indexed by the server, but the library is not mounted where Tidarr looks
    fakeTidal.addTrack(KARMA);
    fakeSubsonic.addSong(songOf(KARMA));

    const api = tidarrApi(tidarr);
    await api.saveTrack(KARMA);
    const item = await api.waitForItem(String(KARMA.id));

    expect(item.status).toBe("finished");
    expect(item.skipped).toBeFalsy();
    expect(await tidarrFiles(tidarr).exists(tidarrPath(KARMA))).toBe(true);
    await expect.poll(() => tidarr.logs()).toContain("not visible to Tidarr");
  });

  test("Should skip the download when the server already has the song", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    fakeTidal.addTrack(KARMA);
    const files = tidarrFiles(tidarr);
    await subsonicGains(fakeSubsonic, tidarr, [KARMA]);
    await files.write(KARMA_IN_LIBRARY, "the file the library already has");

    const api = tidarrApi(tidarr);
    await api.saveTrack(KARMA);
    const item = await api.waitForItem(String(KARMA.id));

    expect(item.status).toBe("finished");
    expect(item.skipped).toBe(true);
    // tiddl was never started, nothing new landed in the library
    expect(await files.tiddlRuns()).toEqual([]);
    expect(await files.exists(tidarrPath(KARMA))).toBe(false);
    expect(await files.read(KARMA_IN_LIBRARY)).toBe("the file the library already has");
    // ...and the existing file's path is reported
    await expect
      .poll(() => tidarr.logs())
      .toContain(`Already in library, skipping: ${KARMA_IN_LIBRARY}`);
  });

  test("Should authenticate with a salted token and never send the password", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    fakeTidal.addTrack(KARMA);
    await subsonicGains(fakeSubsonic, tidarr, [KARMA]);

    const api = tidarrApi(tidarr);
    await api.saveTrack(KARMA);
    const item = await api.waitForItem(String(KARMA.id));

    expect(item.skipped).toBe(true); // the fake only answers a correct token
    const searches = fakeSubsonic.requests.filter((r) => r.endpoint === "search3");
    expect(searches.length).toBeGreaterThan(0);
    for (const { params } of searches) {
      expect(params.t).toMatch(/^[0-9a-f]{32}$/);
      expect(params.s).toBeTruthy();
      expect(params.p).toBeUndefined();
      expect(JSON.stringify(params)).not.toContain(FakeSubsonic.PASSWORD);
    }
  });

  test("Should match the song despite accents, case and edition suffixes", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const track = {
      id: 5002, artist: "BEYONCE", album: "Cafe Album", year: 2011,
      trackNumber: 1, title: "Cafe Del Mar (Remastered 2011)",
    };
    const relative = "Beyoncé/Café Album (2011)/01 - Café del Mar.flac";
    fakeTidal.addTrack(track);
    fakeSubsonic.addSong({ artist: "Beyoncé", title: "Café del Mar", path: relative });
    await tidarrFiles(tidarr).write(`/music/${relative}`);

    const api = tidarrApi(tidarr);
    await api.saveTrack(track);
    const item = await api.waitForItem(String(track.id));

    expect(item.skipped).toBe(true);
    expect(await tidarrFiles(tidarr).tiddlRuns()).toEqual([]);
    await expect.poll(() => tidarr.logs()).toContain(`skipping: /music/${relative}`);
  });

  test("Should match a song whose Tidal title carries an edition label like (Bonus Track)", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const track = {
      id: 5003, artist: "Kendrick Lamar", album: "good kid, m.A.A.d city (Deluxe)", year: 2012,
      trackNumber: 1, title: "The Recipe (Bonus Track)",
    };
    const relative = "Kendrick Lamar/[2012] good kid, m.A.A.d city/CD 02/01 - Kendrick Lamar - The Recipe.flac";
    fakeTidal.addTrack(track);
    fakeSubsonic.addSong({ artist: "Kendrick Lamar", title: "The Recipe", path: relative });
    await tidarrFiles(tidarr).write(`/music/${relative}`);

    const api = tidarrApi(tidarr);
    await api.saveTrack(track);
    const item = await api.waitForItem(String(track.id));

    expect(item.skipped).toBe(true);
    expect(await tidarrFiles(tidarr).tiddlRuns()).toEqual([]);
  });

  test("Should not treat a live version as the studio song", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const track = {
      id: 5004, artist: "Kendrick Lamar", album: "Live", year: 2013,
      trackNumber: 1, title: "The Recipe (Live)",
    };
    const relative = "Kendrick Lamar/Album/01 - The Recipe.flac";
    fakeTidal.addTrack(track);
    fakeSubsonic.addSong({ artist: "Kendrick Lamar", title: "The Recipe", path: relative });
    await tidarrFiles(tidarr).write(`/music/${relative}`);

    const api = tidarrApi(tidarr);
    await api.saveTrack(track);
    const item = await api.waitForItem(String(track.id));

    expect(item.skipped).not.toBe(true);
    expect(await tidarrFiles(tidarr).tiddlRuns()).toHaveLength(1);
  });

  test("Should match when the server credits several artists", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const track = {
      id: 5004, artist: "Daft Punk", album: "Random Access Memories", year: 2013,
      trackNumber: 8, title: "Get Lucky",
    };
    const relative = "Daft Punk/Random Access Memories (2013)/08 - Get Lucky.flac";
    fakeTidal.addTrack(track);
    fakeSubsonic.addSong({
      artist: "Daft Punk feat. Pharrell Williams & Nile Rodgers",
      title: "Get Lucky",
      path: relative,
    });
    await tidarrFiles(tidarr).write(`/music/${relative}`);

    const api = tidarrApi(tidarr);
    await api.saveTrack(track);
    const item = await api.waitForItem(String(track.id));

    expect(item.skipped).toBe(true);
  });

  test.describe("with the library mounted elsewhere in Tidarr", () => {
    test.use({ tidarrEnv: { SUBSONIC_MUSIC_PATH: "/shared/subsonic-library" } });

    test("Should resolve the server's relative path against SUBSONIC_MUSIC_PATH", async ({
      tidarr, fakeTidal, fakeSubsonic,
    }) => {
      fakeTidal.addTrack(KARMA);
      fakeSubsonic.addSong(songOf(KARMA));
      const there = `/shared/subsonic-library/${subsonicRelPath(KARMA)}`;
      await tidarrFiles(tidarr).write(there);

      const api = tidarrApi(tidarr);
      await api.saveTrack(KARMA);
      const item = await api.waitForItem(String(KARMA.id));

      expect(item.skipped).toBe(true);
      await expect.poll(() => tidarr.logs()).toContain(`skipping: ${there}`);
    });
  });

  test.describe("with a server that reports absolute paths", () => {
    test.use({
      tidarrEnv: { SUBSONIC_PATH_FROM: "/srv/music", SUBSONIC_PATH_TO: "/music" },
    });

    test("Should report the path as Tidarr sees it", async ({
      tidarr, fakeTidal, fakeSubsonic,
    }) => {
      fakeTidal.addTrack(KARMA);
      fakeSubsonic.addSong(songOf(KARMA, { path: `/srv/music/${subsonicRelPath(KARMA)}` }));
      await tidarrFiles(tidarr).write(KARMA_IN_LIBRARY);

      const api = tidarrApi(tidarr);
      await api.saveTrack(KARMA);
      const item = await api.waitForItem(String(KARMA.id));

      expect(item.skipped).toBe(true);
      await expect.poll(() => tidarr.logs()).toContain(`skipping: ${KARMA_IN_LIBRARY}`);
    });
  });

  test("Should keep going after a skip: only the missing track is downloaded", async ({
    tidarr, fakeTidal, fakeSubsonic,
  }) => {
    const wonderwall = {
      id: 5003, artist: "Oasis", album: "Morning Glory", year: 1995,
      trackNumber: 3, title: "Wonderwall",
    };
    fakeTidal.addTrack(KARMA);
    fakeTidal.addTrack(wonderwall);
    await subsonicGains(fakeSubsonic, tidarr, [KARMA]);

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
