/** A shop could not be read. The message is shown to the person as it is. */
export class ShopError extends Error {
  constructor(message: string, readonly reconnect = false) {
    super(message);
  }
}

/** Fetch from a shop, turning every failure into a sentence. Bodies are never logged. */
export async function shopFetch(name: string, url: string, headers: Record<string, string>): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { headers, cache: 'no-store', signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new ShopError(`${name} did not answer. Try again in a minute.`);
  }
  if (res.ok) return res;
  console.error(`[sales] ${name} orders ${res.status}`);
  if (res.status === 401 || res.status === 403) {
    throw new ShopError(`${name} refused to share its orders. The app needs permission to read them.`, true);
  }
  throw new ShopError(res.status === 429 ? `${name} is busy. Try again in a minute.` : `${name} returned an error (${res.status}).`);
}

/** A partial list would look complete, so give up loudly past this. */
export const MAX_PAGES = 20;
export const tooMany = (name: string) => new ShopError(`Too many ${name} orders to read at once.`);
