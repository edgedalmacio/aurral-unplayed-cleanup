import { constants } from "node:fs";
import { access, copyFile, link, lstat, mkdir, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { DAY, number } from "./common.js";

// Emptying only ever touches this folder, so a wrong setting can't delete someone's files.
const OWN_FOLDER = "Unplayed Cleanup";
// Aurral scans everything in the Library except folders that start with a dot.
const HIDDEN_FOLDER = ".aurral-unplayed-cleanup";
const RECYCLE_BINS = new Set(["#recycle", "@recycle", "$recycle.bin"]);
const DATED = /^(\d{4})-(\d{2})-(\d{2})$/;

const inside = (child, parent) => child === parent || child.startsWith(parent === path.sep ? parent : `${parent}${path.sep}`);
const pad = (value) => String(value).padStart(2, "0");
const dayName = (at) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};
const exists = (file) => lstat(file).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; });

/** Returns null when no recycle folder is set, and throws when the folder can't be used. */
export async function openRecycleFolder(settings, libraryFolder) {
  const folder = String(settings.recycleFolder ?? "").trim();
  if (!folder) return null;
  const keepDays = number(settings.recycleDays, "Days to keep recycled songs", 7, 0);
  if (!path.isAbsolute(folder)) throw new Error("The recycle folder must be a full path, starting with /");
  let root;
  try {
    root = await realpath(folder);
    if (!(await stat(root)).isDirectory()) throw new Error("not a folder");
    await access(root, constants.W_OK | constants.X_OK);
  } catch {
    throw new Error("Aurral can't find or write to the recycle folder. Create it first, and use the path Aurral sees");
  }
  const library = await realpath(libraryFolder);
  if (inside(library, root)) throw new Error("The recycle folder can't be the Library folder or contain it");
  const parts = inside(root, library) ? path.relative(library, root).split(path.sep) : [];
  const hidden = parts.some((part) => part.startsWith("."));
  const bin = parts.some((part) => RECYCLE_BINS.has(part.toLowerCase()));
  if (parts.length && !hidden && !bin)
    throw new Error("Aurral would add recycled songs to the Library again. Use a recycle bin such as #recycle, or a folder outside the Library");
  return { root, library, keepDays, inLibrary: parts.length > 0, own: path.join(root, bin && !hidden ? HIDDEN_FOLDER : OWN_FOLDER) };
}

/**
 * Puts a second copy in the recycle folder and leaves the song where it is. Aurral then deletes the
 * original, so whatever goes wrong, at least one copy is left.
 */
export async function recycleCopy(recycle, file, now) {
  if (!(await exists(file))) return null;
  const source = await realpath(file);
  const place = inside(source, recycle.library) ? path.relative(recycle.library, source) : path.basename(source);
  const target = path.join(recycle.own, dayName(now), place);
  // Emptying the NAS's recycle bin removes these folders, so they are made again when needed.
  await mkdir(path.dirname(target), { recursive: true });
  if (recycle.inLibrary) await writeFile(path.join(recycle.own, ".plexignore"), "*\n");
  const { dir, name, ext } = path.parse(target);
  for (let index = 1; ; index += 1) {
    const copy = index === 1 ? target : path.join(dir, `${name}_${index}${ext}`);
    try {
      // On the same disk this is instant and takes no space.
      await link(source, copy);
      return { file, copy };
    } catch (error) {
      if (error.code === "EEXIST") continue;
    }
    try {
      await copyFile(source, copy, constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code === "EEXIST") continue;
      await rm(copy, { force: true });
      throw error;
    }
    if ((await stat(copy)).size !== (await stat(source)).size) {
      await rm(copy, { force: true });
      throw new Error("The copy is incomplete");
    }
    return { file, copy };
  }
}

/** Removes copies of songs that are still in place, because Aurral didn't delete them. */
export async function dropUnneededCopies(copies) {
  for (const { file, copy } of copies) if (await exists(file)) await rm(copy, { force: true });
}

/** Deletes this plugin's dated folders once they are old enough. */
export async function emptyRecycleFolder(recycle, now) {
  if (!recycle.keepDays) return 0;
  const { own } = recycle;
  if (!(await exists(own)) || !(await lstat(own)).isDirectory()) return 0;
  let removed = 0;
  for (const entry of await readdir(own, { withFileTypes: true })) {
    const match = DATED.exec(entry.name);
    if (!match || !entry.isDirectory()) continue;
    const [, year, month, day] = match.map(Number);
    if (now - new Date(year, month - 1, day).getTime() < (recycle.keepDays + 1) * DAY) continue;
    await rm(path.join(own, entry.name), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}
