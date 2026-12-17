import { jsonResponse, errorResponse } from '../middleware/errorHandler.js';
import { authHeader } from '../services/tornApiService.js';

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/admin/api-tester  { path }
// Admin-only. Proxies a single GET to Torn's v2 API using the calling admin's
// own stored key — nothing is pasted in, nothing is logged with the key
// attached. Exists because api.torn.com is blocked from some leadership
// members' own networks, but this Worker calls it constantly without issue —
// so this is just a way to see a raw Torn response without needing to reach
// Torn directly.
//
// `path` can be a bare path ("faction/attacks?limit=5&sort=DESC") or a full
// URL — including the exact prev/next links Torn's own _metadata.links
// returns, which already carry "https://api.torn.com/v2/..." — either way
// it's normalised back down to api.torn.com/v2/<path>, so this can never be
// pointed anywhere else.
//
// comment=OccHub is appended automatically if the caller didn't already
// include one — the same tag every other Torn call this app makes carries,
// so this shows up the same way in that member's own "API usage" history on
// Torn, identifying it as this site rather than an untagged personal call.
// ─────────────────────────────────────────────────────────────────────────────
export async function testApiCall(request, env, user) {
  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse('Invalid JSON body', 400);
  }

  const { path } = body || {};
  if (!path || typeof path !== 'string') return errorResponse('path required, e.g. "faction/attacks?limit=5&sort=DESC"', 400);

  const keyRow = await env.DB.prepare(
    `SELECT api_key FROM users WHERE id = ? AND api_key IS NOT NULL AND (api_key_disabled IS NULL OR api_key_disabled = 0)`
  ).bind(user.userId).first();
  if (!keyRow?.api_key) return errorResponse('No active Torn API key on your account — add one in Settings first', 400);

  let key;
  try { key = atob(keyRow.api_key); } catch { return errorResponse('Stored API key is unreadable', 500); }

  // Strip scheme+host, then a leading "v2/" if the pasted value already had
  // one (true of any full URL, since Torn's own links already include it) —
  // otherwise a full URL would end up doubled to .../v2/v2/...
  let cleanPath = path.replace(/^https?:\/\/[^/]+\//i, '').replace(/^\/+/, '');
  cleanPath = cleanPath.replace(/^v2\/+/i, '');

  if (!/[?&]comment=/i.test(cleanPath)) {
    cleanPath += (cleanPath.includes('?') ? '&' : '?') + 'comment=OccHub';
  }

  const url = `https://api.torn.com/v2/${cleanPath}`;

  let res;
  try {
    res = await fetch(url, { headers: authHeader(key) });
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
