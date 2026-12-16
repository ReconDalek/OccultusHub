import { jsonResponse, errorResponse } from '../middleware/errorHandler.js';

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/admin/api-tester  { path, key }
// Admin-only. Proxies a single GET to Torn's v2 API using a key pasted in for
// this one call — nothing is stored, nothing is logged with the key attached.
// Exists because api.torn.com is blocked from some leadership members' own
// networks, but this Worker calls it constantly without issue — so this is
// just a way to see a raw Torn response without needing to reach Torn
// directly. Host is hardcoded to api.torn.com; `path` is appended as-is after
// it, so there's nowhere else this can be pointed.
// ─────────────────────────────────────────────────────────────────────────────
export async function testApiCall(request, env, user) {
  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse('Invalid JSON body', 400);
  }

  const { path, key } = body || {};
  if (!path || typeof path !== 'string') return errorResponse('path required, e.g. "faction/attacks?limit=5&sort=DESC"', 400);
  if (!key || typeof key !== 'string') return errorResponse('key required', 400);

  // Strip any accidental leading slash/scheme/host so this can only ever hit
  // api.torn.com/v2/<path> — never used to proxy to an arbitrary host.
  const cleanPath = path.replace(/^https?:\/\/[^/]+\//i, '').replace(/^\/+/, '');
  const url = `https://api.torn.com/v2/${cleanPath}`;

  let res;
  try {
    res = await fetch(url, { headers: { Authorization: `ApiKey ${key}` } });
  } catch (e) {
    return errorResponse('Request to Torn failed: ' + e.message, 502);
  }

  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = null; }

  return jsonResponse({
    requested_url: url,
    status: res.status,
    body: json ?? text,
  });
}
