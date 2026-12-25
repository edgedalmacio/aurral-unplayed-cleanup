import { baseUrl, getJson } from "./common.js";

const PAGE = 1000;
const BATCH = 100;
const ALBUM = 9;

export async function plexPages(settings, route, params = {}) {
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

export async function musicSections(settings) {
  const sections = await plexPages(settings, "/library/sections");
  const music = sections.filter((section) => section.type === "artist");
  if (!music.length) throw new Error("Plex has no music library");
  return music;
}

export async function readPlexSongs(settings) {
  const songs = [];
  for (const section of await musicSections(settings))
    for (const song of await plexPages(settings, `/library/sections/${section.key}/all`, { type: 10 }))
      songs.push({ ...song, section: String(section.key) });
  return songs;
}

async function plexChange(settings, method, route, params = {}) {
  const query = new URLSearchParams(params);
  const response = await fetch(`${baseUrl(settings.plexUrl)}${route}?${query}`, {
    method,
    headers: { Accept: "application/json", "X-Plex-Token": settings.plexToken },
    signal: AbortSignal.timeout(60_000),
  }).catch((error) => {
    throw new Error(`Couldn't reach Plex (${error.cause?.code ?? error.name})`);
  });
  if (!response.ok) throw new Error(`Plex answered ${response.status} for the collection`);
  const text = await response.text();
  return text ? JSON.parse(text).MediaContainer : null;
}

const listCollections = (settings, section) =>
  plexPages(settings, `/library/sections/${section}/collections`);

/**
 * Makes one collection per music library match `wanted` (section -> album ids).
 * `owned` (section -> { id, title }) records the collections this plugin made.
 * It never changes any other collection, even one with the same name.
 */
export async function syncCollections(settings, { wanted, owned, title, enabled }) {
  const sections = new Set([...Object.keys(owned), ...(enabled ? wanted.keys() : [])]);
  let machineId = null;
  for (const section of sections) {
    const existing = await listCollections(settings, section);
    const mine = existing.find(
      (entry) => String(entry.ratingKey) === owned[section]?.id && entry.title === owned[section].title,
    );
    if (!mine) delete owned[section];
    const albums = enabled ? (wanted.get(section) ?? new Set()) : new Set();
    if (mine && (!albums.size || mine.title !== title)) {
      await plexChange(settings, "DELETE", `/library/collections/${mine.ratingKey}`);
      delete owned[section];
    }
    if (!albums.size) continue;
    if (!owned[section]) {
      if (existing.some((entry) => entry.title === title && entry !== mine))
        throw new Error(`Plex already has a collection called "${title}". Choose another name`);
      const made = await plexChange(settings, "POST", "/library/collections", {
        type: ALBUM,
        title,
        smart: 0,
        sectionId: section,
      });
      const id = made?.Metadata?.[0]?.ratingKey;
      if (!id) throw new Error("Plex didn't confirm the new collection");
      owned[section] = { id: String(id), title };
    }
    const route = `/library/collections/${owned[section].id}`;
    const current = new Set((await plexPages(settings, `${route}/children`)).map((entry) => String(entry.ratingKey)));
    for (const id of current)
      if (!albums.has(id)) await plexChange(settings, "DELETE", `${route}/items/${id}`);
    const missing = [...albums].filter((id) => !current.has(id));
    if (missing.length && !machineId) {
      const { MediaContainer: server } = await getJson("Plex", `${baseUrl(settings.plexUrl)}/identity`, {
        headers: { Accept: "application/json" },
      });
      machineId = server?.machineIdentifier;
      if (!machineId) throw new Error("Plex didn't say which server it is");
    }
    for (let start = 0; start < missing.length; start += BATCH)
      await plexChange(settings, "PUT", `${route}/items`, {
        uri: `server://${machineId}/com.plexapp.plugins.library/library/metadata/${missing.slice(start, start + BATCH).join(",")}`,
      });
  }
}
