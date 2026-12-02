import { maskSecrets } from '../secrets';
import type { IcebergName } from './copy';
import { oauth2ServerUriOf } from './target';
import type { IcebergTarget } from './target';

// The few calls to the REST API of the catalog that DuckDB's iceberg extension cannot make (#203, #477): telling a table
// whose metadata is gone, dropping it, and dropping the empty table that OneLake leaves after a failed write. DuckDB
// loads a table before it drops it, and its error does not carry the type of the catalog's error. Everything else goes
// through the extension (`facts.ts`, `copy.ts`, `sync.ts`).

/** The part of `fetch` the client uses; a test passes its own. */
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const REQUEST_TIMEOUT_MS = 15_000;

/** The error of an answer of the catalog as the Iceberg REST specification shapes it: `{ "error": { "type", "message" } }`. */
function catalogErrorOf(text: string): { readonly type?: string; readonly message?: string } {
  try {
    const error = (JSON.parse(text) as { error?: { type?: unknown; message?: unknown } }).error;
    return {
      ...(typeof error?.type === 'string' ? { type: error.type } : {}),
      ...(typeof error?.message === 'string' ? { message: error.message } : {}),
    };
  } catch {
    return {};
  }
}

// The catalog lists the table, but cannot read its metadata file: the file is gone (Iceberg's NotFoundException, which
// Polaris answers with HTTP 400). A table that does not exist is NoSuchTableException with HTTP 404.
const LOST = 'NotFoundException';

async function signIn(
  target: IcebergTarget,
  secret: string | undefined,
  fetcher: Fetch,
): Promise<Record<string, string>> {
  if (target.signIn === 'none') return {};
  if (secret === undefined) {
    throw new Error(
      target.signIn === 'entra'
        ? 'Not signed in with your Microsoft account. Sync to Iceberg signs in.'
        : 'No sign-in is stored for this target. Sync to Iceberg asks for it.',
    );
  }
  if (target.signIn === 'token' || target.signIn === 'entra') return { Authorization: `Bearer ${secret}` };
  const form = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: target.clientId ?? '',
    client_secret: secret,
    scope: target.scope ?? 'PRINCIPAL_ROLE:ALL',
  });
  const response = await fetcher(oauth2ServerUriOf(target), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`The sign-in to the catalog failed (HTTP ${response.status}).`);
  const token = ((await response.json()) as { access_token?: unknown }).access_token;
  if (typeof token !== 'string') throw new Error('The catalog sent no access token.');
  return { Authorization: `Bearer ${token}` };
}

/** The path prefix of the catalog: what `/v1/config` says, else the warehouse name. */
async function prefixOf(
  target: IcebergTarget,
  headers: Record<string, string>,
  fetcher: Fetch,
): Promise<string> {
  const url = `${target.endpoint.replace(/\/+$/, '')}/v1/config?warehouse=${encodeURIComponent(target.warehouse)}`;
  const response = await fetcher(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) return target.warehouse;
  const config = (await response.json()) as {
    overrides?: { prefix?: unknown };
    defaults?: { prefix?: unknown };
  };
  const prefix = config.overrides?.prefix ?? config.defaults?.prefix;
  return typeof prefix === 'string' && prefix !== '' ? prefix : target.warehouse;
}

/** Signs in, and the URL of the table and the headers that ask for it. */
async function tableRequest(
  target: IcebergTarget,
  secret: string | undefined,
  table: IcebergName,
  fetcher: Fetch,
): Promise<{ readonly url: string; readonly headers: Record<string, string> }> {
  const headers = await signIn(target, secret, fetcher);
  const prefix = await prefixOf(target, headers, fetcher);
  return {
    url: `${target.endpoint.replace(/\/+$/, '')}/v1/${encodeURIComponent(prefix)}/namespaces/${encodeURIComponent(table.namespace)}/tables/${encodeURIComponent(table.name)}`,
    headers,
  };
}

/**
 * What the catalog says when it lists the table but its metadata file is gone (see `LOST`), free of the secret;
 * undefined for a table that loads, does not exist or fails in another way.
 */
export async function lostTableReason(
  target: IcebergTarget,
  secret: string | undefined,
  table: IcebergName,
  fetcher: Fetch = fetch,
): Promise<string | undefined> {
  return lostOf(await tableRequest(target, secret, table, fetcher), secret, fetcher);
}

async function lostOf(
  { url, headers }: { readonly url: string; readonly headers: Record<string, string> },
  secret: string | undefined,
  fetcher: Fetch,
): Promise<string | undefined> {
  const response = await fetcher(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (response.ok) return undefined;
  const error = catalogErrorOf(await response.text().catch(() => ''));
  if (error.type !== LOST) return undefined;
  const said = [error.type, error.message].filter((part) => part !== undefined && part !== '').join(': ');
  return maskSecrets(said, secret === undefined ? [] : [secret]).slice(0, 500);
}

/**
 * Drops the table when the catalog lists it but its metadata file is gone (see `LOST`): nobody can read or write it, and
 * DuckDB cannot even drop it, as it loads the table first. The catalog entry is dropped without purge, so no file is
 * deleted. True when it dropped one; a table that loads is never dropped.
 */
export async function dropLostTable(
  target: IcebergTarget,
  secret: string | undefined,
  table: IcebergName,
  fetcher: Fetch = fetch,
): Promise<boolean> {
  const request = await tableRequest(target, secret, table, fetcher);
  if ((await lostOf(request, secret, fetcher)) === undefined) return false;
  const { url, headers } = request;
  const dropped = await fetcher(`${url}?purgeRequested=false`, {
    method: 'DELETE',
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return dropped.ok;
}

/** Whether the answer of the catalog has no current snapshot: none, or -1 as some catalogs write it. */
function hasNoSnapshot(text: string): boolean {
  try {
    const metadata = (JSON.parse(text) as { metadata?: { 'current-snapshot-id'?: unknown } }).metadata;
    const current = metadata?.['current-snapshot-id'];
    // Only absent or -1 counts: a real id may lose digits in JSON.parse, but stays a number other than -1.
    return current === undefined || current === null || current === -1;
  } catch {
    return false;
  }
}

/**
 * Drops the table when the catalog has it without any snapshot: nothing is lost. OneLake creates a table before its
 * data (it does not stage a create), so a write that fails there leaves such an empty table, which DuckDB does not list
 * and which a later create runs into (`AlreadyExistsException`). True when it dropped one. Whether DuckDB lists and
 * drops it on OneLake as it does on Polaris is #478.
 */
export async function dropEmptyTable(
  target: IcebergTarget,
  secret: string | undefined,
  table: IcebergName,
  fetcher: Fetch = fetch,
): Promise<boolean> {
  const { url, headers } = await tableRequest(target, secret, table, fetcher);
  const response = await fetcher(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok || !hasNoSnapshot(await response.text())) return false;
  const dropped = await fetcher(url, {
    method: 'DELETE',
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return dropped.ok;
}
