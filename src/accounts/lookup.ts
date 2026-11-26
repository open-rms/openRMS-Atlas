// Cache miss: an account Atlas hasn't heard of yet (signed up, linked a watcher by device flow,
// never opened the site). Fetch it once from Accounts' service API (identity.md §6) and cache it.
import { env } from "../env.js";
import { issuer, serviceToken, upsertRemoteUser, type RemoteUser } from "./reconcile.js";

const RETRY_MS = 60_000; // at most one lookup per account per minute, found or not
const tried = new Map<string, number>();

/** Fill the cache for `sub` from Accounts. Returns true when the account was found and cached. */
export async function fillFromAccounts(sub: string, now = Date.now()): Promise<boolean> {
  if (!env.ACCOUNTS_CLIENT_ID || !env.ACCOUNTS_CLIENT_SECRET) return false;
  const last = tried.get(sub);
  if (last && now - last < RETRY_MS) return false;
  tried.set(sub, now);
  if (tried.size > 10_000) for (const [k, t] of tried) if (now - t >= RETRY_MS) tried.delete(k);
  try {
    const res = await fetch(`${issuer()}/api/v1/users/${encodeURIComponent(sub)}`, {
      headers: { Authorization: `Bearer ${await serviceToken("accounts.read")}` },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 404) return false;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const u = (await res.json()) as RemoteUser;
    if (u.sub !== sub || !u.callsign) return false;
    await upsertRemoteUser(u);
    return true;
  } catch (e) {
    console.error(`[accounts] lookup of an uncached account failed: ${e instanceof Error ? e.message : e}`);
    return false;
  }
}

/** Tests: forget the per-account retry window. */
export function resetLookups() {
  tried.clear();
}
