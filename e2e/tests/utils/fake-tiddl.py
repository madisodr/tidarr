#!/usr/bin/env python3
"""Stand-in for the real `tiddl` CLI, used by the Lidarr e2e tests.

The e2e fixture copies this file over /usr/local/bin/tiddl in the Tidarr
container, so the backend spawns it exactly like the real binary. It reads
playlists and tracks from the fake Tidal API (TIDAL_API_URL) and writes files
the way tiddl does with Tidarr's default config:

  <path>/<artist>/<year> - <album>/<NN>. <title>.flac
  <path>/<m3u playlist template>.m3u   (absolute paths, like real tiddl)

Every download is appended as one JSON line to /shared/fake-tiddl.log so tests
can tell exactly what was (and was not) downloaded.
"""
import json
import os
import re
import sys
import urllib.request

API = os.environ.get("TIDAL_API_URL", "").rstrip("/")
LOG = os.environ.get("FAKE_TIDDL_LOG", "/shared/fake-tiddl.log")
CONFIG = "/shared/.tiddl/config.toml"


def get(path):
    with urllib.request.urlopen(API + path, timeout=15) as response:
        return json.load(response)


def safe(name):
    return re.sub(r'[\\/:*?"<>|]', "_", name)


def section(text, name):
    match = re.search(r"^\[%s\]\s*$(.*?)(?=^\[|\Z)" % re.escape(name), text, re.M | re.S)
    return match.group(1) if match else ""


def m3u_settings():
    try:
        text = open(CONFIG, encoding="utf-8").read()
    except OSError:
        return False, "Playlists/{playlist.title}"
    save = re.search(r"^save\s*=\s*true", section(text, "m3u"), re.M) is not None
    template = re.search(r'^playlist\s*=\s*"(.*?)"', section(text, "m3u.templates"), re.M)
    return save, (template.group(1) if template else "Playlists/{playlist.title}")


def write_track(dest, track):
    artist = track["artists"][0]["name"]
    year = (track["album"].get("releaseDate") or "0000")[:4]
    title = track["title"] + (" (%s)" % track["version"] if track.get("version") else "")
    path = os.path.join(
        dest,
        safe(artist),
        "%s - %s" % (year, safe(track["album"]["title"])),
        "%02d. %s.flac" % (track["trackNumber"], safe(title)),
    )
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("fake-tiddl:%s\n" % track["id"])
    return path, artist, title


def main():
    args = sys.argv[1:]
    # `tiddl auth login|refresh|logout` and anything else: succeed quietly
    if not args or args[0] != "download" or "url" not in args:
        return 0

    dest = args[args.index("--path") + 1]
    kind, ident = args[args.index("url") + 1].split("/", 1)
    entry = {"url": "%s/%s" % (kind, ident), "kind": kind, "tracks": []}

    if kind == "track":
        track = get("/v1/tracks/%s?countryCode=XX" % ident)
        write_track(dest, track)
        entry["tracks"].append(track["id"])
    elif kind == "playlist":
        playlist = get("/v1/playlists/%s?countryCode=XX" % ident)
        items = get("/v1/playlists/%s/items?countryCode=XX&limit=100&offset=0" % ident)["items"]
        lines = ["#EXTM3U"]
        for item in items:
            path, artist, title = write_track(dest, item["item"])
            entry["tracks"].append(item["item"]["id"])
            lines += ["#EXTINF:%d,%s - %s" % (item["item"].get("duration", -1), artist, title), path]
        save, template = m3u_settings()
        entry["playlist_title"] = playlist["title"]
        if save:
            m3u = os.path.join(dest, template.replace("{type}", "playlist").replace("{playlist.title}", safe(playlist["title"])) + ".m3u")
            os.makedirs(os.path.dirname(m3u), exist_ok=True)
            with open(m3u, "w", encoding="utf-8") as handle:
                handle.write("\n".join(lines) + "\n")
    else:
        sys.stderr.write("fake-tiddl: unsupported url %s\n" % args[args.index("url") + 1])
        return 1

    with open(LOG, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(entry) + "\n")
    print("Downloaded %d file(s)" % len(entry["tracks"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
