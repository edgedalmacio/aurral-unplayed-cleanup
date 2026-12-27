import { createHash } from "node:crypto";
import { DAY, gb, number, plural, songKey } from "./common.js";

const PER_SECTION = 50;
const PER_PAGE = 200;
const SONGS_PER_PAGE = 500;

const leavingDay = (album) => Math.floor(album.leavesAt / DAY);

const VIEWS = {
  // Whole days, so albums listed on the same day are sorted by size.
  soon: { title: "Leaving first", sort: (a, b) => leavingDay(a) - leavingDay(b) || b.size - a.size },
  size: { title: "Largest first", sort: (a, b) => b.size - a.size },
  never: { title: "Never played", sort: (a, b) => b.size - a.size, only: (album) => album.songs.every((song) => !song.lastPlay) },
};

const clip = (text, length = 100) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);
/** Elapsed time reads the same in every time zone, and a plugin can't know the viewer's. */
function ago(at, now) {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  const days = Math.floor(minutes / 1440);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${plural(minutes, "minute")} ago`;
  if (days < 1) return `${plural(Math.floor(minutes / 60), "hour")} ago`;
  if (days < 60) return `${plural(days, "day")} ago`;
  if (days < 730) return `${plural(Math.floor(days / 30.44), "month")} ago`;
  return `${plural(Math.floor(days / 365.25), "year")} ago`;
}
const totalSize = (songs) => songs.reduce((sum, song) => sum + song.size, 0);
const pageLink = (page) => ({ type: "page", page });
const byText = (a, b) => a.localeCompare(b);

function chunk(items, size) {
  const chunks = [];
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
  return chunks;
}

function groupAlbums(state, graceMs) {
  const albums = new Map();
  for (const song of Object.values(state.leaving)) {
    const artist = song.albumArtist ?? song.artist;
    const name = songKey(song.album, artist);
    const album = albums.get(name) ?? {
      key: createHash("sha256").update(name).digest("hex").slice(0, 16),
      title: song.album || "Unknown album",
      artist,
      cover: song.cover,
      total: song.albumSongs,
      songs: [],
    };
    album.songs.push(song);
    albums.set(name, album);
  }
  for (const album of albums.values()) {
    album.size = totalSize(album.songs);
    album.leavesAt = Math.min(...album.songs.map((song) => song.since)) + graceMs;
  }
  return [...albums.values()];
}

function timeLeft(at, now) {
  const days = Math.ceil((at - now) / DAY);
  return days > 0 ? `${plural(days, "day")} left` : "Due now";
}

function songCount(album) {
  const count = plural(album.songs.length, "song");
  if (album.songs.some((song) => song.missing)) return `${count}, not in Plex`;
  return album.total > album.songs.length ? `${album.songs.length} of ${album.total} songs` : `${count}, whole album`;
}

const coverUrl = (album) =>
  album.cover ? `https://coverartarchive.org/release-group/${album.cover}/front-250` : null;

function summary(state, settings, { graceDays, isAdmin, now }) {
  const songs = Object.values(state.leaving);
  const items = [
    { label: "Leaving soon", value: `${plural(songs.length, "song")}, ${gb(totalSize(songs))}` },
    { label: "Deleting", value: settings.deleteSongs === true ? `${String(settings.recycleFolder ?? "").trim() ? "On, to the recycle folder" : "On"}, after ${plural(graceDays, "day")} on this list` : "Off, this is only a list" },
    { label: "Last check", value: state.checkedAt ? ago(state.checkedAt, now) : "Not yet" },
  ];
  const { last } = state;
  if (last?.deleted) items.push({ label: last.recycled ? "Recycled last time" : "Deleted last time", value: `${plural(last.deleted, "song")}, ${gb(last.freed)}` });
  if (last?.unmatched) items.push({ label: "Not in Plex", value: `${plural(last.unmatched, "song")}, counted from when first missed` });
  if (isAdmin && last?.recycleError) items.push({ label: "Deleting stopped", value: clip(last.recycleError, 200) });
  if (isAdmin && last?.collectionError) items.push({ label: "Plex collection", value: clip(last.collectionError, 200) });
  return { type: "text", title: "Summary", items };
}

function albumList(view, pageNumber, state, settings, { isAdmin, now }) {
  const graceDays = number(settings.graceDays, "Days in Leaving Soon", 30, 0);
  const { title, sort, only } = VIEWS[view];
  const albums = groupAlbums(state, graceDays * DAY).filter(only ?? (() => true)).sort(sort);
  const pages = Math.max(1, Math.ceil(albums.length / PER_PAGE));
  if (pageNumber > pages) return null;
  const start = (pageNumber - 1) * PER_PAGE;
  const link = (id, name, detail) => ({ id, title: name, ...(detail && { detail }), destination: pageLink(id) });
  const sections = [
    ...(pageNumber === 1 ? [summary(state, settings, { graceDays, isAdmin, now })] : []),
    ...chunk(albums.slice(start, start + PER_PAGE), PER_SECTION).map((part, index) => ({
      type: "cards",
      ...(index === 0 && { title, detail: pages > 1 ? `${plural(albums.length, "album")}, page ${pageNumber} of ${pages}` : plural(albums.length, "album") }),
      items: part.map((album) => ({
        id: album.key,
        title: clip(album.title),
        detail: clip(album.artist),
        meta: `${songCount(album)}, ${timeLeft(album.leavesAt, now)}`,
        artworkUrl: coverUrl(album),
        destination: pageLink(`album/${album.key}`),
      })),
    })),
  ];
  const more = [];
  if (pageNumber > 1) more.push(link(`${view}/${pageNumber - 1}`, "Previous page"));
  if (pageNumber < pages) more.push(link(`${view}/${pageNumber + 1}`, "Next page"));
  if (more.length) sections.push({ type: "links", title: "More albums", items: more });
  sections.push({
    type: "links",
    title: "View",
    items: [
      ...Object.entries(VIEWS).filter(([id]) => id !== view).map(([id, other]) => link(id, other.title)),
      link("kept", "Always kept"),
    ],
  });
  return { header: { title: "Leaving Soon", actions: [{ id: "check", label: "Check now" }] }, sections };
}

function albumPage(key, state, settings, now) {
  const graceMs = number(settings.graceDays, "Days in Leaving Soon", 30, 0) * DAY;
  const back = { type: "links", items: [{ id: "home", title: "All albums leaving soon", destination: pageLink("home") }] };
  const album = groupAlbums(state, graceMs).find((entry) => entry.key === key);
  if (!album) return { header: { title: "Nothing here is leaving" }, sections: [back] };
  const { artist, title } = album;
  const songs = album.songs.sort((a, b) => byText(a.title, b.title)).slice(0, SONGS_PER_PAGE);
  return {
    header: {
      title: clip(title),
      label: clip(artist),
      detail: `${songCount(album)}, ${gb(album.size)}`,
      artworkUrl: coverUrl(album),
      actions: [
        { id: "keep", label: "Keep album", payload: { kind: "album", artist, album: album.songs[0].album } },
        { id: "keep", label: "Keep artist", payload: { kind: "artist", artist } },
      ],
    },
    sections: [
      ...chunk(songs, PER_SECTION).map((part, index) => ({
        type: "recordings",
        ...(index === 0 && { title: "Songs leaving soon" }),
        items: part.map((song) => ({
          id: song.id,
          title: clip(song.title),
          detail: song.lastPlay ? `Last played ${ago(song.lastPlay, now)}` : "Never played",
          meta: timeLeft(song.since + graceMs, now),
          trackIds: [Number(song.id)],
          actions: [{ id: "keep", label: "Keep", payload: { kind: "song", artist: song.artist, title: song.title } }],
        })),
      })),
      back,
    ],
  };
}

function keptPage(state) {
  const groups = [
    ["Artists", Object.values(state.keep).map((artist) => ({ title: artist, payload: { kind: "artist", artist } }))],
    ["Albums", Object.values(state.keepAlbums).map(({ artist, album }) => ({ title: album || "Unknown album", detail: artist, payload: { kind: "album", artist, album } }))],
    ["Songs", Object.values(state.keepSongs).map(({ artist, title }) => ({ title, detail: artist, payload: { kind: "song", artist, title } }))],
  ];
  const sections = groups.flatMap(([title, entries]) => {
    if (!entries.length) return [];
    const sorted = entries.sort((a, b) => byText(a.title, b.title));
    return chunk(sorted.slice(0, 150), PER_SECTION).map((part, index) => ({
      type: "links",
      ...(index === 0 && { title, detail: sorted.length > 150 ? `Showing 150 of ${sorted.length}` : plural(sorted.length, "entry").replace("entrys", "entries") }),
      items: part.map((entry, position) => ({
        id: `${title}-${index}-${position}`,
        title: clip(entry.title),
        ...(entry.detail && { detail: clip(entry.detail) }),
        actions: [{ id: "unkeep", label: "Stop keeping", payload: entry.payload }],
      })),
    }));
  });
  if (!sections.length) sections.push({ type: "text", body: "You haven't kept anything yet." });
  sections.push({ type: "links", items: [{ id: "home", title: "All albums leaving soon", destination: pageLink("home") }] });
  return { header: { title: "Always kept" }, sections };
}

/** Aurral itself hides and refuses the admin actions for everyone else. */
export function buildPage(key, state, settings, { isAdmin, now = Date.now() }) {
  if (key === "kept") return keptPage(state);
  if (key.startsWith("album/")) return albumPage(key.slice(6), state, settings, now);
  const [view, pageText = "1"] = (key === "home" ? "soon" : key).split("/");
  const pageNumber = Number(pageText);
  if (!Object.hasOwn(VIEWS, view) || !Number.isInteger(pageNumber) || pageNumber < 1) return null;
  return albumList(view, pageNumber, state, settings, { isAdmin, now });
}
