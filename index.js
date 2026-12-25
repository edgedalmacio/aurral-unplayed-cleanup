import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const DAY = 86_400_000;
const PAGE = 1000;
const ITEMS_PER_SECTION = 50;
const LIST_SECTIONS = 8;
// Aurral ends a scheduled check after 10 minutes. The rest waits for the next check.
const TIME_BUDGET = 8 * 60_000;

const norm = (value) => {
  const text = String(value ?? "").normalize("NFKC").toLowerCase();
  return text.replace(/[^\p{L}\p{N}]+/gu, "") || text.trim();
};
const songKey = (title, artist) => `${norm(title)}|${norm(artist)}`;
const trackKey = (title, artist, album) => `${songKey(title, artist)}|${norm(album)}`;
const baseUrl = (url) => String(url).trim().replace(/\/+$/, "");
const gb = (bytes) => `${(bytes / 1e9).toFixed(1)} GB`;
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

function number(value, label, fallback, min) {
  const result = value === undefined || value === null || value === "" ? fallback : Number(value);
  if (!Number.isFinite(result) || result < min) throw new Error(`${label} must be at least ${min}`);
  return result;
}

function readOptions(settings) {
  if (!settings.plexUrl || !settings.plexToken) throw new Error("Enter the Plex URL and token");
  if (Boolean(settings.tautulliUrl) !== Boolean(settings.tautulliKey))
    throw new Error("Enter both the Tautulli URL and API key, or neither");
  return {
    unplayedMs: number(settings.unplayedDays, "Days without a play", 335, 30) * DAY,
    graceMs: number(settings.graceDays, "Days in Leaving Soon", 30, 0) * DAY,
    maxPerRun: Math.floor(number(settings.maxPerRun, "Most songs to delete per day", 500, 0)) || Infinity,
    deleteSongs: settings.deleteSongs === true,
  };
}

async function getJson(service, url, options = {}) {
  let response;
  try {
    response = await fetch(url, { ...options, signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    // The URL can hold a key, so it never goes into the message.
    throw new Error(`Couldn't reach ${service} (${error.cause?.code ?? error.name})`);
  }
  if (!response.ok) throw new Error(`${service} answered ${response.status}`);
  return response.json().catch(() => {
    throw new Error(`${service} sent an answer that isn't JSON`);
  });
}

// ---------- Plex and Tautulli ----------

async function plexPages(settings, route, params = {}) {
  const rows = [];
  for (;;) {
    const query = new URLSearchParams({
      ...params,
      "X-Plex-Container-Start": rows.length,
      "X-Plex-Container-Size": PAGE,
    });
    const { MediaContainer: page } = await getJson("Plex", `${baseUrl(settings.plexUrl)}${route}?${query}`, {
      headers: { Accept: "application/json", "X-Plex-Token": settings.plexToken },
    });
    const total = page?.totalSize ?? page?.size;
    if (!Number.isInteger(total)) throw new Error("Plex sent an answer this plugin can't read");
    const batch = page.Metadata ?? page.Directory ?? [];
    rows.push(...batch);
    if (rows.length >= total) return rows;
    if (!batch.length) throw new Error("Plex stopped before sending everything");
  }
}

async function musicSections(settings) {
  const sections = await plexPages(settings, "/library/sections");
  const music = sections.filter((section) => section.type === "artist");
  if (!music.length) throw new Error("Plex has no music library");
  return music;
}

async function readPlexSongs(settings) {
  const songs = [];
  for (const section of await musicSections(settings))
    songs.push(...(await plexPages(settings, `/library/sections/${section.key}/all`, { type: 10 })));
  return songs;
}

async function readTautulliPlays(settings) {
  if (!settings.tautulliUrl) return [];
  const rows = [];
  for (;;) {
    const query = new URLSearchParams({
      apikey: settings.tautulliKey,
      cmd: "get_history",
      media_type: "track",
      grouping: 0,
      start: rows.length,
      length: PAGE,
    });
    const { response } = await getJson("Tautulli", `${baseUrl(settings.tautulliUrl)}/api/v2?${query}`);
    if (response?.result !== "success" || !Array.isArray(response.data?.data))
      throw new Error("Tautulli refused the request. Check its API key");
    const batch = response.data.data;
    rows.push(...batch);
    if (rows.length >= response.data.recordsFiltered) return rows;
    if (!batch.length) throw new Error("Tautulli stopped before sending everything");
  }
}

function buildPlays(plexSongs, plexHistory, tautulli, aurralPlays) {
  const plays = new Map();
  const add = (title, artist, at) => {
    if (!title || !artist || !(at > 0)) return;
    const key = songKey(title, artist);
    if (at > (plays.get(key) ?? 0)) plays.set(key, at);
  };
  const addAll = (row, at) => {
    for (const artist of [row.grandparentTitle, row.originalTitle]) add(row.title, artist, at);
  };
  for (const row of plexSongs) addAll(row, (row.lastViewedAt ?? 0) * 1000);
  for (const row of plexHistory) if (row.type === "track") addAll(row, row.viewedAt * 1000);
  for (const row of tautulli)
    for (const artist of [row.grandparent_title, row.original_title])
      add(row.title, artist, (row.stopped || row.date || row.started) * 1000);
  for (const [key, at] of Object.entries(aurralPlays)) if (at > (plays.get(key) ?? 0)) plays.set(key, at);
  return plays;
}

// ---------- Aurral ----------

const aurral = (api, route, options = {}) =>
  fetch(`${baseUrl(api.url)}${route}`, {
    ...options,
    headers: { "X-Api-Key": api.key, ...(options.body && { "Content-Type": "application/json" }) },
    signal: AbortSignal.timeout(60_000),
  });

async function readLibrary(api) {
  const tracks = new Map();
  for (let offset = 0; ; offset += 100) {
    const response = await aurral(api, "/library/tracks/queue", {
      method: "POST",
      body: JSON.stringify({ kind: "tracks", sort: "title", offset, limit: 100 }),
    });
    if (!response.ok) throw new Error(`Aurral answered ${response.status} for the Library`);
    const page = await response.json();
    for (const track of page.tracks) tracks.set(track.libraryTrackId, track);
    if (!page.hasMore) return [...tracks.values()];
  }
}

/** True when the song is in anyone's Aurral playlist or favorites. */
async function isUsed(api, id) {
  const response = await aurral(api, `/library/tracks/${id}/usage`);
  if (!response.ok) throw new Error(`Aurral answered ${response.status} for a song's playlists`);
  return Object.values(await response.json()).some((count) => Number(count) > 0);
}

// ---------- Saved state ----------

const EMPTY = { checkedAt: null, leaving: {}, keep: {}, plays: {}, last: null };
const statePath = (folder) => path.join(folder, "state.json");

async function readState(folder) {
  try {
    return { ...structuredClone(EMPTY), ...JSON.parse(await readFile(statePath(folder), "utf8")) };
  } catch (error) {
    if (error.code === "ENOENT") return structuredClone(EMPTY);
    throw error;
  }
}

let queue = Promise.resolve();
/** Runs state changes one at a time, so a play during a check is never lost. */
function changeState(folder, change) {
  const run = queue.then(async () => {
    const state = await readState(folder);
    const result = await change(state);
    const temporary = `${statePath(folder)}.tmp`;
    await writeFile(temporary, JSON.stringify(state));
    await rename(temporary, statePath(folder));
    return result;
  });
  queue = run.catch(() => {});
  return run;
}

// ---------- The check ----------

function findUnplayed({ library, plexSongs, plays, keep, now, unplayedMs }) {
  const plex = new Map();
  for (const song of plexSongs) {
    const size = (song.Media ?? []).flatMap((media) => media.Part ?? []).reduce((sum, part) => sum + (part.size ?? 0), 0);
    for (const artist of new Set([song.grandparentTitle, song.originalTitle].filter(Boolean))) {
      const key = trackKey(song.title, artist, song.parentTitle);
      const known = plex.get(key);
      // Two songs with one name: use the newest date, so neither leaves early.
      plex.set(key, {
        addedAt: Math.max(known?.addedAt ?? 0, (song.addedAt ?? 0) * 1000),
        size: Math.max(known?.size ?? 0, size),
        rated: known?.rated || song.userRating > 0,
        artists: new Set([...(known?.artists ?? []), song.grandparentTitle, song.originalTitle].filter(Boolean)),
      });
    }
  }
  const found = [];
  let unmatched = 0;
  for (const track of library) {
    const match = plex.get(trackKey(track.title, track.artist, track.album));
    if (!match?.addedAt) {
      unmatched += 1;
      continue;
    }
    // Plex can file a song under its album artist, so a play or a Keep on either name counts.
    const artists = [track.artist, ...match.artists];
    if (match.rated || artists.some((artist) => keep[norm(artist)])) continue;
    const lastPlay = Math.max(0, ...artists.map((artist) => plays.get(songKey(track.title, artist)) ?? 0));
    if (now - Math.max(lastPlay, match.addedAt) < unplayedMs) continue;
    const { title, artist, album } = track;
    found.push({ id: String(track.libraryTrackId), title, artist, album, size: match.size });
  }
  return { found, unmatched };
}

async function check({ settings, dataFolder, api }, now = Date.now()) {
  if (!api) throw new Error("Turn on Admin access for this plugin");
  const options = readOptions(settings);
  const stopAt = Date.now() + TIME_BUDGET;
  // Every source must answer in full. A missing one would make played songs look unplayed.
  const [plexSongs, plexHistory, tautulli, library] = await Promise.all([
    readPlexSongs(settings),
    plexPages(settings, "/status/sessions/history/all", { sort: "viewedAt:desc" }),
    readTautulliPlays(settings),
    readLibrary(api),
  ]);
  if (!plexHistory.some((row) => row.type === "track"))
    throw new Error("Plex has no music plays, so nothing was changed. Check the token is the owner's");
  if (settings.tautulliUrl && !tautulli.length)
    throw new Error("Tautulli has no music plays, so nothing was changed");

  return changeState(dataFolder, async (state) => {
    const plays = buildPlays(plexSongs, plexHistory, tautulli, state.plays);
    const { found, unmatched } = findUnplayed({ library, plexSongs, plays, keep: state.keep, now, ...options });
    const leaving = {};
    for (const song of found) {
      const before = state.leaving[song.id];
      const same = before && before.title === song.title && before.artist === song.artist;
      leaving[song.id] = { ...song, since: same ? before.since : now };
    }
    state.leaving = leaving;

    let deleted = 0;
    let freed = 0;
    let failed = 0;
    const due = Object.values(leaving).filter((song) => now - song.since >= options.graceMs);
    if (options.deleteSongs) {
      for (const song of due.sort((a, b) => a.since - b.since).slice(0, options.maxPerRun)) {
        if (Date.now() >= stopAt) {
          console.log("Out of time. The next check deletes the rest");
          break;
        }
        if (await isUsed(api, song.id)) {
          delete leaving[song.id];
          continue;
        }
        const response = await aurral(api, `/library/tracks/${song.id}`, { method: "DELETE" });
        if (response.ok) {
          deleted += 1;
          freed += song.size;
          delete leaving[song.id];
        } else if (response.status === 404) {
          delete leaving[song.id];
        } else if ((failed += 1) >= 5) {
          console.warn("Stopped deleting after 5 failures");
          break;
        }
      }
    }
    state.checkedAt = now;
    state.last = { deleted, freed, failed, unmatched, library: library.length };
    const songs = Object.values(leaving);
    const message = `${plural(songs.length, "song")} leaving soon (${gb(songs.reduce((sum, song) => sum + song.size, 0))}), ${deleted} deleted`;
    console.log(message);
    return { message };
  });
}

// ---------- Page ----------

function byArtist(songs) {
  const groups = new Map();
  for (const song of songs) {
    const group = groups.get(song.artist) ?? { artist: song.artist, songs: [], size: 0 };
    group.songs.push(song);
    group.size += song.size;
    groups.set(song.artist, group);
  }
  return [...groups.values()].sort((a, b) => b.size - a.size || a.artist.localeCompare(b.artist));
}

const clip = (text, length = 100) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

async function page({ settings, dataFolder, user, page: key }) {
  if (key !== "home" || user?.role !== "admin") return null;
  const state = await readState(dataFolder);
  const songs = Object.values(state.leaving);
  const groups = byArtist(songs);
  const graceDays = number(settings.graceDays, "Days in Leaving Soon", 30, 0);
  const facts = [
    { label: "Last check", value: state.checkedAt ? new Date(state.checkedAt).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "Not yet" },
    { label: "Leaving soon", value: `${plural(songs.length, "song")}, ${gb(songs.reduce((sum, song) => sum + song.size, 0))}` },
    { label: "Deleting", value: settings.deleteSongs === true ? `On, after ${graceDays} days on this list` : "Off, this is only a list" },
  ];
  if (state.last) {
    facts.push({ label: "Deleted last time", value: `${plural(state.last.deleted, "song")}, ${gb(state.last.freed)}` });
    if (state.last.unmatched) facts.push({ label: "Not found in Plex", value: `${plural(state.last.unmatched, "song")}, always kept` });
  }
  const sections = [{ type: "text", title: "Summary", items: facts }];
  const shown = groups.slice(0, ITEMS_PER_SECTION * LIST_SECTIONS);
  for (let start = 0; start < shown.length; start += ITEMS_PER_SECTION) {
    sections.push({
      type: "links",
      title: start ? `Artists ${start + 1} to ${Math.min(start + ITEMS_PER_SECTION, shown.length)}` : "Artists",
      ...(start === 0 && groups.length > shown.length && { detail: `Showing ${shown.length} of ${groups.length}, largest first` }),
      items: shown.slice(start, start + ITEMS_PER_SECTION).map((group) => ({
        id: norm(group.artist).slice(0, 80),
        title: clip(group.artist),
        detail: clip(group.songs.map((song) => song.title).slice(0, 5).join(", "), 160),
        meta: `${plural(group.songs.length, "song")}, ${gb(group.size)}`,
        actions: [{ id: "keep", label: "Keep", payload: { artist: group.artist } }],
      })),
    });
  }
  const kept = Object.values(state.keep).sort((a, b) => a.localeCompare(b));
  if (kept.length)
    sections.push({
      type: "links",
      title: "Always kept",
      ...(kept.length > ITEMS_PER_SECTION && { detail: `Showing ${ITEMS_PER_SECTION} of ${kept.length}` }),
      items: kept.slice(0, ITEMS_PER_SECTION).map((artist) => ({
        id: `kept-${norm(artist).slice(0, 80)}`,
        title: clip(artist),
        actions: [{ id: "unkeep", label: "Stop keeping", payload: { artist } }],
      })),
    });
  return { header: { title: "Leaving Soon", actions: [{ id: "check", label: "Check now" }] }, sections };
}

function readArtist(payload) {
  const artist = String(payload?.artist ?? "").trim();
  if (!artist) throw new Error("Pick an artist from the list");
  return artist;
}

export default {
  async test({ settings }) {
    readOptions(settings);
    const [sections, history, tautulli] = await Promise.all([
      musicSections(settings),
      plexPages(settings, "/status/sessions/history/all", { sort: "viewedAt:desc" }),
      readTautulliPlays(settings),
    ]);
    const plays = history.filter((row) => row.type === "track").length;
    return {
      message: `Connected. Plex: ${plural(sections.length, "music library").replace("librarys", "libraries")}, ${plural(plays, "play")}. Tautulli: ${settings.tautulliUrl ? plural(tautulli.length, "play") : "not used"}.`,
    };
  },
  scheduled: (input) => check(input),
  page,
  actions: {
    check: async (input) => ({ ...(await check(input)), refresh: "page" }),
    async keep({ dataFolder, payload }) {
      const artist = readArtist(payload);
      await changeState(dataFolder, (state) => {
        state.keep[norm(artist)] = artist;
        for (const [id, song] of Object.entries(state.leaving))
          if (norm(song.artist) === norm(artist)) delete state.leaving[id];
      });
      return { message: `Keeping everything by ${artist}`, refresh: "page" };
    },
    async unkeep({ dataFolder, payload }) {
      const artist = readArtist(payload);
      await changeState(dataFolder, (state) => {
        delete state.keep[norm(artist)];
      });
      return { message: `${artist} can leave again after the next check`, refresh: "page" };
    },
  },
  events: {
    async "track.played"({ dataFolder, track, playedAt }) {
      if (!track?.title || !track?.artist) return;
      const key = songKey(track.title, track.artist);
      await changeState(dataFolder, (state) => {
        state.plays[key] = Math.max(state.plays[key] ?? 0, Number(playedAt) || Date.now());
        for (const [id, song] of Object.entries(state.leaving))
          if (songKey(song.title, song.artist) === key) delete state.leaving[id];
      });
    },
  },
};
