// Runs the plugin in a real, temporary Aurral with a pretend Plex, using only Aurral's public API.
//   node compat/run.mjs [image]     (needs Docker, or CONTAINER_ENGINE=podman)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";

const IMAGE = process.argv[2] ?? "ghcr.io/lklynet/aurral:latest";
const ENGINE = process.env.CONTAINER_ENGINE ?? "docker";
const PORT = process.env.PORT ?? "3977";
const NAME = `aurral-compat-${process.pid}`;
const AURRAL = `http://127.0.0.1:${PORT}`;
const LOGIN = { username: "tester", password: "Temporary-Pass-4821" };
const ID = "unplayed-cleanup";
const repo = fileURLToPath(new URL("..", import.meta.url));
const daysAgo = (days) => Math.floor(Date.now() / 1000 - days * 86_400);
const engine = (...args) => execFileSync(ENGINE, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// All three are old enough to leave. Only the first has never been played.
const SONGS = [
  { title: "Forgotten Song", artist: "Journey", album: "Escape" },
  { title: "Played In Plex", artist: "Halsey", album: "Manic" },
  { title: "Played On Phone", artist: "Paramore", album: "Riot" },
];
const fileOf = ({ title, artist, album }) => `/music/${artist}/${album}/01 - ${title}.m4a`;

const plex = http.createServer((request, response) => {
  const { pathname } = new URL(request.url, "http://plex");
  let rows = [];
  if (pathname.endsWith("/sections")) rows = [{ type: "artist", key: "10", title: "Music" }];
  else if (pathname.includes("/history"))
    rows = [{ type: "track", title: SONGS[1].title, grandparentTitle: SONGS[1].artist, viewedAt: daysAgo(2) }];
  else if (!pathname.endsWith("/collections"))
    rows = SONGS.map(({ title, artist, album }, index) => ({
      title, grandparentTitle: artist, parentTitle: album, parentRatingKey: index + 1, addedAt: daysAgo(900), Media: [],
    }));
  response.setHeader("Content-Type", "application/json");
  const list = pathname.endsWith("/sections") ? { Directory: rows } : { Metadata: rows };
  response.end(JSON.stringify({ MediaContainer: { totalSize: rows.length, size: rows.length, ...list } }));
});

let token;
async function call(method, path, body) {
  const response = await fetch(`${AURRAL}/api${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
    ...(body && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** The API that phone apps such as Substreamer use. */
async function subsonic(method, extra = {}) {
  const query = new URLSearchParams({ u: LOGIN.username, p: LOGIN.password, v: "1.16.1", c: "compat", f: "json", ...extra });
  const response = await fetch(`${AURRAL}/rest/${method}.view?${query}`, { signal: AbortSignal.timeout(30_000) });
  const body = (await response.json())["subsonic-response"];
  if (body.status !== "ok") throw new Error(`${method}: ${body.error?.message}`);
  return body;
}

async function until(what, check, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < end) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${what}${last ? `: ${last.message}` : ""}`);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const filesLeft = () => engine("exec", NAME, "find", "/music", "-type", "f", "-not", "-path", "*/#recycle/*").trim().split("\n").filter(Boolean).sort();
const findSong = async (title) =>
  (await subsonic("search3", { query: title })).searchResult3?.song?.find((song) => song.title === title);

let failed = false;
try {
  await new Promise((resolve) => plex.listen(0, "127.0.0.1", resolve));
  // Everything stays inside the container, so nothing on this computer can be deleted.
  engine("create", "--name", NAME, "--network", "host", "-e", `PORT=${PORT}`, "-e", "LIBRARY_FOLDER=/music", IMAGE);
  engine("start", NAME);
  await until("Aurral to start", () => call("GET", "/health/live"));
  console.log("Aurral", (await call("GET", "/health")).appVersion);

  engine("exec", NAME, "mkdir", "-p", `/config/plugins/${ID}`);
  for (const file of ["manifest.json", "index.js", "lib"]) engine("cp", `${repo}/${file}`, `${NAME}:/config/plugins/${ID}/`);
  for (const song of SONGS) {
    const file = fileOf(song);
    const folder = file.slice(0, file.lastIndexOf("/"));
    engine("exec", NAME, "mkdir", "-p", folder);
    engine("exec", NAME, "ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", `sine=frequency=${300 + SONGS.indexOf(song) * 100}:duration=2`,
      "-c:a", "aac", "-metadata", `title=${song.title}`, "-metadata", `artist=${song.artist}`,
      "-metadata", `album_artist=${song.artist}`, "-metadata", `album=${song.album}`, file);
    engine("exec", NAME, "touch", `${folder}/album.nfo`, `${folder}/folder.jpg`);
  }
  engine("exec", NAME, "chmod", "-R", "a+rwX", "/music", "/config/plugins");
  engine("restart", NAME); // Aurral finds plugin folders when it starts.
  await until("Aurral to restart", () => call("GET", "/health/live"));

  await call("POST", "/onboarding/complete", { authUser: LOGIN.username, authPassword: LOGIN.password, downloadFolderPath: "/music" });
  token = (await call("POST", "/auth/login", LOGIN)).token;
  await subsonic("startScan", { fullScan: "true" });
  await until("the sample songs", async () => (await Promise.all(SONGS.map(({ title }) => findSong(title)))).every(Boolean));

  await call("PUT", `/plugins/${ID}`, {
    enabled: true,
    settings: { plexUrl: `http://127.0.0.1:${plex.address().port}`, plexToken: "x", graceDays: 0 },
  });
  await until("the plugin to load", async () => call("GET", `/plugins/${ID}/page?key=home`));
  await subsonic("scrobble", { id: (await findSong("Played On Phone")).id, submission: "true" });
  await new Promise((resolve) => setTimeout(resolve, 2000));

  const before = filesLeft();
  const check = () => call("POST", `/plugins/${ID}/actions/check`, { page: "home" });
  const page = async () => JSON.stringify(await call("GET", `/plugins/${ID}/page?key=home`));
  await check();
  await until("the list", async () => (await page()).includes("Escape"));
  assert.doesNotMatch(await page(), /Manic|Riot/, "a played song is on the list");
  assert.deepEqual(filesLeft(), before, "something was deleted while deleting is off");
  console.log("ok  lists only the unplayed song, and deletes nothing while deleting is off");

  engine("exec", NAME, "mkdir", "-p", "/music/#recycle");
  engine("exec", NAME, "chmod", "777", "/music/#recycle");
  await call("PUT", `/plugins/${ID}`, { settings: { deleteSongs: true, recycleFolder: "/music/#recycle" } });
  await check();
  await until("the unplayed song to go", () => !filesLeft().includes(fileOf(SONGS[0])));
  await new Promise((resolve) => setTimeout(resolve, 2000));
  assert.deepEqual(filesLeft(), before.filter((file) => !file.startsWith("/music/Journey/")));
  assert.throws(() => engine("exec", NAME, "test", "-d", "/music/Journey"));
  const recycled = engine("exec", NAME, "find", "/music/#recycle", "-name", "*.m4a", "-size", "+0").trim();
  assert.match(recycled, /^\/music\/#recycle\/\.aurral-unplayed-cleanup\/[\d-]{10}\/Journey\/Escape\/01 - Forgotten Song\.m4a$/);
  console.log("ok  moves the deleted song to the recycle folder");
  await subsonic("startScan", { fullScan: "true" });
  await wait(1000);
  await until("the scan to end", async () => !(await subsonic("getScanStatus")).scanStatus.scanning);
  assert.equal(await findSong(SONGS[0].title), undefined, "Aurral added the recycled song again");
  assert.ok(await findSong(SONGS[1].title), "the scan lost a song that was kept");
  console.log("ok  Aurral doesn't add the recycled song again");
  console.log("ok  deletes the unplayed song and its folder, and keeps songs played in Plex or a phone app");
} catch (error) {
  failed = true;
  console.error(`FAILED with ${IMAGE}:`, error.message);
  try {
    console.error(execFileSync("sh", ["-c", `${ENGINE} logs --tail 40 ${NAME} 2>&1`], { encoding: "utf8" }));
  } catch {}
} finally {
  try { engine("rm", "-f", "-v", NAME); } catch {}
  plex.close();
}
process.exit(failed ? 1 : 0);
