import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { baseUrl, DAY, gb, getJson, norm, number, plural, songKey, trackKey } from "./lib/common.js";
import { buildPage } from "./lib/page.js";
import { musicSections, plexPages, readPlexSongs, syncCollections } from "./lib/plex.js";

const PAGE = 1000;
// Aurral ends a scheduled check after 10 minutes. The rest waits for the next check.
const TIME_BUDGET = 8 * 60_000;

function readOptions(settings) {
  if (!settings.plexUrl || !settings.plexToken) throw new Error("Enter the Plex URL and token");
  if (Boolean(settings.tautulliUrl) !== Boolean(settings.tautulliKey))
    throw new Error("Enter both the Tautulli URL and API key, or neither");
  return {
    unplayedMs: number(settings.unplayedDays, "Days without a play", 335, 30) * DAY,
    graceMs: number(settings.graceDays, "Days in Leaving Soon", 30, 0) * DAY,
    maxPerRun: Math.floor(number(settings.maxPerRun, "Most songs to delete per day", 500, 0)) || Infinity,
    deleteSongs: settings.deleteSongs === true,
    collection: settings.plexCollection === true,
    collectionName: String(settings.collectionName ?? "").trim() || "Leaving Soon in Music",
  };
}

// ---------- Plex and Tautulli ----------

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

const EMPTY = {
  checkedAt: null,
  leaving: {},
  keep: {}, // artists
  keepAlbums: {},
  keepSongs: {},
  plays: {},
  collections: {},
  last: null,
};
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

const MBID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const isKept = (state, track, match, artists) =>
  artists.some((artist) => state.keep[norm(artist)] || state.keepSongs[songKey(track.title, artist)]) ||
  Boolean(state.keepAlbums[songKey(track.album, match.albumArtist)]);

function findUnplayed({ library, plexSongs, plays, state, now, unplayedMs }) {
  const plex = new Map();
  const albumSizes = new Map();
  for (const song of plexSongs) {
    const albumId = String(song.parentRatingKey ?? "");
    albumSizes.set(albumId, (albumSizes.get(albumId) ?? 0) + 1);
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
        albumArtist: song.grandparentTitle ?? song.originalTitle,
        albumId,
        section: song.section,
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
    if (match.rated || isKept(state, track, match, artists)) continue;
    const lastPlay = Math.max(0, ...artists.map((artist) => plays.get(songKey(track.title, artist)) ?? 0));
    if (now - Math.max(lastPlay, match.addedAt) < unplayedMs) continue;
    const { title, artist, album } = track;
    const { size, albumArtist, albumId, section } = match;
    found.push({
      id: String(track.libraryTrackId),
      title,
      artist,
      album,
      albumArtist,
      albumId,
      section,
      size,
      lastPlay: lastPlay || null,
      albumSongs: albumSizes.get(albumId),
      cover: MBID.test(track.albumMbid ?? "") ? track.albumMbid : null,
    });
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
    const { found, unmatched } = findUnplayed({ library, plexSongs, plays, state, now, ...options });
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
    const songs = Object.values(leaving);
    let collectionError = null;
    try {
      const wanted = new Map();
      for (const { section, albumId } of songs)
        if (section && albumId) wanted.set(section, (wanted.get(section) ?? new Set()).add(albumId));
      await syncCollections(settings, {
        wanted,
        owned: state.collections,
        title: options.collectionName,
        enabled: options.collection,
      });
    } catch (error) {
      // The list is still right, so a collection problem must not lose it.
      collectionError = error.message;
      console.warn(`Couldn't update the Plex collection: ${error.message}`);
    }
    state.checkedAt = now;
    state.last = { deleted, freed, failed, unmatched, collectionError };
    const message = `${plural(songs.length, "song")} leaving soon (${gb(songs.reduce((sum, song) => sum + song.size, 0))}), ${deleted} deleted`;
    console.log(message);
    return { message };
  });
}

const KINDS = {
  artist: { store: "keep", key: ({ artist }) => norm(artist), label: ({ artist }) => `everything by ${artist}` },
  album: { store: "keepAlbums", key: ({ artist, album }) => songKey(album, artist), label: ({ album }) => album },
  song: { store: "keepSongs", key: ({ artist, title }) => songKey(title, artist), label: ({ title }) => title },
};

function readKeep(payload) {
  const kind = KINDS[payload?.kind ?? "artist"];
  if (!kind || !String(payload?.artist ?? "").trim()) throw new Error("Pick something from the list");
  return { kind, key: kind.key(payload), label: kind.label(payload) };
}

function belongsTo(song, { kind, artist, album, title }) {
  const albumArtist = song.albumArtist ?? song.artist;
  if (kind === "album") return songKey(song.album, albumArtist) === songKey(album, artist);
  if (kind === "song") return songKey(song.title, song.artist) === songKey(title, artist);
  return [song.artist, albumArtist].some((name) => norm(name) === norm(artist));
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
  async page({ settings, dataFolder, user, page }) {
    if (user?.role !== "admin") return null;
    return buildPage(page, await readState(dataFolder), settings);
  },
  actions: {
    check: async (input) => ({ ...(await check(input)), refresh: "page" }),
    async keep({ dataFolder, payload }) {
      const { kind, key, label } = readKeep(payload);
      await changeState(dataFolder, (state) => {
        const { artist, album, title } = payload;
        state[kind.store][key] = kind.store === "keep" ? artist : { artist, album, title };
        for (const [id, song] of Object.entries(state.leaving))
          if (belongsTo(song, payload)) delete state.leaving[id];
      });
      return { message: `Keeping ${label}`, refresh: "page" };
    },
    async unkeep({ dataFolder, payload }) {
      const { kind, key, label } = readKeep(payload);
      await changeState(dataFolder, (state) => {
        delete state[kind.store][key];
      });
      return { message: `No longer keeping ${label}. The next check can list it`, refresh: "page" };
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
