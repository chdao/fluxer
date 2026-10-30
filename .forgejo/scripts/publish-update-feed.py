#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Promote one desktop build to the self-hosted auto-update feed.

The installed apps read their updates from FLUXER_UPDATE_BASE_URL, a flat
directory that is the asset list of one Forgejo release with a fixed tag
(e.g. .../releases/download/desktop-latest). This copies the feed files of the
per-build release desktop-<version> into it:

  Windows (Velopack):  <packId>-<version>-full.nupkg, then releases.win.json
  Windows (manual):    latest-win32-x64.json (portable zip / Setup.exe links)
  Linux (AppImage):    latest-linux-x64.json -> AppImage of desktop-<version>

Order matters: a Velopack feed must never list a package that is not uploaded
yet, so the package goes first, the feed json replaces the old one with an
upload-under-a-temporary-name + rename, and stale packages are deleted last.
A platform whose feed already lists a newer version is left alone.

Usage: publish-update-feed.py <version>
Env:   RELEASE_TOKEN, GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_SHA,
       FLUXER_UPDATE_BASE_URL; FEED_DRY_RUN=1 only reads and prints what it
       would upload (the generated files are kept in FEED_DRY_RUN_DIR).
"""

from __future__ import annotations

import datetime
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request

FEED_RELEASE_NAME = "Desktop auto-update feed (not a release)"
FEED_RELEASE_BODY = (
    "Machine-read update feed for the Fluxer desktop app built from this fork. "
    "Installed apps (Windows Setup.exe installs and the Linux AppImage) download "
    "their updates from these files, which every desktop build replaces.\n\n"
    "To install Fluxer, download from the newest **Fluxer Desktop <version>** "
    "release instead; do not delete or edit this release."
)

API = os.environ["GITHUB_API_URL"].rstrip("/") + "/repos/" + os.environ["GITHUB_REPOSITORY"]
TOKEN = os.environ.get("RELEASE_TOKEN", "")
AUTH = {"Authorization": f"token {TOKEN}"} if TOKEN else {}
DRY_RUN = os.environ.get("FEED_DRY_RUN") == "1"


def log(message: str) -> None:
    print(message, flush=True)


def request(method: str, url: str, body: dict | None = None) -> object | None:
    data = None
    headers = dict(AUTH)
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    with urllib.request.urlopen(req, timeout=120) as response:
        payload = response.read()
    return json.loads(payload) if payload else None


def get_release(tag: str) -> dict | None:
    try:
        return request("GET", f"{API}/releases/tags/{urllib.parse.quote(tag)}")  # type: ignore[return-value]
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return None
        raise


def download(url: str, path: str) -> None:
    auth = ["-H", f"Authorization: token {TOKEN}"] if TOKEN else []
    subprocess.run(["curl", "-sSfL", "--retry", "3", *auth, "-o", path, url], check=True)


def fetch_json(url: str) -> object:
    req = urllib.request.Request(url, headers=AUTH)
    with urllib.request.urlopen(req, timeout=120) as response:
        return json.loads(response.read())


def sha256_of(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def version_key(version: str) -> tuple[int, ...]:
    core = version.split("+", 1)[0].split("-", 1)[0]
    return tuple(int(part) for part in core.split("."))


class Feed:
    def __init__(self, release: dict) -> None:
        self.release = release
        # Uploads go to the canonical API base Forgejo reports for the release:
        # the runner-internal route drops large upload bodies.
        self.upload_base = release.get("url") or f"{API}/releases/{release['id']}"
        self.refresh()

    def refresh(self) -> None:
        if self.release.get("id") is None:
            self.assets = {}
            return
        self.release = request("GET", f"{API}/releases/{self.release['id']}")  # type: ignore[assignment]
        self.assets = {asset["name"]: asset for asset in self.release.get("assets", [])}

    def upload(self, path: str, name: str) -> None:
        log(f"  upload {name} ({os.path.getsize(path)} bytes)")
        if DRY_RUN:
            return
        for attempt in range(1, 4):
            result = subprocess.run(
                [
                    "curl", "-sS", "-X", "POST", "-H", f"Authorization: token {TOKEN}",
                    "-F", f"attachment=@{path}", "-w", "\nHTTP_STATUS:%{http_code}", "--max-time", "900",
                    f"{self.upload_base}/assets?name={urllib.parse.quote(name)}",
                ],
                capture_output=True,
                text=True,
            )
            status = result.stdout.rsplit("HTTP_STATUS:", 1)[-1].strip()
            if result.returncode == 0 and status == "201":
                self.refresh()
                return
            log(f"  upload attempt {attempt} failed (curl rc={result.returncode}, HTTP {status}): {result.stdout[:300]}{result.stderr[:300]}")
        raise RuntimeError(f"upload of {name} failed")

    def delete(self, name: str) -> None:
        asset = self.assets.get(name)
        if asset is None:
            return
        log(f"  delete {name}")
        if DRY_RUN:
            return
        request("DELETE", f"{API}/releases/{self.release['id']}/assets/{asset['id']}")
        self.refresh()

    def rename(self, old: str, new: str) -> None:
        asset = self.assets[old]
        request("PATCH", f"{API}/releases/{self.release['id']}/assets/{asset['id']}", {"name": new})
        self.refresh()

    def replace(self, path: str, name: str) -> None:
        """Swap a small file in with only a moment where it is missing."""
        if DRY_RUN:
            log(f"  replace {name} with:\n{open(path, encoding='utf-8').read()}")
            return
        staging = f"{name}.next"
        self.delete(staging)
        self.upload(path, staging)
        self.delete(name)
        try:
            self.rename(staging, name)
            log(f"  {staging} -> {name}")
        except urllib.error.HTTPError as error:
            log(f"  rename failed (HTTP {error.code}), uploading {name} directly")
            self.delete(staging)
            self.upload(path, name)


def ensure_feed_release(tag: str) -> dict:
    release = get_release(tag)
    if release is not None:
        return release
    log(f"Creating the feed release {tag}")
    if DRY_RUN:
        return {"id": None, "assets": []}
    return request(  # type: ignore[return-value]
        "POST",
        f"{API}/releases",
        {
            "tag_name": tag,
            "target_commitish": os.environ.get("GITHUB_SHA", ""),
            "name": FEED_RELEASE_NAME,
            "body": FEED_RELEASE_BODY,
            "prerelease": True,
        },
    )


def published_feed_version(feed: Feed, name: str, work: str) -> str | None:
    asset = feed.assets.get(name)
    if asset is None:
        return None
    try:
        payload = fetch_json(asset["browser_download_url"])
    except Exception as error:  # noqa: BLE001 - a broken old feed file is replaced anyway
        log(f"  could not read the current {name}: {error}")
        return None
    if isinstance(payload, dict) and isinstance(payload.get("version"), str):
        return payload["version"]
    if isinstance(payload, dict) and isinstance(payload.get("Assets"), list):
        versions = [entry.get("Version") for entry in payload["Assets"] if isinstance(entry, dict)]
        versions = [v for v in versions if isinstance(v, str)]
        return max(versions, key=version_key) if versions else None
    return None


def is_older_than_feed(version: str, current: str | None) -> bool:
    if current is None:
        return False
    try:
        return version_key(version) < version_key(current)
    except ValueError:
        return False


def write_json(path: str, payload: dict) -> None:
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, indent=2)
        handle.write("\n")


def publish_windows(version: str, source: dict, feed: Feed, work: str, pub_date: str) -> None:
    assets = {asset["name"]: asset for asset in source.get("assets", [])}
    feed_json_name = next((name for name in assets if re.fullmatch(r"releases\.[A-Za-z0-9_-]+\.json", name)), None)
    if feed_json_name is None:
        log("Windows: no Velopack feed in this build, skipped")
        return
    current = published_feed_version(feed, feed_json_name, work)
    if is_older_than_feed(version, current):
        log(f"Windows: the feed already serves {current}, newer than {version}, skipped")
        return
    log(f"Windows: publishing {version} ({feed_json_name})")
    feed_json_path = os.path.join(work, feed_json_name)
    download(assets[feed_json_name]["browser_download_url"], feed_json_path)
    with open(feed_json_path, encoding="utf-8") as handle:
        velopack_feed = json.load(handle)
    entries = velopack_feed.get("Assets") if isinstance(velopack_feed, dict) else None
    if not entries:
        raise RuntimeError(f"{feed_json_name} lists no packages")
    referenced = set()
    for entry in entries:
        name = entry["FileName"]
        referenced.add(name)
        if entry.get("Version") != version:
            raise RuntimeError(f"{feed_json_name} lists {name} at version {entry.get('Version')}, expected {version}")
        if name not in assets:
            raise RuntimeError(f"{name} is listed in {feed_json_name} but not attached to desktop-{version}")
        existing = feed.assets.get(name)
        if existing is not None and existing.get("size") == entry.get("Size"):
            log(f"  {name} already in the feed")
            continue
        path = os.path.join(work, name)
        download(assets[name]["browser_download_url"], path)
        if os.path.getsize(path) != entry.get("Size"):
            raise RuntimeError(f"{name} is {os.path.getsize(path)} bytes, the feed says {entry.get('Size')}")
        expected = (entry.get("SHA256") or "").lower()
        if expected and sha256_of(path) != expected:
            raise RuntimeError(f"{name} does not match the SHA256 in {feed_json_name}")
        feed.delete(name)
        feed.upload(path, name)
        os.remove(path)
    feed.replace(feed_json_path, feed_json_name)

    files = {}
    for name, asset in assets.items():
        if name.endswith("-win-x64-Setup.exe"):
            files["setup"] = {"url": asset["browser_download_url"]}
        elif name.endswith("-portable-win-x64.zip"):
            files["zip"] = {"url": asset["browser_download_url"]}
    manifest_path = os.path.join(work, "latest-win32-x64.json")
    write_json(manifest_path, {"version": version, "pub_date": pub_date, "files": files})
    feed.replace(manifest_path, "latest-win32-x64.json")

    for name in list(feed.assets):
        if name.endswith(".nupkg") and name not in referenced:
            feed.delete(name)


def publish_linux(version: str, source: dict, feed: Feed, work: str, pub_date: str) -> None:
    assets = {asset["name"]: asset for asset in source.get("assets", [])}
    appimage = next((name for name in assets if name.endswith("-linux-x86_64.AppImage")), None)
    sums = assets.get("SHA256SUMS.linux-x64.txt")
    if appimage is None or sums is None:
        log("Linux: no AppImage in this build, skipped")
        return
    manifest_name = "latest-linux-x64.json"
    current = published_feed_version(feed, manifest_name, work)
    if is_older_than_feed(version, current):
        log(f"Linux: the feed already serves {current}, newer than {version}, skipped")
        return
    sums_path = os.path.join(work, "SHA256SUMS.linux-x64.txt")
    download(sums["browser_download_url"], sums_path)
    sha256 = None
    with open(sums_path, encoding="utf-8") as handle:
        for line in handle:
            parts = line.split()
            if len(parts) == 2 and parts[1].lstrip("*") == appimage:
                sha256 = parts[0].lower()
    if sha256 is None or not re.fullmatch(r"[0-9a-f]{64}", sha256):
        raise RuntimeError(f"SHA256SUMS.linux-x64.txt has no checksum for {appimage}")
    log(f"Linux: publishing {version} ({appimage})")
    manifest_path = os.path.join(work, manifest_name)
    write_json(
        manifest_path,
        {
            "version": version,
            "pub_date": pub_date,
            "files": {"appimage": {"url": assets[appimage]["browser_download_url"], "sha256": sha256}},
        },
    )
    feed.replace(manifest_path, manifest_name)


def main() -> int:
    version = sys.argv[1]
    feed_url = os.environ.get("FLUXER_UPDATE_BASE_URL", "").strip().rstrip("/")
    if not feed_url:
        log("No FLUXER_UPDATE_BASE_URL, nothing to publish")
        return 0
    source = get_release(f"desktop-{version}")
    if source is None:
        raise RuntimeError(f"release desktop-{version} not found")
    repo_url = source["html_url"].split("/releases/tag/", 1)[0]
    prefix = f"{repo_url}/releases/download/"
    feed_tag = feed_url[len(prefix):] if feed_url.startswith(prefix) else ""
    if not feed_tag or "/" in feed_tag:
        log(f"::warning::FLUXER_UPDATE_BASE_URL {feed_url} is not a release of this repo ({prefix}<tag>), not publishing")
        return 0
    feed = Feed(ensure_feed_release(urllib.parse.unquote(feed_tag)))
    pub_date = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    keep = os.environ.get("FEED_DRY_RUN_DIR") if DRY_RUN else None
    with tempfile.TemporaryDirectory() as scratch:
        work = keep or scratch
        os.makedirs(work, exist_ok=True)
        publish_windows(version, source, feed, work, pub_date)
        publish_linux(version, source, feed, work, pub_date)
    log(f"Feed {feed_url}: " + ", ".join(sorted(feed.assets)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
