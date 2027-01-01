import { mkdir, readFile, rename, rmdir, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

const EMPTY = {
  checkedAt: null,
  leaving: {},
  keep: {}, // artists
  keepAlbums: {},
  keepSongs: {},
  plays: {},
  paths: {},
  missing: {}, // songs that aren't in Plex, and since when
  collections: {},
  last: null,
};
const statePath = (folder) => path.join(folder, "state.json");

export async function readState(folder) {
  try {
    return { ...structuredClone(EMPTY), ...JSON.parse(await readFile(statePath(folder), "utf8")) };
  } catch (error) {
    if (error.code === "ENOENT") return structuredClone(EMPTY);
    throw error;
  }
}

const LOCK_TOO_OLD = 30_000;

/** Returns false when someone else has the lock. Aurral can run this plugin in two processes, so it is a folder both can see. */
async function take(lock) {
  const age = await stat(lock).then(({ mtimeMs }) => Date.now() - mtimeMs, () => 0);
  if (age > LOCK_TOO_OLD) await rmdir(lock).catch(() => {});
  try {
    await mkdir(lock);
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

/** Keeps the lock fresh while the work runs. A process that is stopped leaves it to grow old. */
async function holding(lock, work) {
  const beat = setInterval(() => utimes(lock, new Date(), new Date()).catch(() => {}), LOCK_TOO_OLD / 3);
  try {
    return await work();
  } finally {
    clearInterval(beat);
    await rmdir(lock).catch(() => {});
  }
}

let queue = Promise.resolve();
/** Runs state changes one at a time, so a play or a Keep during a check is never lost. */
export function changeState(folder, change) {
  const run = queue.then(async () => {
    const lock = path.join(folder, "state.lock");
    while (!(await take(lock))) await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 30));
    return holding(lock, async () => {
      const state = await readState(folder);
      const result = await change(state);
      const temporary = `${statePath(folder)}.tmp`;
      await writeFile(temporary, JSON.stringify(state));
      await rename(temporary, statePath(folder));
      return result;
    });
  });
  queue = run.catch(() => {});
  return run;
}

/** Returns null when a check is already running. */
export async function onlyCheck(folder, work) {
  const lock = path.join(folder, "check.lock");
  return (await take(lock)) ? holding(lock, work) : null;
}
