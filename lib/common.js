export const DAY = 86_400_000;

export const norm = (value) => {
  const text = String(value ?? "").normalize("NFKC").toLowerCase();
  return text.replace(/[^\p{L}\p{N}]+/gu, "") || text.trim();
};
export const songKey = (title, artist) => `${norm(title)}|${norm(artist)}`;
export const trackKey = (title, artist, album) => `${songKey(title, artist)}|${norm(album)}`;
export const baseUrl = (url) => String(url).trim().replace(/\/+$/, "");
export const gb = (bytes) => `${(bytes / 1e9).toFixed(1)} GB`;
export const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

export function number(value, label, fallback, min) {
  const result = value === undefined || value === null || value === "" ? fallback : Number(value);
  if (!Number.isFinite(result) || result < min) throw new Error(`${label} must be at least ${min}`);
  return result;
}

export async function getJson(service, url, options = {}) {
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
