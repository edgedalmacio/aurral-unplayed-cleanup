import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import plugin from "../index.js";

const DAY = 86_400_000;
const ago = (days) => Math.floor((Date.now() - days * DAY) / 1000);
let noAnswer = false;
let dataFolder, server, origin, library, songs, plexPlays, tautulliPlays, deleted, used, broken, onDelete, collections, plexWrites, files, lookups, allowed;

const song = (id, title, artist, added, extra = {}) => {
  library.push({ libraryTrackId: id, id: String(id), title, artist, album: "Album" });
  songs.push({ title, grandparentTitle: artist, parentTitle: "Album", parentRatingKey: 100 + id, addedAt: ago(added), Media: [{ Part: [{ size: 4e6 }] }], ...extra });
};
const settings = (extra) => ({ plexUrl: `${origin}/plex/`, plexToken: "p", tautulliUrl: `${origin}/tautulli`, tautulliKey: "t", unplayedDays: 365, graceDays: 30, deleteSongs: false, maxPerRun: 500, ...extra });
const input = (extra) => ({ settings: settings(extra), dataFolder, libraryFolder: dataFolder, api: { url: `${origin}/api`, key: "a" }, user: { role: "admin" } });
const state = async () => JSON.parse(await readFile(path.join(dataFolder, "state.json"), "utf8"));
const leaving = async () => Object.values((await state()).leaving).map((s) => s.title).sort();
const now = { graceDays: 0, deleteSongs: true };

beforeEach(async () => {
  dataFolder = await mkdtemp(path.join(os.tmpdir(), "cleanup-"));
  library = []; songs = []; deleted = []; used = new Set(); broken = null; onDelete = null; noAnswer = false; plexWrites = []; files = {}; lookups = []; allowed = Infinity;
  collections = [{ ratingKey: 1, title: "Mine by hand", items: ["5"] }];
  plexPlays = [{ type: "track", title: "Loved", grandparentTitle: "Halsey", viewedAt: ago(5) }];
  tautulliPlays = [{ title: "Older Play", grandparent_title: "Ado", date: ago(100) }];
  server = http.createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    const url = new URL(req.url, "http://x");
    const send = (code, value) => res.writeHead(code).end(JSON.stringify(value));
    if (broken && url.pathname.startsWith(broken)) return send(500, {});
    if (url.pathname.startsWith("/plex")) {
      const [, id, items, item] = url.pathname.match(/\/library\/collections(?:\/(\d+))?(?:\/(items|children))?(?:\/(\d+))?$/) ?? [];
      const target = collections.find((entry) => String(entry.ratingKey) === id);
      if (req.method !== "GET") {
        plexWrites.push(`${req.method} ${id ?? ""}`.trim());
        if (req.method === "POST") { const made = { ratingKey: 900 + collections.length, title: url.searchParams.get("title"), items: [] }; collections.push(made); return send(200, { MediaContainer: { Metadata: [made] } }); }
        if (req.method === "PUT") target.items.push(...url.searchParams.get("uri").split("/metadata/")[1].split(","));
        else if (items) target.items = target.items.filter((entry) => entry !== item);
        else collections = collections.filter((entry) => entry !== target);
        return res.writeHead(200).end();
      }
      if (url.pathname.endsWith("/identity")) return send(200, { MediaContainer: { machineIdentifier: "m" } });
      if (items === "children") { const from = Number(url.searchParams.get("X-Plex-Container-Start")); return send(200, { MediaContainer: { totalSize: target.items.length, Metadata: target.items.slice(from).map((ratingKey) => ({ ratingKey })) } }); }
      if (url.pathname.endsWith("/10/collections")) { const from = Number(url.searchParams.get("X-Plex-Container-Start")); return send(200, { MediaContainer: { totalSize: collections.length, Metadata: collections.slice(from).map(({ ratingKey, title }) => ({ ratingKey, title })) } }); }
      const start = Number(url.searchParams.get("X-Plex-Container-Start"));
      const all = url.pathname.endsWith("/sections") ? [{ type: "movie", key: 1 }, { type: "artist", key: 10 }] : url.pathname.includes("history") ? plexPlays : songs;
      const rows = all.slice(start, start + 2); // small pages, to test paging
      return send(200, { MediaContainer: { totalSize: all.length, size: rows.length, Metadata: rows } });
    }
    if (url.pathname.startsWith("/tautulli")) return send(200, { response: { result: "success", data: { recordsFiltered: tautulliPlays.length, data: tautulliPlays.slice(Number(url.searchParams.get("start"))) } } });
    if (url.pathname.endsWith("/queue")) { const { offset } = JSON.parse(body); return send(200, { tracks: library.slice(offset, offset + 100), hasMore: library.length > offset + 100 }); }
    const id = Number(url.pathname.split("/")[4]);
    if (url.pathname.endsWith("/files")) { if (lookups.length >= allowed) return send(429, {}); lookups.push(id); return files[id] ? send(200, { paths: files[id] }) : send(404, {}); }
    if (url.pathname.endsWith("/usage")) return send(200, { playlists: 0, otherPlaylists: used.has(id) ? 1 : 0, favoritedByMe: false, otherFavorites: 0 });
    if (req.method === "DELETE") { deleted.push(id); for (const file of files[id] ?? []) await rm(file, { force: true }); await onDelete?.(); return noAnswer ? res.destroy() : send(200, {}); }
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
test("everyone sees the list, only admins see problems, and keys never reach an error", async () => {
  await plugin.scheduled(input());
  const { last, ...saved } = await state();
  await writeFile(path.join(dataFolder, "state.json"), JSON.stringify({ ...saved, last: { ...last, collectionError: "Name is taken" } }));
  const text = async (role) => JSON.stringify(await plugin.page({ ...input(), user: { role }, page: "home" }));
  assert.match(await text("user"), /Journey/);
  assert.doesNotMatch(await text("user"), /Name is taken/);
  assert.match(await text("admin"), /Name is taken/);
  const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url)));
  assert.ok(manifest.actions.every((action) => action.admin));
  const page = await plugin.page({ ...input(), page: "home" });
  assert.equal(page.sections[1].items[0].detail, "Journey");
  assert.equal(page.sections.at(-1).title, "View");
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
const shown = (name) => collections.find((entry) => entry.title === name)?.items.toSorted();
test("leaves Plex alone unless the collection is turned on", async () => {
  await plugin.scheduled(input());
  assert.deepEqual(plexWrites, []);
});
test("keeps the Plex collection in step, under the chosen name", async () => {
  const on = { plexCollection: true };
  await plugin.scheduled(input(on));
  assert.deepEqual(shown("Leaving Soon in Music"), ["103"]);
  song(50, "Dusty", "Toto", 900);
  plexPlays.push({ type: "track", title: "Forgotten", grandparentTitle: "Journey", viewedAt: ago(1) });
  await plugin.scheduled(input(on));
  assert.deepEqual(shown("Leaving Soon in Music"), ["150"]);
  await plugin.scheduled(input({ ...on, collectionName: "Bye" }));
  assert.equal(shown("Leaving Soon in Music"), undefined);
  assert.deepEqual(shown("Bye"), ["150"]);
  await plugin.scheduled(input());
  assert.deepEqual(collections.map((entry) => entry.title), ["Mine by hand"]);
  assert.deepEqual(shown("Mine by hand"), ["5"]);
});
test("never takes over someone else's collection, and still saves the list", async () => {
  await plugin.scheduled(input({ plexCollection: true, collectionName: "Mine by hand" }));
  assert.deepEqual(plexWrites, []);
  assert.deepEqual(await leaving(), ["Forgotten"]);
  assert.match((await state()).last.collectionError, /already has a collection/);
});
test("keeps one album or one song", async () => {
  song(60, "One", "Band", 900); song(61, "Two", "Band", 900); song(62, "Solo", "Other", 900);
  await plugin.scheduled(input());
  await plugin.actions.keep({ dataFolder, payload: { kind: "song", artist: "Band", title: "One" } });
  await plugin.actions.keep({ dataFolder, payload: { kind: "album", artist: "Other", album: "Album" } });
  assert.deepEqual(await leaving(), ["Forgotten", "Two"]);
  await plugin.scheduled(input());
  assert.deepEqual(await leaving(), ["Forgotten", "Two"]);
  const kept = await plugin.page({ ...input(), page: "kept" });
  for (const section of kept.sections) for (const item of section.items) for (const action of item.actions ?? []) await plugin.actions.unkeep({ dataFolder, payload: action.payload });
  await plugin.scheduled(input());
  assert.deepEqual(await leaving(), ["Forgotten", "One", "Solo", "Two"]);
});
test("pages through many albums, opens one, and reads a list saved by 0.1", async () => {
  for (let id = 1000; id < 1450; id += 1) song(id, `Song ${id}`, `Band ${id}`, 900);
  await plugin.scheduled(input());
  const cards = (page) => page.sections.filter((s) => s.type === "cards").flatMap((s) => s.items);
  const pages = await Promise.all(["home", "soon/2", "soon/3", "size", "never", "kept"].map((page) => plugin.page({ ...input(), page })));
  assert.equal(new Set(pages.slice(0, 3).flatMap(cards).map((item) => item.id)).size, 451);
  assert.equal(await plugin.page({ ...input(), page: "size/4" }), null);
  assert.equal(await plugin.page({ ...input(), page: "constructor" }), null);
  const album = await plugin.page({ ...input(), page: cards(pages[0])[0].destination.page });
  assert.equal(album.sections[0].items[0].detail, "Never played");
  const old = { checkedAt: 1, keep: {}, plays: {}, last: null, leaving: { 3: { id: "3", title: "Forgotten", artist: "Journey", album: "Album", size: 4e6, since: Date.now() } } };
  await writeFile(path.join(dataFolder, "state.json"), JSON.stringify(old));
  assert.equal(cards(await plugin.page({ ...input(), page: "home" })).length, 1);
});
test("sorts by what leaves first, then by size", async () => {
  const noon = Math.floor(Date.now() / DAY) * DAY + DAY / 2;
  const entry = (id, album, size, since) => [id, { id, title: album, artist: "Band", album, albumArtist: "Band", size, since }];
  const leaving = Object.fromEntries([entry("1", "New big", 9e8, noon), entry("2", "Old small", 1e6, noon - 5 * DAY), entry("3", "Old big", 5e8, noon - 5 * DAY + 60_000), entry("4", "New small", 1e6, noon - 60_000)]);
  await writeFile(path.join(dataFolder, "state.json"), JSON.stringify({ leaving }));
  const titles = async (page) => (await plugin.page({ ...input(), page })).sections.find((s) => s.type === "cards").items.map((item) => item.title);
  assert.deepEqual(await titles("home"), ["Old big", "Old small", "New big", "New small"]);
  assert.deepEqual((await titles("size")).slice(0, 2), ["New big", "Old big"]);
});
const renamed = (id, aurral, plex, added = 900) => {
  const file = `/music/${id}.flac`;
  library.push({ libraryTrackId: id, album: "Album (Deluxe)", ...aurral });
  songs.push({ parentTitle: "Album", parentRatingKey: 100 + id, addedAt: ago(added), Media: [{ Part: [{ size: 4e6, file }] }], ...plex });
  files[id] = [file];
};
test("matches songs that Plex names differently by their file, and remembers it", async () => {
  renamed(70, { title: "Many Shades", artist: "Adele, The Raconteurs" }, { title: "Many Shades", grandparentTitle: "Adele" });
  renamed(71, { title: "Yeah!", artist: "USHER" }, { title: "Yeah! (feat. Lil Jon)", grandparentTitle: "Usher" });
  renamed(72, { title: "Fresh", artist: "A, B" }, { title: "Fresh", grandparentTitle: "A" }, 5);
  renamed(73, { title: "Starred", artist: "A, B" }, { title: "Starred", grandparentTitle: "A", userRating: 9 });
  plexPlays.push({ type: "track", title: "Yeah! (feat. Lil Jon)", grandparentTitle: "Usher", viewedAt: ago(3) });
  await plugin.scheduled(input());
  assert.deepEqual(await leaving(), ["Forgotten", "Many Shades"]);
  assert.equal((await state()).last.unmatched, 0);
  assert.equal(lookups.length, 4);
  await plugin.scheduled(input());
  assert.equal(lookups.length, 4);
  await plugin.actions.keep({ dataFolder, payload: { artist: "Adele" } });
  await plugin.scheduled(input());
  assert.deepEqual(await leaving(), ["Forgotten"]);
});
test("keeps songs it had no requests left to look up, and finishes at the next check", async () => {
  for (let id = 80; id < 90; id += 1) renamed(id, { title: `Old ${id}`, artist: "A, B" }, { title: `Old ${id}`, grandparentTitle: "A" });
  allowed = 4;
  await plugin.scheduled(input(now));
  assert.equal((await state()).last.unmatched, 6);
  assert.deepEqual(deleted, []); // Deleting needs requests too.
  allowed = Infinity;
  await plugin.scheduled(input(now));
  assert.equal((await state()).last.unmatched, 0);
  assert.equal(deleted.length, 11);
});
test("shows how long ago things happened", async () => {
  for (const [milliseconds, expected] of [[5_000, "just now"], [60_000, "1 minute ago"], [3 * 3_600_000, "3 hours ago"], [2 * DAY, "2 days ago"], [400 * DAY, "13 months ago"], [800 * DAY, "2 years ago"]]) {
    await writeFile(path.join(dataFolder, "state.json"), JSON.stringify({ checkedAt: Date.now() - milliseconds }));
    const page = await plugin.page({ ...input(), page: "home" });
    assert.equal(page.sections[0].items.find((item) => item.label === "Last check").value, expected);
  }
});
const absent = (id, title, artist) => { library.push({ libraryTrackId: id, title, artist, album: "Lost Album" }); files[id] = [path.join(dataFolder, `${id}.flac`)]; };
const missedFor = async (days) => { const saved = await state(); for (const entry of Object.values(saved.missing)) entry.since = Date.now() - days * DAY; await writeFile(path.join(dataFolder, "state.json"), JSON.stringify(saved)); };
test("songs missing from Plex leave, counted from when they were first missed", async () => {
  absent(90, "Lost", "The Who"); absent(91, "Lost but Loved", "The Who");
  await writeFile(files[90][0], "x".repeat(1234));
  tautulliPlays.push({ title: "Lost but Loved", grandparent_title: "The Who", date: ago(20) });
  await plugin.scheduled(input({ ...now, plexCollection: true }));
  assert.deepEqual(deleted, [3]);
  library = library.filter((track) => track.libraryTrackId !== 3);
  await missedFor(334);
  await plugin.scheduled(input());
  assert.equal((await state()).last.unmatched, 2);
  await missedFor(366);
  await plugin.scheduled(input({ plexCollection: true }));
  assert.deepEqual(await leaving(), ["Lost"]);
  assert.equal(Object.values((await state()).leaving)[0].size, 1234);
  assert.equal((await state()).last.collectionError, null);
  assert.match(JSON.stringify(await plugin.page({ ...input(), page: "home" })), /1 song, not in Plex/);
  await plugin.scheduled(input(now));
  assert.deepEqual(deleted, [3, 90]);
});
test("forgets a missing song's time once Plex has it", async () => {
  absent(92, "Back", "The Who");
  await plugin.scheduled(input()); await missedFor(400);
  songs.push({ title: "Back", grandparentTitle: "The Who", parentTitle: "Lost Album", addedAt: ago(1), Media: [] });
  await plugin.scheduled(input(now));
  assert.deepEqual((await state()).missing, {});
  assert.ok(!deleted.includes(92));
  songs.pop();
  await plugin.scheduled(input(now));
  assert.ok(!deleted.includes(92));
});
test("a song that wasn't looked up is not missing", async () => {
  absent(93, "Unsure", "The Who"); allowed = 0;
  await plugin.scheduled(input());
  assert.deepEqual((await state()).missing, {});
  assert.equal((await state()).last.unmatched, 1);
});
const put = async (file) => { const full = path.join(dataFolder, "music", file); await mkdir(path.dirname(full), { recursive: true }); await writeFile(full, "x"); return full; };
const tree = async () => (await readdir(path.join(dataFolder, "music"), { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => path.relative(path.join(dataFolder, "music"), path.join(e.parentPath, e.name))).sort();
const tidy = async () => plugin.scheduled({ ...input(now), libraryFolder: path.join(dataFolder, "music") });
test("removes album and artist folders with only leftovers, and keeps the rest", async () => {
  await put("cover.jpg"); // Files beside the artists are never touched.
  for (const file of ["Gone/artist.nfo", "Gone/fanart.jpg", "Gone/A/album.nfo", "Gone/A/Folder.JPG", "Gone/A/01.lrc", "Mixed/artist.nfo", "Mixed/A/album.nfo", "Mixed/B/02.flac", "Notes/A/album.nfo", "Notes/A/booklet.pdf", "Part/A/album.nfo", "Part/A/02.flac"]) await put(file);
  let id = 200;
  for (const artist of ["Gone", "Mixed", "Notes", "Part"]) { song(id, `Song ${id}`, artist, 900); files[id] = [await put(`${artist}/A/01.flac`)]; id += 1; }
  await tidy();
  assert.deepEqual(await tree(), ["Mixed/B/02.flac", "Mixed/artist.nfo", "Notes/A/album.nfo", "Notes/A/booklet.pdf", "Part/A/02.flac", "Part/A/album.nfo", "cover.jpg"]);
  assert.deepEqual((await readdir(path.join(dataFolder, "music"))).sort(), ["Mixed", "Notes", "Part", "cover.jpg"]);
});
test("tidies the artist when Aurral already removed the album folder", async () => {
  await put("Solo/artist.nfo");
  song(210, "Solo Song", "Solo", 900); files[210] = [path.join(dataFolder, "music", "Solo", "A", "01.flac")];
  await tidy();
  assert.deepEqual(await readdir(path.join(dataFolder, "music")), []);
});
test("never tidies outside the Library folder", async () => {
  await put("keep.flac");
  const outside = path.join(dataFolder, "outside"); await mkdir(outside); await writeFile(path.join(outside, "cover.jpg"), "x");
  await symlink(outside, path.join(dataFolder, "music", "Linked"));
  song(220, "Out", "Out", 900); files[220] = [path.join(outside, "01.flac")];
  song(221, "Link", "Link", 900); files[221] = [path.join(dataFolder, "music", "Linked", "01.flac")];
  await tidy();
  assert.ok(deleted.includes(220) && deleted.includes(221));
  assert.deepEqual(await readdir(outside), ["cover.jpg"]);
});
const recycled = async (folder) => (await readdir(folder, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => path.relative(folder, path.join(e.parentPath, e.name))).sort();
const bin = async (name = "bin") => { const folder = path.join(dataFolder, name); await mkdir(folder, { recursive: true }); return folder; };
const oldSong = async (id, artist = "Old", name = "01.flac") => { song(id, `Song ${id}`, artist, 900); files[id] = [await put(`${artist}/A/${name}`)]; };
const recycle = async (extra) => plugin.scheduled({ ...input({ ...now, ...extra }), libraryFolder: path.join(dataFolder, "music") });
test("moves songs to the recycle folder and never overwrites one there", async () => {
  await oldSong(300); await put("Old/A/album.nfo");
  const folder = await bin();
  await recycle({ recycleFolder: folder });
  await oldSong(301);
  await recycle({ recycleFolder: folder });
  const names = await recycled(folder);
  assert.equal(names.length, 2);
  assert.match(names[0], /^aurral-unplayed-cleanup\/\d{4}-\d\d-\d\d\/Old\/A\/01\.flac$/);
  assert.match(names[1], /01_2\.flac$/);
  assert.deepEqual(await readdir(path.join(dataFolder, "music")), []);
  assert.equal((await state()).last.recycled, true);
});
test("deletes nothing when the recycle folder can't be used", async () => {
  await oldSong(310);
  const music = path.join(dataFolder, "music");
  await mkdir(path.join(music, "Trash"));
  for (const folder of [path.join(dataFolder, "missing"), "relative", music, dataFolder, path.join(music, "Trash")]) {
    await recycle({ recycleFolder: folder });
    assert.ok(!deleted.includes(310), folder);
    assert.ok((await state()).last.recycleError, folder);
    assert.ok((await leaving()).includes("Song 310"));
  }
  await mkdir(path.join(music, ".recycle"));
  await recycle({ recycleFolder: path.join(music, ".recycle") });
  assert.ok(deleted.includes(310));
});
test("a song Aurral didn't delete leaves no copy behind", async () => {
  await oldSong(320);
  const folder = await bin();
  const { emptyRecycleFolder, dropUnneededCopies, openRecycleFolder, recycleCopy } = await import("../lib/recycle.js");
  const opened = await openRecycleFolder({ recycleFolder: folder }, path.join(dataFolder, "music"));
  const copy = await recycleCopy(opened, files[320][0], Date.now());
  assert.equal((await recycled(folder)).length, 1);
  await dropUnneededCopies([copy]);
  assert.deepEqual(await recycled(folder), []);
  assert.equal(await readFile(files[320][0], "utf8"), "x");
  assert.equal(await recycleCopy(opened, path.join(dataFolder, "music", "gone.flac"), Date.now()), null);
  assert.equal(await emptyRecycleFolder({ ...opened, keepDays: 0 }, Date.now()), 0);
});
test("empties only its own old folders", async () => {
  const folder = await bin();
  const dayOf = (days) => { const d = new Date(Date.now() - days * DAY); return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, "0")).join("-"); };
  const keep = ["family.jpg", `${dayOf(90)}/mine.flac`, "aurral-unplayed-cleanup/notes/mine.txt", `aurral-unplayed-cleanup/${dayOf(6)}/new.flac`];
  const old = `aurral-unplayed-cleanup/${dayOf(9)}/old.flac`;
  for (const file of [...keep, old]) { await mkdir(path.dirname(path.join(folder, file)), { recursive: true }); await writeFile(path.join(folder, file), "x"); }
  await mkdir(path.join(dataFolder, "music"), { recursive: true });
  await recycle({ recycleFolder: folder, recycleDays: 0 });
  assert.equal((await recycled(folder)).length, 5);
  await recycle({ recycleFolder: folder });
  assert.deepEqual(await recycled(folder), [...keep].sort());
});
test("uses a hidden folder in a recycle bin, and makes it again after the bin is emptied", async () => {
  const folder = await bin("music/#recycle");
  await writeFile(path.join(folder, "mine.txt"), "x");
  for (const id of [330, 331]) {
    await oldSong(id);
    await recycle({ recycleFolder: folder });
    assert.ok(deleted.includes(id));
    const names = await recycled(folder);
    assert.deepEqual(names.map((name) => name.replace(/\d{4}-\d\d-\d\d/, "DATE")), [".aurral-unplayed-cleanup/.plexignore", ".aurral-unplayed-cleanup/DATE/Old/A/01.flac", "mine.txt"]);
    await rm(path.join(folder, ".aurral-unplayed-cleanup"), { recursive: true }); // As DSM does.
  }
});
test("keeps the recycled copy when Aurral deletes a song but doesn't answer", async () => {
  used.add(3);
  await oldSong(340); await oldSong(341);
  const folder = await bin();
  noAnswer = true;
  await recycle({ recycleFolder: folder });
  assert.equal(deleted.length, 1, "stops after the first one");
  assert.equal((await recycled(folder)).length, 1);
  assert.deepEqual([(await state()).last.failed, (await state()).last.deleted], [1, 0]);
});
test("a Keep or a play while songs are being deleted counts at once", async () => {
  for (const id of [20, 21, 22]) song(id, `Song ${id}`, `Band ${id}`, 900);
  onDelete = async () => {
    onDelete = null;
    const [a, b] = [20, 21, 22].filter((id) => !deleted.includes(id));
    await plugin.actions.keep({ dataFolder, payload: { artist: `Band ${a}` } });
    await plugin.events["track.played"]({ dataFolder, track: { title: `Song ${b}`, artist: `Band ${b}` }, playedAt: Date.now() });
    assert.match((await plugin.actions.check(input(now))).message, /already running/);
  };
  await plugin.scheduled(input(now));
  assert.equal(deleted.length, 2);
  assert.equal(Object.keys((await state()).keep).length, 1);
  assert.deepEqual(await leaving(), []);
});
test("two processes can save at once", async () => {
  const { execFile } = await import("node:child_process");
  const code = `import p from ${JSON.stringify(new URL("../index.js", import.meta.url).href)};for(let i=0;i<15;i++)await p.actions.keep({dataFolder:process.argv[1],payload:{artist:process.argv[2]+i}})`;
  await Promise.all(["x", "y"].map((name) => new Promise((done, fail) => execFile(process.execPath, ["--input-type=module", "-e", code, dataFolder, name], (error) => (error ? fail(error) : done())))));
  assert.equal(Object.keys((await state()).keep).length, 30);
});
