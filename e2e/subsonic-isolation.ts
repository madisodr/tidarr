/* eslint-disable react-hooks/rules-of-hooks */
import { test as base } from "@playwright/test";
import * as fs from "fs";
import * as path from "path";
import { GenericContainer, Wait } from "testcontainers";

import { loadE2EEnv } from "./test-isolation";
import { FakeSubsonic } from "./tests/utils/fakeSubsonic";
import { FakeTidal } from "./tests/utils/fakeTidal";
import type { TidarrHandle } from "./tests/utils/subsonicHelpers";

/**
 * Fixtures for the Subsonic tests. Each test gets:
 *  - fakeTidal:  a fake Tidal API (playlists, tracks, temporary playlists)
 *  - fakeSubsonic: a fake Subsonic server (Navidrome and the like)
 *  - tidarr:     a fresh Tidarr container wired to both, with a stand-in
 *                `tiddl` binary, so the real queue, sync, post-processing and
 *                Subsonic code run end to end without touching the internet.
 *
 * Change the container's environment for a group of tests with
 *   test.use({ tidarrEnv: { SUBSONIC_RECONCILE_DELETE: null, ... } })
 * where `null` removes a variable. The values $FAKE_SUBSONIC_URL, _USER and
 * _PASSWORD stand for the fake server's address and login.
 */

type Fixtures = {
  fakeTidal: FakeTidal;
  fakeSubsonic: FakeSubsonic;
  tidarr: TidarrHandle;
};

type Options = {
  tidarrEnv: Record<string, string | null>;
};

// The Playwright worker is the host: the container reaches the fakes through it
const HOST = "host.docker.internal";

const FAKE_TIDDL = path.resolve(__dirname, "tests/utils/fake-tiddl.py");

const FAKE_TIDAL_AUTH = {
  token: "fake-token",
  refresh_token: "fake-refresh-token",
  expires_at: 4102444800, // year 2100
  user_id: "192283714",
  country_code: "XX",
};

export const test = base.extend<Fixtures & Options>({
  tidarrEnv: [{}, { option: true }],

  fakeTidal: async ({}, use) => {
    const server = new FakeTidal();
    await server.start();
    await use(server);
    await server.stop();
  },

  fakeSubsonic: async ({}, use) => {
    const server = new FakeSubsonic();
    await server.start();
    await use(server);
    await server.stop();
  },

  tidarr: [
    async ({ tidarrEnv, fakeTidal, fakeSubsonic }, use) => {
      const env = loadE2EEnv(".env.e2e.subsonic");
      Object.assign(env, {
        TIDAL_API_URL: `http://${HOST}:${fakeTidal.port}`,
        TIDAL_OPENAPI_URL: `http://${HOST}:${fakeTidal.port}`,
        SUBSONIC_URL: `http://${HOST}:${fakeSubsonic.port}`,
        SUBSONIC_USER: FakeSubsonic.USER,
        SUBSONIC_PASSWORD: FakeSubsonic.PASSWORD,
      });
      // Values may refer to the fake server, whose address is only known here
      const fake: Record<string, string> = {
        $FAKE_SUBSONIC_URL: `http://${HOST}:${fakeSubsonic.port}`,
        $FAKE_SUBSONIC_USER: FakeSubsonic.USER,
        $FAKE_SUBSONIC_PASSWORD: FakeSubsonic.PASSWORD,
      };
      for (const [key, value] of Object.entries(tidarrEnv)) {
        if (value === null) delete env[key];
        else env[key] = fake[value] ?? value;
      }

      const output: string[] = [];
      const container = await new GenericContainer("tidarr-prod")
        .withExposedPorts(8484)
        .withEnvironment(env)
        .withExtraHosts([{ host: HOST, ipAddress: "host-gateway" }])
        .withCopyContentToContainer([
          // Replaces the real tiddl: the backend spawns "tiddl" by name
          { content: fs.readFileSync(FAKE_TIDDL), target: "/usr/local/bin/tiddl", mode: 0o755 },
          { content: JSON.stringify(FAKE_TIDAL_AUTH), target: "/shared/.tiddl/auth.json", mode: 0o644 },
        ])
        .withLogConsumer((stream) => {
          stream.on("data", (chunk) => output.push(String(chunk)));
        })
        .withWaitStrategy(Wait.forHttp("/", 8484).forStatusCode(200))
        .withStartupTimeout(120_000)
        .start();

      const uid = env.PUID ?? "0";
      const gid = env.PGID ?? uid;

      // The library: Tidarr copies downloads here and the Subsonic library keeps its files here
      await container.exec([
        "sh", "-c", `mkdir -p /music && chown ${uid}:${gid} /music`,
      ]);

      const url = `http://localhost:${container.getMappedPort(8484)}`;

      // /api/settings loads the tiddl config + auth the backend works from
      for (let i = 0; i < 40; i++) {
        const settings = await fetch(`${url}/api/settings`)
          .then((r) => r.json())
          .catch(() => null);
        if (settings?.tiddl_config?.auth?.token) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }

      await use({
        url,
        logs: () => output.join(""),
        exec: async (command) => {
          const { output: text, exitCode } = await container.exec(
            ["sh", "-c", command],
            { user: `${uid}:${gid}` },
          );
          return { output: text, exitCode };
        },
      });

      await container.stop();
    },
    { timeout: 120_000 },
  ],
});

export { expect } from "@playwright/test";
