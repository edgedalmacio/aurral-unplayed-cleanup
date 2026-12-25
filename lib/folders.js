import { readdir, realpath, rm, rmdir } from "node:fs/promises";
import path from "node:path";

const LEFTOVER_TYPES = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".nfo", ".lrc"]);
const LEFTOVER_NAMES = new Set([".ds_store", "thumbs.db"]);

const isLeftover = (entry) =>
  entry.isFile() &&
  (LEFTOVER_TYPES.has(path.extname(entry.name).toLowerCase()) || LEFTOVER_NAMES.has(entry.name.toLowerCase()));

const isInside = (folder, root) => folder.startsWith(`${root}${path.sep}`);

/** Lists a folder, or returns null when it is already gone. */
async function list(folder, root) {
  try {
    // A link could lead out of the Library, so check where the folder really is.
    if (!isInside(await realpath(folder), root)) return undefined;
    return await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Removes a folder that has only covers, .nfo and lyrics left, then does the same for its parents,
 * up to the Library folder. One file or folder it doesn't know keeps the whole folder.
 */
export async function removeLeftoverFolder(start, libraryFolder) {
  const root = await realpath(libraryFolder);
  let removed = 0;
  let folder = path.resolve(start);
  while (isInside(folder, path.resolve(libraryFolder))) {
    const entries = await list(folder, root);
    if (entries === undefined || entries?.some((entry) => !isLeftover(entry))) break;
    if (entries) {
      for (const entry of entries) await rm(path.join(folder, entry.name), { force: true });
      await rmdir(folder);
      removed += 1;
    }
    folder = path.dirname(folder);
  }
  return removed;
}
