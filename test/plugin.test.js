import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import plugin from "../index.js";

const DAY = 86_400_000;
const ago = (days) => Math.floor((Date.now() - days * DAY) / 1000);
let dataFolder, server, origin, library, songs, plexPlays, tautulliPlays, deleted, used, broken, onDelete;

const song = (id, title, artist, added, extra = {}) => {
  library.push({ libraryTrackId: id, id: String(id), title, artist, album: "Album" });
  songs.push({ title, grandparentTitle: artist, parentTitle: "Album", addedAt: ago(added), Media: [{ Part: [{ size: 4e6 }] }], ...extra });
};
const settings = (extra) => ({ plexUrl: `${origin}/plex/`, plexToken: "p", tautulliUrl: `${origin}/tautulli`, tautulliKey: "t", unplayedDays: 365, graceDays: 30, deleteSongs: false, maxPerRun: 500, ...extra });
const input = (extra) => ({ settings: settings(extra), dataFolder, api: { url: `${origin}/api`, key: "a" }, user: { role: "admin" } });
const state = async () => JSON.parse(await readFile(path.join(dataFolder, "state.json"), "utf8"));
const leaving = async () => Object.values((await state()).leaving).map((s) => s.title).sort();
const now = { graceDays: 0, deleteSongs: true };

beforeEach(async () => {
  dataFolder = await mkdtemp(path.join(os.tmpdir(), "cleanup-"));
  library = []; songs = []; deleted = []; used = new Set(); broken = null; onDelete = null;
  plexPlays = [{ type: "track", title: "Loved", grandparentTitle: "Halsey", viewedAt: ago(5) }];
  tautulliPlays = [{ title: "Older Play", grandparent_title: "Ado", date: ago(100) }];
  server = http.createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    const url = new URL(req.url, "http://x");
    const send = (code, value) => res.writeHead(code).end(JSON.stringify(value));
    if (broken && url.pathname.startsWith(broken)) return send(500, {});
    if (url.pathname.startsWith("/plex")) {
      const start = Number(url.searchParams.get("X-Plex-Container-Start"));
      const all = url.pathname.endsWith("/sections") ? [{ type: "movie", key: 1 }, { type: "artist", key: 10 }] : url.pathname.includes("history") ? plexPlays : songs;
      const rows = all.slice(start, start + 2); // small pages, to test paging
      return send(200, { MediaContainer: { totalSize: all.length, size: rows.length, Metadata: rows } });
    }
    if (url.pathname.startsWith("/tautulli")) return send(200, { response: { result: "success", data: { recordsFiltered: tautulliPlays.length, data: tautulliPlays.slice(Number(url.searchParams.get("start"))) } } });
    if (url.pathname.endsWith("/queue")) { const { offset } = JSON.parse(body); return send(200, { tracks: library.slice(offset, offset + 100), hasMore: library.length > offset + 100 }); }
    const id = Number(url.pathname.split("/")[4]);
    if (url.pathname.endsWith("/usage")) return send(200, { playlists: 0, otherPlaylists: used.has(id) ? 1 : 0, favoritedByMe: false, otherFavorites: 0 });
    if (req.method === "DELETE") { deleted.push(id); onDelete?.(); return send(200, {}); }
    send(404, {});
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${server.address().port}`;
  song(1, "Loved", "Halsey", 900); song(2, "Older Play", "Ado", 900); song(3, "Forgotten", "Journey", 900); song(4, "New", "Queen", 10);
});
afterEach(async () => { server.closeAllConnections(); await new Promise((d) => server.close(d)); await rm(dataFolder, { recursive: true, force: true }); });

test("lists only old songs nobody played, and deletes nothing by default", async () => {
  await plugin.scheduled(input({ graceDays: 0 }));
  assert.deepEqual(await leaving(), ["Forgotten"]);
  assert.deepEqual(deleted, []);
});
test("waits for the grace period, then deletes", async () => {
  await plugin.scheduled(input({ deleteSongs: true }));
  assert.deepEqual(deleted, []);
  await plugin.scheduled(input(now));
  assert.deepEqual(deleted, [3]);
  assert.deepEqual(await leaving(), []);
});
test("a play in Aurral takes a song off the list", async () => {
  await plugin.scheduled(input());
  await plugin.events["track.played"]({ dataFolder, track: { title: "Forgotten", artist: "Journey" }, playedAt: Date.now() });
  assert.deepEqual(await leaving(), []);
  await plugin.scheduled(input(now));
  assert.deepEqual(deleted, []);
});
test("changes nothing when any source fails or is empty", async () => {
  for (const route of ["/plex/library", "/plex/status", "/tautulli", "/api/library/tracks/queue"]) {
    broken = route;
    await assert.rejects(plugin.scheduled(input(now)), /500/, route);
  }
  broken = null;
  const saved = plexPlays; plexPlays = [];
  await assert.rejects(plugin.scheduled(input(now)), /no music plays/);
  plexPlays = saved; tautulliPlays = [];
  await assert.rejects(plugin.scheduled(input(now)), /no music plays/);
  assert.deepEqual(deleted, []);
});
test("keeps songs in Aurral playlists or favorites, rated songs and songs Plex doesn't know", async () => {
  used.add(3);
  song(5, "Rated", "Toto", 900, { userRating: 8 });
  library.push({ libraryTrackId: 6, title: "Unknown", artist: "Nobody", album: "Album" });
  await plugin.scheduled(input(now));
  assert.deepEqual(deleted, []);
  assert.equal((await state()).last.unmatched, 1);
});
test("Keep protects an artist until it is undone", async () => {
  await plugin.scheduled(input());
  await plugin.actions.keep({ dataFolder, payload: { artist: "Journey" } });
  assert.deepEqual(await leaving(), []);
  await plugin.scheduled(input(now));
  assert.deepEqual(deleted, []);
  await plugin.actions.unkeep({ dataFolder, payload: { artist: "Journey" } });
  await plugin.scheduled(input(now));
  assert.deepEqual(deleted, [3]);
});
test("matches plays filed under the album artist, and non-Latin titles", async () => {
  song(7, "Duet", "Khalid", 900, { grandparentTitle: "Various Artists", originalTitle: "Khalid" });
  plexPlays.push({ type: "track", title: "Duet", grandparentTitle: "Various Artists", viewedAt: ago(3) });
  song(8, "うっせぇわ", "Ado", 900); song(9, "唱", "Ado", 900);
  plexPlays.push({ type: "track", title: "うっせぇわ", grandparentTitle: "Ado", viewedAt: ago(3) });
  await plugin.scheduled(input());
  assert.deepEqual(await leaving(), ["Forgotten", "唱"]);
});
test("respects the daily limit", async () => {
  for (let id = 20; id < 30; id += 1) song(id, `Song ${id}`, "Old Band", 900);
  await plugin.scheduled(input({ ...now, maxPerRun: 4 }));
  assert.equal(deleted.length, 4);
  assert.equal((await leaving()).length, 7);
});
test("the page is for admins and keys never reach an error", async () => {
  await plugin.scheduled(input());
  assert.equal(await plugin.page({ ...input(), user: { role: "user" }, page: "home" }), null);
  const page = await plugin.page({ ...input(), page: "home" });
  assert.equal(page.sections[1].items[0].title, "Journey");
  server.closeAllConnections();
  await assert.rejects(plugin.test({ settings: settings({ plexUrl: "http://127.0.0.1:1", tautulliUrl: "http://127.0.0.1:1", tautulliKey: "SECRET", plexToken: "SECRET" }) }), (e) => !e.message.includes("SECRET"));
});
test("needs Plex details, and both or neither Tautulli details", async () => {
  await assert.rejects(plugin.test({ settings: settings({ plexToken: "" }) }), /Plex URL and token/);
  await assert.rejects(plugin.test({ settings: settings({ tautulliKey: "" }) }), /both/);
  assert.match((await plugin.test({ settings: settings() })).message, /1 music library, 1 play\. Tautulli: 1 play/);
});
test("by default, songs are listed after 335 days and deleted after 30 more", async () => {
  const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url)));
  const defaults = Object.fromEntries(manifest.settings.map((s) => [s.key, s.default]));
  assert.equal(defaults.unplayedDays + defaults.graceDays, 365);
  song(40, "Day 334", "Old Band", 334); song(41, "Day 336", "Old Band", 336);
  for (const unplayedDays of [defaults.unplayedDays, undefined]) {
    await plugin.scheduled(input({ unplayedDays }));
    assert.deepEqual(await leaving(), ["Day 336", "Forgotten"]);
  }
});
test("0 removes the daily limit", async () => {
  for (let id = 1000; id < 1600; id += 1) song(id, `Song ${id}`, "Old Band", 900);
  await plugin.scheduled(input({ ...now, maxPerRun: 0 }));
  assert.equal(deleted.length, 601);
});
test("stops before Aurral's time limit and continues at the next check", async (t) => {
  for (let id = 20; id < 25; id += 1) song(id, `Song ${id}`, "Old Band", 900);
  const real = Date.now;
  let skipped = 0;
  t.mock.method(Date, "now", () => real() + skipped);
  onDelete = () => { skipped += 3 * 60_000; };
  await plugin.scheduled(input({ ...now, maxPerRun: 0 }));
  assert.equal(deleted.length, 3);
  assert.equal((await leaving()).length, 3);
  library = library.filter((track) => !deleted.includes(track.libraryTrackId));
  await plugin.scheduled(input({ ...now, maxPerRun: 0 }));
  assert.equal(deleted.length, 6);
});
test("the settings page shows every number's default", async () => {
  const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url)));
  for (const setting of manifest.settings.filter((s) => s.type === "number")) {
    assert.equal(setting.placeholder, String(setting.default), setting.key);
    assert.ok(setting.help.startsWith(`Default: ${setting.default}.`), setting.key);
  }
});
