import { jsonResponse, errorResponse } from '../middleware/errorHandler.js';
import { getRandomUserApiKey, getStaffApiKeyForFaction, fetchWithRetry } from '../services/tornApiService.js';
import { recordBonusHitEntries, MERIT_THRESHOLDS, ALL_BONUS_POSITIONS, meritTypeForChainPosition } from './meritController.js';
import { TARGET_LENGTHS, estimateChainDuration } from './chainController.js';
import { parseArmoryEntry } from './warController.js';

const TORN_API_BASE = 'https://api.torn.com/v2';
const DISCORD_API = 'https://discord.com/api/v10';
const FACTION_IDS = [33097, 9728, 9171];
const FACTION_NAMES = { 33097: 'Occultus', 9728: 'Occul2us', 9171: 'Occul3us' };
const HOUR = 3600;

function validFactionId(raw) {
  const id = parseInt(raw, 10);
  return FACTION_IDS.includes(id) ? id : null;
}

// Bot-facing auth — shared secret, same pattern as the OC Inactivity/OD
// reimbursement bot endpoints. The Discord bot has no JWT, so it can't go
// through the member/leadership checks the website routes use.
function checkChainBotSecret(request, env) {
  const auth = request.headers.get('Authorization') || '';
  return !!env.CHAIN_BOT_SECRET && auth === `Bearer ${env.CHAIN_BOT_SECRET}`;
}

// The actual Torn call, shared by the website's session-gated endpoint and
// the bot-facing one (which manages its own watch state and isn't gated by
// a website session). The faction chain endpoint is public — any valid key
// can read any faction's chain status — so this draws from the full
// submitted-key pool rather than requiring one belonging to this specific
// faction's own leadership, which would fail outright if that faction
// happened to have no staff key on file.
async function fetchLiveChainFromTorn(env, factionId) {
  const keyProbe = await getRandomUserApiKey(env);
  if (!keyProbe?.key) {
    const err = new Error('No API key available');
    err.status = 503;
    throw err;
  }

  const data = await fetchWithRetry(
    `${TORN_API_BASE}/faction/${factionId}/chain`,
    (tried) => getRandomUserApiKey(env, tried),
    env
  );

  const chain = data.chain || {};
  let status = 'idle';
  if (chain.timeout > 0) status = 'active';
  else if (chain.cooldown > 0) status = 'cooldown';

  return {
    factionId,
    status,
    current: chain.current || 0,
    timeout: chain.timeout || 0,
    cooldown: chain.cooldown || 0,
    start: chain.start || 0,
    end: chain.end || 0,
    fetchedAt: Math.floor(Date.now() / 1000),
  };
}

// Deterministic simulated chain data for test mode — no Torn call. Cycles
// through a 5-minute window per "hit" window so the countdown, hit count, and
// the urgent/about-to-drop styling all get exercised automatically without
// needing a real chain or any manual input.
const TEST_CYCLE_SECONDS = 300;
const TEST_HIT_INTERVAL_SECONDS = 20;

function generateTestChainData(factionId, session) {
  const nowSecs = Math.floor(Date.now() / 1000);
  const elapsed = Math.max(0, nowSecs - (session.started_at || nowSecs));
  const cyclePos = elapsed % TEST_CYCLE_SECONDS;

  return {
    factionId,
    status: 'active',
    current: Math.floor(elapsed / TEST_HIT_INTERVAL_SECONDS) + 1,
    timeout: TEST_CYCLE_SECONDS - cyclePos,
    cooldown: 0,
    start: session.started_at,
    end: 0,
    fetchedAt: nowSecs,
    isTest: true,
  };
}

// Reads the faction's current session row, flipping a 'scheduled' session to
// 'active' once its scheduled_start has passed (lazily, on read — no cron
// needed). Returns null if nothing is scheduled/active.
async function loadCurrentSession(env, factionId) {
  const row = await env.DB.prepare(
    `SELECT * FROM chain_watch_sessions WHERE faction_id = ? AND status IN ('scheduled','active') ORDER BY id DESC LIMIT 1`
  ).bind(factionId).first();
  if (!row) return null;

  const nowSecs = Math.floor(Date.now() / 1000);
  if (row.status === 'scheduled' && row.scheduled_start != null && row.scheduled_start <= nowSecs) {
    await env.DB.prepare(
      `UPDATE chain_watch_sessions SET status = 'active', started_at = ? WHERE id = ?`
    ).bind(nowSecs, row.id).run();
    row.status = 'active';
    row.started_at = nowSecs;
  }
  return row;
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/chain-watcher/session?faction_id=X
// Cheap, DB-only — tells the frontend whether it should even be polling the
// live Torn endpoint. No Torn API call happens here.
// ─────────────────────────────────────────────────────────────────────────────
export async function getActiveSession(request, env) {
  const url = new URL(request.url);
  const factionId = validFactionId(url.searchParams.get('faction_id'));
  if (!factionId) return errorResponse('Invalid or missing faction_id', 400);

  try {
    const session = await loadCurrentSession(env, factionId);
    return jsonResponse({ session });
  } catch (err) {
    console.error('getActiveSession error:', err);
    return errorResponse('Failed to fetch session', 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/chain-watcher/session  { faction_id, scheduled_start?, is_test?, target_length? }
// Leadership-only (enforced in routes.js). scheduled_start omitted/in the
// past = starts immediately; otherwise the session stays 'scheduled' until
// that time, and no Torn polling happens in the meantime. is_test starts a
// simulated chain (always immediately — there's no reason to schedule a test
// for later) so the live view can be exercised without a real chain.
// target_length is an optional goal chain length, one of TARGET_LENGTHS.
// ─────────────────────────────────────────────────────────────────────────────
export async function scheduleSession(request, env, user) {
  try {
    const body = await request.json();
    const factionId = validFactionId(body.faction_id);
    if (!factionId) return errorResponse('Invalid or missing faction_id', 400);

    const existing = await loadCurrentSession(env, factionId);
    if (existing) return errorResponse('A chain watch is already scheduled or active for this faction', 409);

    let targetLength = null;
    if (body.target_length != null) {
      const t = parseInt(body.target_length, 10);
      if (!TARGET_LENGTHS.includes(t)) return errorResponse('Invalid target_length', 400);
      targetLength = t;
    }

    const nowSecs = Math.floor(Date.now() / 1000);
    const isTest = !!body.is_test;
    const scheduledStart = isTest ? null : (body.scheduled_start ? parseInt(body.scheduled_start, 10) : null);
    const startsNow = isTest || !scheduledStart || scheduledStart <= nowSecs;

    const result = await env.DB.prepare(
      `INSERT INTO chain_watch_sessions (faction_id, status, scheduled_start, started_at, created_by, is_test, target_length)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      factionId,
      startsNow ? 'active' : 'scheduled',
      scheduledStart,
      startsNow ? nowSecs : null,
      user.tornUserId,
      isTest ? 1 : 0,
      targetLength
    ).run();

    return jsonResponse({ success: true, id: result.meta.last_row_id });
  } catch (err) {
    console.error('scheduleSession error:', err);
    return errorResponse('Failed to schedule chain watch', 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PUT /api/chain-watcher/session/:id  { scheduled_start?, target_length? }
// Leadership-only. Edits a still-'scheduled' session's start time and/or
// target — nothing else. Does not touch chain_watch_shifts at all: moving the
// start later can leave shift sign-ups stranded before the chain actually
// begins, but that's surfaced as a warning in the frontend (which has the
// shift list already) before it calls this, not handled here. If the new
// time has already passed, the session goes active immediately, same as
// scheduleSession does for a same-faction POST.
// ─────────────────────────────────────────────────────────────────────────────
export async function rescheduleSession(request, env, user) {
  try {
    const match = new URL(request.url).pathname.match(/\/api\/chain-watcher\/session\/(?<id>\d+)$/);
    const id = match?.groups?.id;
    if (!id) return errorResponse('Invalid session id', 400);

    const session = await env.DB.prepare(
      `SELECT * FROM chain_watch_sessions WHERE id = ? AND status = 'scheduled'`
    ).bind(id).first();
    if (!session) return errorResponse('Session not found or not scheduled', 404);

    const body = await request.json();

    let targetLength = session.target_length;
    if (body.target_length !== undefined) {
      if (body.target_length === null) {
        targetLength = null;
      } else {
        const t = parseInt(body.target_length, 10);
        if (!TARGET_LENGTHS.includes(t)) return errorResponse('Invalid target_length', 400);
        targetLength = t;
      }
    }

    let scheduledStart = session.scheduled_start;
    if (body.scheduled_start !== undefined) {
      const ts = parseInt(body.scheduled_start, 10);
      if (!ts) return errorResponse('Invalid scheduled_start', 400);
      scheduledStart = ts;
    }

    const nowSecs = Math.floor(Date.now() / 1000);
    const startsNow = scheduledStart <= nowSecs;

    await env.DB.prepare(
      `UPDATE chain_watch_sessions
       SET scheduled_start = ?, target_length = ?, status = ?, started_at = ?
       WHERE id = ?`
    ).bind(
      scheduledStart,
      targetLength,
      startsNow ? 'active' : 'scheduled',
      startsNow ? nowSecs : null,
      id
    ).run();

    return jsonResponse({ success: true });
  } catch (err) {
    console.error('rescheduleSession error:', err);
    return errorResponse('Failed to reschedule chain watch', 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/chain-watcher/target-estimate?faction_id=X&target=Y — leadership-
// only. Estimated time to reach a target chain length, from this faction's
// own chain history — see estimateChainDuration for the method/caveats.
// ─────────────────────────────────────────────────────────────────────────────
export async function getTargetEstimate(request, env) {
  const url = new URL(request.url);
  const factionId = validFactionId(url.searchParams.get('faction_id'));
  const target = parseInt(url.searchParams.get('target'), 10);
  if (!factionId) return errorResponse('Invalid or missing faction_id', 400);
  if (!TARGET_LENGTHS.includes(target)) return errorResponse('Invalid target', 400);

  try {
    const estimate = await estimateChainDuration(env, factionId, target);
    return jsonResponse({ target, ...estimate });
  } catch (err) {
    console.error('getTargetEstimate error:', err);
    return errorResponse('Failed to compute estimate', 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/chain-watcher/session/:id/end — leadership-only.
// Ending a test session also runs a synthetic bonus-hit report through the
// same recordBonusHitEntries insertion a real chain uses — one simulated hit
// at each merit type's lowest threshold, attributed to the leader ending it —
// so the whole auto-tracking pipeline (chain_bonus_hits log + member_merits
// auto-award) can be verified on demand without a real chain ever running.
// ─────────────────────────────────────────────────────────────────────────────
export async function endSession(request, env, user) {
  try {
    const match = new URL(request.url).pathname.match(/\/api\/chain-watcher\/session\/(?<id>\d+)\/end/);
    const id = match?.groups?.id;
    if (!id) return errorResponse('Invalid session id', 400);

    const session = await env.DB.prepare(
      `SELECT * FROM chain_watch_sessions WHERE id = ? AND status IN ('scheduled','active')`
    ).bind(id).first();
    if (!session) return errorResponse('Session not found or already ended', 404);

    const nowSecs = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      `UPDATE chain_watch_sessions SET status = 'ended', ended_at = ? WHERE id = ?`
    ).bind(nowSecs, id).run();

    let meritTest = null;
    if (session.is_test) {
      const testChainId = -session.id; // negative — can never collide with a real Torn chain id
      const bonuses = Object.values(MERIT_THRESHOLDS).map((positions) => ({
        attacker_id: user.tornUserId,
        chain: positions[0],
        respect: null,
      }));
      meritTest = await recordBonusHitEntries(env, testChainId, session.faction_id, bonuses);
    }

    return jsonResponse({ success: true, meritTest });
  } catch (err) {
    console.error('endSession error:', err);
    return errorResponse('Failed to end session', 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/chain-watcher/live?faction_id=X
// Live proxy to Torn's chain endpoint — must use a key belonging to that exact
// faction, since Torn scopes the chain selection to the key's own faction.
// Only actually calls Torn while a session is active; otherwise this is a
// cheap no-op so a stray/old client polling this can't burn API quota.
// ─────────────────────────────────────────────────────────────────────────────
export async function getLiveStatus(request, env, user, ctx) {
  const url = new URL(request.url);
  const factionId = validFactionId(url.searchParams.get('faction_id'));
  if (!factionId) return errorResponse('Invalid or missing faction_id', 400);

  try {
    const session = await loadCurrentSession(env, factionId);
    if (!session || session.status !== 'active') {
      return jsonResponse({ factionId, status: 'no_session', fetchedAt: Math.floor(Date.now() / 1000) });
    }

    // Only counts as "watching" once there's an actual live timer to watch —
    // a stray/old tab polling with no active session doesn't count. Best
    // effort: never let a tracking hiccup break the actual poll response.
    const viewers = await trackViewer(env, user.tornUserId, factionId).catch((e) => {
      console.error('trackViewer error:', e);
      return null;
    });

    if (session.is_test) return jsonResponse({ ...generateTestChainData(factionId, session), viewers, bonusAwards: [] });

    const liveData = await fetchLiveChainFromTorn(env, factionId);

    // Fire-and-forget — the attack/armory sync pages through Torn's API
    // sequentially (can take several seconds), so it must NOT block this
    // response. Broke live polling in production the first time this was
    // written as a synchronous `await` here (2026-10-27): every ~8s the one
    // viewer whose poll won the throttle claim could take many extra
    // seconds, well past what the frontend's poll loop expects, reading as
    // "endlessly loading". ctx.waitUntil lets the response return with the
    // chain's actual timer data immediately regardless of how long the
    // background sync takes; its results just show up on a later poll.
    if (liveData.current > 0 && ctx) {
      ctx.waitUntil((async () => {
        try {
          const syncResult = await syncChainAttacks(env, session, factionId, liveData.current);
          // Armory sync piggybacks on the same throttle claim as the attack
          // sync (whichever poll wins that tick does both) rather than its
          // own separate claim — no reason to double the Torn API traffic.
          if (!syncResult.skipped) {
            await syncChainArmory(env, session, factionId);
          }
        } catch (e) {
          console.error('live chain sync error:', e);
        }
      })());
    }
    const bonusAwards = await fetchRecentBonusAwards(env, session.id).catch(() => []);

    return jsonResponse({ ...liveData, viewers, bonusAwards });
  } catch (err) {
    console.error('getLiveStatus error:', err);
    return errorResponse(err.status ? err.message : `Torn API error: ${err.message}`, err.status || 502);
  }
}

const VIEWER_ACTIVE_WINDOW_SECONDS = 15; // a little more than the 10s client poll interval

// Upserts this user's "last polled" timestamp, then returns how many
// viewers are currently active (polled within the last 15s) for this
// faction and overall (all factions combined), bumping the all-time peak(s)
// if this moment's count is a new high.
async function trackViewer(env, tornUserId, factionId) {
  const nowSecs = Math.floor(Date.now() / 1000);
  const cutoff = nowSecs - VIEWER_ACTIVE_WINDOW_SECONDS;

  await env.DB.prepare(
    `INSERT INTO chain_watch_viewers (torn_user_id, faction_id, last_polled_at) VALUES (?, ?, ?)
     ON CONFLICT(torn_user_id, faction_id) DO UPDATE SET last_polled_at = excluded.last_polled_at`
  ).bind(tornUserId, factionId, nowSecs).run();

  const { count: current } = await env.DB.prepare(
    `SELECT COUNT(*) AS count FROM chain_watch_viewers WHERE faction_id = ? AND last_polled_at >= ?`
  ).bind(factionId, cutoff).first();

  const { count: currentOverall } = await env.DB.prepare(
    `SELECT COUNT(*) AS count FROM chain_watch_viewers WHERE last_polled_at >= ?`
  ).bind(cutoff).first();

  const [perFaction, overall] = await Promise.all([
    bumpViewerPeak(env, factionId, current),
    bumpViewerPeak(env, 0, currentOverall),
  ]);

  return {
    current, peak: perFaction.peak_count, peakAt: perFaction.peak_at,
    currentOverall, peakOverall: overall.peak_count, peakOverallAt: overall.peak_at,
  };
}

// faction_id = 0 is the combined/overall peak across all factions at once.
async function bumpViewerPeak(env, factionId, currentCount) {
  const existing = await env.DB.prepare(
    `SELECT peak_count, peak_at FROM chain_watch_viewer_peaks WHERE faction_id = ?`
  ).bind(factionId).first();

  if (!existing) {
    await env.DB.prepare(
      `INSERT INTO chain_watch_viewer_peaks (faction_id, peak_count, peak_at) VALUES (?, ?, CURRENT_TIMESTAMP)`
    ).bind(factionId, currentCount).run();
    return { peak_count: currentCount, peak_at: new Date().toISOString() };
  }

  if (currentCount > existing.peak_count) {
    await env.DB.prepare(
      `UPDATE chain_watch_viewer_peaks SET peak_count = ?, peak_at = CURRENT_TIMESTAMP WHERE faction_id = ?`
    ).bind(currentCount, factionId).run();
    return { peak_count: currentCount, peak_at: new Date().toISOString() };
  }

  return existing;
}

const SYNC_CHECK_INTERVAL_SECONDS = 8; // throttles the /faction/attacks lookup to roughly once per poll cycle, regardless of viewer count
const SYNC_LOOKBACK_PAGES = 10; // up to 1,000 attacks per routine check — a generous budget for the gap since the last check, not a fixed "recent window"
const BONUS_NOTICE_WINDOW_SECONDS = 20; // how long a freshly-detected bonus hit stays visible to pollers that didn't win the check
const ARMORY_SYNC_LOOKBACK_PAGES = 5;

// Claims the "sync" job for this poll tick (first poll past the throttle
// window wins; everyone else skips it this tick — same claim pattern as a
// single-winner optimistic UPDATE), then walks the faction's own attack log
// (the only live source with a per-attack chain position — Torn's
// chainreport isn't available until the chain itself has ended) to do two
// things in one pass: (1) record every chain-counted attack by one of our
// own members into chain_watch_attacks — the source for the live Attacks/
// Energy Out economics — and (2) attribute any bonus-threshold position
// the chain has already passed to whoever landed it, same as before.
//
// Confirmed live (2026-10-26): a fixed "last 300 attacks from now" window
// only works right after a threshold is crossed — once a chain has run long
// enough without anyone's poll happening to trigger a check in between, an
// earlier attack falls permanently out of that window (a chain at position
// 14734 could no longer find position 10000, hours in the past). Fixed with
// a per-session watermark (`session.attack_sync_watermark`, the highest
// attack id already scanned): each check only has to cover the gap since
// the LAST check, not a fixed recent slice, so it keeps up under normal
// viewing. If a gap builds up anyway (nobody watched for a while) the
// watermark still advances to whatever was actually scanned this run,
// trading "never catches up" for "makes steady forward progress" — call
// with `force`/a larger `maxPages` (see backfillChainEconomics) to
// deliberately close a big gap in one go instead.
async function syncChainAttacks(env, session, factionId, currentPosition, { force = false, maxPages = SYNC_LOOKBACK_PAGES, resumeFromTs = null, onProgress = null } = {}) {
  const nowSecs = Math.floor(Date.now() / 1000);
  if (!force) {
    const claim = await env.DB.prepare(
      `UPDATE chain_watch_sessions SET last_bonus_check_at = ?
       WHERE id = ? AND (last_bonus_check_at IS NULL OR last_bonus_check_at <= ?)`
    ).bind(nowSecs, session.id, nowSecs - SYNC_CHECK_INTERVAL_SECONDS).run();
    if (!claim.meta?.changes) return { skipped: true };
  }

  const { results: already } = await env.DB.prepare(
    `SELECT chain_position FROM chain_watch_bonus_detections WHERE session_id = ?`
  ).bind(session.id).all();
  const pendingBonus = new Set(
    ALL_BONUS_POSITIONS.filter(p => p <= currentPosition && !(already || []).some(r => r.chain_position === p))
  );

  const keyProbe = await getStaffApiKeyForFaction(env, factionId);
  if (!keyProbe?.key) return { error: 'no staff key available' };

  const watermark = force ? 0 : (session.attack_sync_watermark || 0);
  let url = `${TORN_API_BASE}/faction/attacks?limit=100&sort=DESC&comment=OccHub` + (resumeFromTs ? `&to=${resumeFromTs}` : '');
  let maxIdSeen = watermark;
  let newAttacks = 0;
  let oldestTsSeen = null;
  let reachedSessionStart = false;

  for (let page = 0; page < maxPages; page++) {
    let data;
    try {
      data = await fetchWithRetry(url, () => getStaffApiKeyForFaction(env, factionId), env);
    } catch (e) {
      console.error('syncChainAttacks attacks fetch failed:', e.message);
      break;
    }

    const attacks = data.attacks || [];
    if (!attacks.length) { reachedSessionStart = true; break; }

    let stop = false;
    for (const attack of attacks) {
      oldestTsSeen = attack.started;
      if (attack.id <= watermark || attack.started < session.started_at) { stop = true; reachedSessionStart = true; break; }
      if (attack.id > maxIdSeen) maxIdSeen = attack.id;
      if (!(attack.chain > 0 && attack.attacker?.id && attack.attacker?.faction?.id === factionId)) continue;

      const { meta } = await env.DB.prepare(
        `INSERT OR IGNORE INTO chain_watch_attacks (session_id, torn_attack_id, attacker_id, attacker_name, chain_position, respect_gain, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).bind(session.id, attack.id, attack.attacker.id, attack.attacker.name ?? null, attack.chain, attack.respect_gain ?? 0, attack.started).run();
      if (meta?.changes > 0) newAttacks++;

      if (pendingBonus.has(attack.chain)) {
        const meritType = meritTypeForChainPosition(attack.chain);
        if (meritType) {
          await env.DB.prepare(
            `INSERT OR IGNORE INTO member_merits (torn_user_id, merit_type) VALUES (?, ?)`
          ).bind(attack.attacker.id, meritType).run();
          await env.DB.prepare(
            `INSERT OR IGNORE INTO chain_watch_bonus_detections (session_id, chain_position, torn_user_id, merit_type, detected_at)
             VALUES (?, ?, ?, ?, ?)`
          ).bind(session.id, attack.chain, attack.attacker.id, meritType, nowSecs).run();
          pendingBonus.delete(attack.chain);
        }
      }
    }
    if (stop) break;
    if (onProgress && page % 10 === 9) await onProgress({ page: page + 1, newAttacks, oldestTsSeen });

    const prevUrl = data._metadata?.links?.prev;
    if (!prevUrl) { reachedSessionStart = true; break; }
    url = `${TORN_API_BASE}/faction/attacks?limit=100&sort=DESC&comment=OccHub&to=${new URL(prevUrl).searchParams.get('to')}`;
  }

  if (maxIdSeen > (session.attack_sync_watermark || 0)) {
    await env.DB.prepare(
      `UPDATE chain_watch_sessions SET attack_sync_watermark = ? WHERE id = ?`
    ).bind(maxIdSeen, session.id).run();
  }
  return { newAttacks, reachedSessionStart, oldestTsSeen };
}

// Mirrors war tracking's armory-usage ingestion (same news feed, same
// parser) but scoped to a chain watch session instead of a war — the
// source for "Faction Energy In". Paginates OLDEST-reachable-first via the
// `to=` cursor same as war tracking, stopping at session.started_at, an
// already-logged item (once armory_backfilled), running out of pages, or
// the page cap.
async function syncChainArmory(env, session, factionId, { force = false, maxPages = ARMORY_SYNC_LOOKBACK_PAGES, resumeFromTs = null } = {}) {
  const keyProbe = await getStaffApiKeyForFaction(env, factionId);
  if (!keyProbe?.key) return { error: 'no staff key available' };

  const backfilled = !!session.armory_backfilled;
  const baseUrl = `${TORN_API_BASE}/faction/news?striptags=false&limit=100&sort=DESC&cat=armoryAction&comment=OccHub&from=${session.started_at}`;
  let url = baseUrl + (resumeFromTs ? `&to=${resumeFromTs}` : '');
  let newUsage = 0;
  let reachedStart = false;
  let oldestTsSeen = null;

  for (let page = 0; page < maxPages; page++) {
    let data;
    try {
      data = await fetchWithRetry(url, () => getStaffApiKeyForFaction(env, factionId), env);
    } catch (e) {
      console.error('syncChainArmory news fetch failed:', e.message);
      break;
    }

    const items = data.news || [];
    if (!items.length) { reachedStart = true; break; }

    let pageDup = 0;
    for (const item of items) {
      const parsed = parseArmoryEntry(item.text) || parseRefillEntry(item.text);
      if (!parsed) continue;
      const { meta } = await env.DB.prepare(
        `INSERT OR IGNORE INTO chain_watch_armory_usage (session_id, torn_news_id, torn_user_id, username, item_name, used_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(session.id, item.id, parsed.torn_user_id, parsed.username, parsed.item_name, item.timestamp).run();
      if (meta?.changes > 0) newUsage++; else pageDup++;
    }
    if (pageDup > 0 && backfilled && !force) break; // caught up with already-logged news

    const oldestTs = items[items.length - 1].timestamp;
    oldestTsSeen = oldestTs;
    if (oldestTs <= session.started_at) { reachedStart = true; break; }

    const prevUrl = data._metadata?.links?.prev;
    if (!prevUrl) { reachedStart = true; break; }
    url = `${baseUrl}&to=${new URL(prevUrl).searchParams.get('to')}`;
  }

  if (!backfilled && reachedStart) {
    await env.DB.prepare(`UPDATE chain_watch_sessions SET armory_backfilled = 1 WHERE id = ?`).bind(session.id).run();
  }
  return { newUsage, reachedStart, oldestTsSeen };
}

// ─────────────────────────────────────────────────────────────────────────────
// Live chain economics — Attacks / Energy Out / Energy In (faction + personal,
// with a combined total) / ODs, per member and faction-wide, for the chain
// currently (or most recently) being watched.
// ─────────────────────────────────────────────────────────────────────────────

const ENERGY_PER_XANAX = 250;
const ENERGY_PER_REFILL = 100;
const ENERGY_PER_REFILL_DONATOR = 150;

// Each "Can of ___" flavour gives a different base amount (confirmed against
// the Torn wiki, 2026-10-27) — a flat 150 for all of them was wrong.
const CAN_ENERGY = {
  'Can of Goose Juice': 5,
  'Can of Damp Valley': 10,
  'Can of Crocozade': 15,
  'Can of Munster': 20,
  'Can of Santa Shooters': 20,
  'Can of Red Cow': 25,
  'Can of Rockstar Rudolph': 25,
  'Can of Taurine Elite': 30,
  'Can of X-MASS': 30,
};
// Personal (non-armory) can usage only gives a flavour-blind total count
// (items.used.energy) — there's no way to know which can was drunk, so a
// personal can is valued at the average of the known flavours (20).
const AVERAGE_CAN_ENERGY = Math.round(
  Object.values(CAN_ENERGY).reduce((a, b) => a + b, 0) / Object.keys(CAN_ENERGY).length
);

// Faction news uses "faction's X items" for item withdrawals (parseArmoryEntry,
// in warController.js) — an energy refill isn't an item, so it needs its own
// pattern. Exact wording unconfirmed (no sample seen yet); matches any
// armoryAction entry mentioning both "refill" and "energy".
function parseRefillEntry(text) {
  if (!/refill/i.test(text) || !/energy/i.test(text)) return null;
  const userM = text.match(/XID=(\d+)[^>]*>([^<]+)<\/a>/);
  if (!userM) return null;
  return { torn_user_id: parseInt(userM[1], 10), username: userM[2].trim(), item_name: 'Energy Refill' };
}

// Delta of personal (self-reported, not armory-attributed) xanax/energy-
// drink/energy-refill/overdose counts over the chain's window, from personal_stats_snapshots
// — the only source available for a member's OWN usage, since we can't poll
// everyone's individual attack/item logs. Snapshots are once-daily, so a
// chain that starts and ends the same calendar day will show 0 here (same
// known limitation war tracking's own OD delta already has) — this only
// resolves once a later day's snapshot lands.
async function fetchPersonalStatDeltas(env, tornUserIds, fromTs, toTs) {
  if (!tornUserIds.length) return {};
  const fromDate = new Date(fromTs * 1000).toISOString().slice(0, 10);
  const toDate = new Date(toTs * 1000).toISOString().slice(0, 10);
  const ph = tornUserIds.map(() => '?').join(',');
  const cols = `p.torn_user_id,
    CAST(json_extract(p.stats, '$.drugs.xanax') AS INTEGER) AS xanax,
    CAST(json_extract(p.stats, '$.items.used.energy') AS INTEGER) AS energy_drinks,
    CAST(json_extract(p.stats, '$.other.refills.energy') AS INTEGER) AS energy_refills,
    CAST(json_extract(p.stats, '$.drugs.overdoses') AS INTEGER) AS overdoses`;

  const [startRows, endRows] = await Promise.all([
    env.DB.prepare(`
      SELECT ${cols}
      FROM personal_stats_snapshots p
      INNER JOIN (
        SELECT torn_user_id, MIN(snapshot_date) AS min_date
        FROM personal_stats_snapshots WHERE torn_user_id IN (${ph}) AND snapshot_date >= ? AND snapshot_date <= ? GROUP BY torn_user_id
      ) s ON p.torn_user_id = s.torn_user_id AND p.snapshot_date = s.min_date
    `).bind(...tornUserIds, fromDate, toDate).all(),
    env.DB.prepare(`
      SELECT ${cols}
      FROM personal_stats_snapshots p
      INNER JOIN (
        SELECT torn_user_id, MAX(snapshot_date) AS max_date
        FROM personal_stats_snapshots WHERE torn_user_id IN (${ph}) AND snapshot_date >= ? AND snapshot_date <= ? GROUP BY torn_user_id
      ) e ON p.torn_user_id = e.torn_user_id AND p.snapshot_date = e.max_date
    `).bind(...tornUserIds, fromDate, toDate).all(),
  ]);

  const start = {};
  for (const r of startRows.results || []) start[r.torn_user_id] = r;
  const deltas = {};
  for (const r of endRows.results || []) {
    const s = start[r.torn_user_id] || {};
    deltas[r.torn_user_id] = {
      xanax: Math.max(0, (r.xanax ?? 0) - (s.xanax ?? 0)),
      energy_drinks: Math.max(0, (r.energy_drinks ?? 0) - (s.energy_drinks ?? 0)),
      energy_refills: Math.max(0, (r.energy_refills ?? 0) - (s.energy_refills ?? 0)),
      overdoses: Math.max(0, (r.overdoses ?? 0) - (s.overdoses ?? 0)),
    };
  }
  return deltas;
}

const DONATOR_LOOKUP_PER_CALL = 5; // caps how many NEW live Torn lookups one request can trigger

// Cached donator status (affects the value of an energy refill: 100 vs 150)
// — looking this up live from Torn on every single page load was the cause
// of a ~30s load for a large chain (one live call per refill-active member,
// every time). Reads the cache first; any member not yet cached gets looked
// up here too, but bounded to a handful per call so a page load is never
// stuck behind more than a few new lookups — anyone past that bound just
// gets picked up on a later call once cached.
async function getCachedDonatorStatus(env, tornUserIds) {
  if (!tornUserIds.length) return {};
  const ph = tornUserIds.map(() => '?').join(',');
  const { results } = await env.DB.prepare(
    `SELECT torn_user_id, is_donator FROM member_donator_status WHERE torn_user_id IN (${ph})`
  ).bind(...tornUserIds).all();

  const status = {};
  for (const r of results || []) status[r.torn_user_id] = !!r.is_donator;

  const missing = tornUserIds.filter(id => !(id in status));
  for (const id of missing.slice(0, DONATOR_LOOKUP_PER_CALL)) {
    const profile = await fetchTornUserProfile(env, id).catch(() => null);
    const isDonator = !!profile?.donator;
    status[id] = isDonator;
    await env.DB.prepare(
      `INSERT INTO member_donator_status (torn_user_id, is_donator, checked_at) VALUES (?, ?, ?)
       ON CONFLICT(torn_user_id) DO UPDATE SET is_donator = excluded.is_donator, checked_at = excluded.checked_at`
    ).bind(id, isDonator ? 1 : 0, Math.floor(Date.now() / 1000)).run();
  }
  for (const id of missing.slice(DONATOR_LOOKUP_PER_CALL)) status[id] = false; // picked up on a later call

  return status;
}

// Per-member + faction-wide totals. Only covers members who either attacked
// in the chain or used the faction armory during its window — a member who
// used ONLY their own personal xanax/cans and never attacked or touched the
// armory has no signal tying them to this chain at all, so they're out of
// scope (same boundary war tracking's armory-only-members handling draws).
async function computeChainEconomics(env, session) {
  const toTs = session.ended_at ?? Math.floor(Date.now() / 1000);

  const [{ results: attackRows }, { results: armoryRows }] = await Promise.all([
    env.DB.prepare(
      `SELECT attacker_id, COALESCE(MAX(attacker_name), '') AS attacker_name, COUNT(*) AS attacks, SUM(COALESCE(respect_gain,0)) AS respect
       FROM chain_watch_attacks WHERE session_id = ? GROUP BY attacker_id`
    ).bind(session.id).all(),
    env.DB.prepare(
      `SELECT torn_user_id, COALESCE(MAX(username), '') AS username, item_name, COUNT(*) AS used_qty
       FROM chain_watch_armory_usage WHERE session_id = ? GROUP BY torn_user_id, item_name`
    ).bind(session.id).all(),
  ]);

  const memberMap = new Map();
  function getRow(id, name) {
    if (!memberMap.has(id)) {
      memberMap.set(id, {
        torn_user_id: id, username: name || `#${id}`,
        attacks: 0, respect: 0, energy_out: 0,
        faction_xanax: 0, faction_can_count: 0, faction_can_energy: 0, faction_refills: 0, faction_energy_in: 0,
        personal_energy_in: 0, combined_energy_in: 0, overdoses: 0,
      });
    } else if (name) {
      memberMap.get(id).username = name;
    }
    return memberMap.get(id);
  }

  for (const r of attackRows || []) {
    const row = getRow(r.attacker_id, r.attacker_name);
    row.attacks = r.attacks;
    row.respect = r.respect || 0;
    row.energy_out = r.attacks * 25;
  }

  for (const r of armoryRows || []) {
    const row = getRow(r.torn_user_id, r.username);
    if (r.item_name === 'Xanax') {
      row.faction_xanax += r.used_qty;
    } else if (r.item_name === 'Energy Refill') {
      row.faction_refills += r.used_qty;
    } else if (CAN_ENERGY[r.item_name] != null) {
      row.faction_can_count += r.used_qty;
      row.faction_can_energy += r.used_qty * CAN_ENERGY[r.item_name];
    }
  }

  const memberIds = [...memberMap.keys()];
  const personalDeltas = await fetchPersonalStatDeltas(env, memberIds, session.started_at, toTs);

  // Donator status affects the value of an energy refill (100 vs 150) from
  // either source — cached (see getCachedDonatorStatus), only for members
  // who show any refill activity at all (faction or personal), not the
  // whole roster.
  const refillUsers = [...memberMap.keys()].filter(
    id => (personalDeltas[id]?.energy_refills || 0) > 0 || memberMap.get(id).faction_refills > 0
  );
  const donatorStatus = await getCachedDonatorStatus(env, refillUsers);

  for (const [id, row] of memberMap) {
    const d = personalDeltas[id] || { xanax: 0, energy_drinks: 0, energy_refills: 0, overdoses: 0 };
    const refillValue = donatorStatus[id] ? ENERGY_PER_REFILL_DONATOR : ENERGY_PER_REFILL;
    row.faction_energy_in = row.faction_xanax * ENERGY_PER_XANAX + row.faction_can_energy + row.faction_refills * refillValue;

    // Only the portion NOT already counted as faction-armory usage counts as
    // "personal" — otherwise a faction-sourced Xanax/can/refill would be
    // counted twice once the two numbers are added into the combined total.
    const personalXanax = Math.max(0, d.xanax - row.faction_xanax);
    const personalCanCount = Math.max(0, d.energy_drinks - row.faction_can_count);
    const personalRefills = Math.max(0, (d.energy_refills || 0) - row.faction_refills);
    row.personal_energy_in = personalXanax * ENERGY_PER_XANAX + personalCanCount * AVERAGE_CAN_ENERGY + personalRefills * refillValue;
    row.combined_energy_in = row.faction_energy_in + row.personal_energy_in;
    row.overdoses = d.overdoses;
  }

  // Resolve any member who still has no username (armory log sometimes
  // precedes a faction_members row existing) from the roster as a fallback.
  const unresolvedIds = [...memberMap.values()].filter(m => !m.username || m.username.startsWith('#')).map(m => m.torn_user_id);
  if (unresolvedIds.length) {
    const ph = unresolvedIds.map(() => '?').join(',');
    const { results } = await env.DB.prepare(
      `SELECT torn_user_id, username FROM faction_members WHERE torn_user_id IN (${ph})`
    ).bind(...unresolvedIds).all();
    for (const r of results || []) {
      const row = memberMap.get(r.torn_user_id);
      if (row) row.username = r.username;
    }
  }

  const members = [...memberMap.values()].sort((a, b) => b.attacks - a.attacks);
  const totals = members.reduce((acc, m) => ({
    attacks: acc.attacks + m.attacks,
    energy_out: acc.energy_out + m.energy_out,
    faction_energy_in: acc.faction_energy_in + m.faction_energy_in,
    personal_energy_in: acc.personal_energy_in + m.personal_energy_in,
    combined_energy_in: acc.combined_energy_in + m.combined_energy_in,
    overdoses: acc.overdoses + m.overdoses,
  }), { attacks: 0, energy_out: 0, faction_energy_in: 0, personal_energy_in: 0, combined_energy_in: 0, overdoses: 0 });

  return { members, totals };
}

// GET /api/chain-watcher/economics?faction_id=X — any member. Shows the
// most recent session for the faction regardless of status, so the numbers
// don't just disappear the moment a chain ends.
export async function getChainEconomics(request, env) {
  const url = new URL(request.url);
  const factionId = validFactionId(url.searchParams.get('faction_id'));
  if (!factionId) return errorResponse('Invalid or missing faction_id', 400);

  try {
    const session = await env.DB.prepare(
      `SELECT * FROM chain_watch_sessions WHERE faction_id = ? ORDER BY id DESC LIMIT 1`
    ).bind(factionId).first();
    if (!session) return jsonResponse({ session: null });

    const economics = await computeChainEconomics(env, session);
    return jsonResponse({
      session: { id: session.id, status: session.status, started_at: session.started_at, ended_at: session.ended_at },
      backfillStatus: session.backfill_status,
      backfillNote: session.backfill_note,
      ...economics,
    });
  } catch (err) {
    console.error('getChainEconomics error:', err);
    return errorResponse('Failed to compute chain economics', 500);
  }
}

// Backfill runs as a series of small, bounded chunks instead of trying to
// page all the way back to the chain's start in one go — confirmed live
// (2026-10-28): a single ctx.waitUntil trying to do the whole job for a
// long, high-member-count chain (attack feed rows can run into the tens of
// thousands — every attack by/against the faction, not just chain hits) got
// silently killed by Cloudflare partway through, leaving backfill_status
// stuck on 'running'/'Starting…' for 12+ hours with no progress and no way
// to tell it had died. Each chunk is small enough to reliably finish within
// one invocation; backfill_phase ('attacks' | 'armory' | NULL once done)
// and backfill_oldest_ts (the resume cursor for whichever phase is active)
// persist across chunks so progress survives between calls. The POST
// handler below kicks off the first chunk immediately for quick visible
// feedback; continueChainEconomicsBackfills (wired into the existing
// */10 * * * * cron) picks up any session still mid-backfill and runs one
// more chunk every tick until done.
const BACKFILL_CHUNK_PAGES = 50; // up to 5,000 attacks per chunk
const ARMORY_BACKFILL_CHUNK_PAGES = 50;

async function processOneBackfillChunk(env, session, factionId) {
  try {
    if (session.backfill_phase !== 'armory') {
      const result = await syncChainAttacks(env, session, factionId, Number.MAX_SAFE_INTEGER, {
        force: true, maxPages: BACKFILL_CHUNK_PAGES, resumeFromTs: session.backfill_oldest_ts || null,
      });
      if (result.reachedSessionStart) {
        await env.DB.prepare(
          `UPDATE chain_watch_sessions SET backfill_phase = 'armory', backfill_oldest_ts = NULL, backfill_note = 'Attacks done — checking armory…' WHERE id = ?`
        ).bind(session.id).run();
      } else if (result.oldestTsSeen) {
        // Explicit about direction (working backward from now) and the
        // target (the chain's actual start) — this only ever runs ONE
        // chunk closer to the start each cron tick (~every 10 min), never
        // forward past it or past "now".
        const reachedStr = new Date(result.oldestTsSeen * 1000).toISOString().slice(0, 16).replace('T', ' ');
        const startStr = new Date(session.started_at * 1000).toISOString().slice(0, 16).replace('T', ' ');
        await env.DB.prepare(
          `UPDATE chain_watch_sessions SET backfill_oldest_ts = ?, backfill_note = ? WHERE id = ?`
        ).bind(
          result.oldestTsSeen,
          `Scanning backward from now — reached ${reachedStr} TCT, heading to chain start (${startStr} TCT)`,
          session.id
        ).run();
      } else {
        // No progress at all this chunk (no staff key available right now,
        // or every attempt failed) — used to jump straight to the armory
        // phase and wipe the cursor here, which silently abandoned whatever
        // of the chain was still unscanned and could never be recovered
        // (confirmed 2026-10-28: this is how a real gap of attacks goes
        // missing from Chain Economics with no error ever surfaced). Just
        // leave the cursor where it is and let the next cron tick retry the
        // same chunk instead — a stall is near-always transient (key
        // rotation, a rate limit), so it clears itself within a tick or two.
        await env.DB.prepare(
          `UPDATE chain_watch_sessions SET backfill_note = 'Attacks stalled (no staff key available?) — will retry' WHERE id = ?`
        ).bind(session.id).run();
      }
      return;
    }

    const armoryResult = await syncChainArmory(env, session, factionId, {
      force: true, maxPages: ARMORY_BACKFILL_CHUNK_PAGES, resumeFromTs: session.backfill_oldest_ts || null,
    });
    if (armoryResult.reachedStart) {
      await env.DB.prepare(
        `UPDATE chain_watch_sessions SET backfill_status = 'done', backfill_phase = NULL, backfill_oldest_ts = NULL, backfill_note = 'Done — backfilled from chain start.' WHERE id = ?`
      ).bind(session.id).run();
    } else if (armoryResult.error) {
      // Same stall as the attacks phase (no staff key right now) — keep the
      // cursor where it is and retry next tick instead of marking this done.
      await env.DB.prepare(
        `UPDATE chain_watch_sessions SET backfill_note = 'Armory stalled (no staff key available?) — will retry' WHERE id = ?`
      ).bind(session.id).run();
    } else {
      await env.DB.prepare(
        `UPDATE chain_watch_sessions SET backfill_oldest_ts = ?, backfill_note = 'Scanning armory logs…' WHERE id = ?`
      ).bind(armoryResult.oldestTsSeen || null, session.id).run();
    }
  } catch (err) {
    console.error('processOneBackfillChunk error:', err);
    await env.DB.prepare(
      `UPDATE chain_watch_sessions SET backfill_status = 'error', backfill_note = ? WHERE id = ?`
    ).bind(`Failed: ${err.message}`, session.id).run();
  }
}

// Cron-driven continuation — called from the existing */10 * * * * trigger
// (see index.js), runs one chunk for every session still mid-backfill.
export async function continueChainEconomicsBackfills(env) {
  const { results: sessions } = await env.DB.prepare(
    `SELECT * FROM chain_watch_sessions WHERE backfill_status = 'running'`
  ).all();
  // Unconditional (unlike most cron sub-logs here, which only log when
  // there's something to report) — kept deliberately so this line's mere
  // presence or absence in a tail is itself the signal for whether this
  // cron tick ran at all, given */10 * * * * going silent was hard to
  // confirm any other way (2026-10-28).
  console.log(`[continueChainEconomicsBackfills] tick — ${sessions?.length ?? 0} running session(s)`);
  for (const session of (sessions || [])) {
    await processOneBackfillChunk(env, session, session.faction_id).catch((e) => {
      console.error(`continueChainEconomicsBackfills: session ${session.id} failed:`, e);
    });
  }
  return { processed: (sessions || []).length };
}

// POST /api/chain-watcher/economics/backfill  { faction_id } — leadership-only
export async function backfillChainEconomics(request, env, user, ctx) {
  try {
    const body = await request.json();
    const factionId = validFactionId(body.faction_id);
    if (!factionId) return errorResponse('Invalid or missing faction_id', 400);

    const session = await env.DB.prepare(
      `SELECT * FROM chain_watch_sessions WHERE faction_id = ? ORDER BY id DESC LIMIT 1`
    ).bind(factionId).first();
    if (!session) return errorResponse('No chain watch session found for this faction', 404);
    if (session.backfill_status === 'running') return errorResponse('A backfill is already running for this chain', 409);

    // Resume from wherever coverage actually needs it rather than always
    // re-walking from "now" — re-triggering used to restart the whole
    // backward scan from scratch every time. The old stall bug (fixed above)
    // could leave a hole in the MIDDLE of an otherwise-complete chain (the
    // start and the most recent end both covered, a gap somewhere between —
    // confirmed 2026-10-29, chain 33097), so the earliest captured attack
    // alone isn't enough to find it: resume from the most recent (highest
    // chain_position) gap in coverage, if any — re-walking backward from
    // there naturally passes through every earlier gap too on the way down
    // to session start. Only when there's no gap at all does it fall back to
    // the earliest attack already captured.
    const gapRow = await env.DB.prepare(
      `WITH ordered AS (
         SELECT chain_position, started_at,
                LAG(chain_position) OVER (ORDER BY chain_position) AS prev_pos
         FROM chain_watch_attacks WHERE session_id = ?
       )
       SELECT started_at FROM ordered WHERE prev_pos IS NOT NULL AND (chain_position - prev_pos) > 1
       ORDER BY chain_position DESC LIMIT 1`
    ).bind(session.id).first();

    let resumeFrom = gapRow?.started_at || null;
    if (!resumeFrom) {
      const earliestRow = await env.DB.prepare(
        `SELECT MIN(started_at) AS earliest FROM chain_watch_attacks WHERE session_id = ?`
      ).bind(session.id).first();
      resumeFrom = earliestRow?.earliest && earliestRow.earliest > session.started_at
        ? earliestRow.earliest
        : null;
    }

    await env.DB.prepare(
      `UPDATE chain_watch_sessions SET backfill_status = 'running', backfill_phase = 'attacks', backfill_oldest_ts = ?, backfill_note = 'Starting…' WHERE id = ?`
    ).bind(resumeFrom, session.id).run();

    // One chunk right away so the UI shows real progress immediately,
    // instead of waiting for the next cron tick (up to 10 minutes away).
    ctx.waitUntil(processOneBackfillChunk(env, { ...session, backfill_phase: 'attacks', backfill_oldest_ts: resumeFrom }, factionId));

    return jsonResponse({ success: true });
  } catch (err) {
    console.error('backfillChainEconomics error:', err);
    return errorResponse('Failed to start backfill', 500);
  }
}

// Every viewer's poll (not just whichever one won the check above) gets to
// see a just-landed bonus hit, so the "notifier" isn't limited to the one
// request that happened to detect it.
async function fetchRecentBonusAwards(env, sessionId) {
  const cutoff = Math.floor(Date.now() / 1000) - BONUS_NOTICE_WINDOW_SECONDS;
  const { results } = await env.DB.prepare(
    `SELECT d.chain_position, d.torn_user_id, d.merit_type, d.source, COALESCE(fm.username, 'Unknown') AS username
     FROM chain_watch_bonus_detections d
     LEFT JOIN faction_members fm ON fm.torn_user_id = d.torn_user_id
     WHERE d.session_id = ? AND d.detected_at >= ?
     ORDER BY d.detected_at ASC`
  ).bind(sessionId, cutoff).all();
  return results || [];
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/discord/chain-watcher/live?faction_id=X — bot-facing, shared-secret
// auth. No website session gate: the Discord bot tracks its own per-faction
// watch state (see OccultusBot's chainWatchers map) independently of the
// website's leader-scheduled sessions, so it polls this directly whenever
// its own /chainwatcher command is active for that faction.
// ─────────────────────────────────────────────────────────────────────────────
export async function getLiveStatusForBot(request, env) {
  if (!checkChainBotSecret(request, env)) return errorResponse('Unauthorized', 401);

  const url = new URL(request.url);
  const factionId = validFactionId(url.searchParams.get('faction_id'));
  if (!factionId) return errorResponse('Invalid or missing faction_id', 400);

  try {
    return jsonResponse(await fetchLiveChainFromTorn(env, factionId));
  } catch (err) {
    console.error('getLiveStatusForBot error:', err);
    return errorResponse(err.status ? err.message : `Torn API error: ${err.message}`, err.status || 502);
  }
}

// Current hour + the LITERAL next hour's assignment (no skip-ahead) — the
// bot's hourly ping needs to tell apart three distinct cases for the next
// hour specifically: nobody signed up (a gap — announce it, don't silently
// search further ahead for someone), the same person covering back-to-back
// (double duty), or a genuine handoff to someone else. Deliberately NOT the
// "collapse consecutive hours / skip past gaps" rule the website's own
// WatcherBanner uses for its own different purpose (a running summary of who
// has the chain covered) — that's wrong for a ping that fires fresh every
// hour and would otherwise present someone 3 hours out as if they're "up
// next" while the hour right after this one sits silently unclaimed.
async function computeCurrentWatcher(env, factionId) {
  const hour = 3600;
  // The bot's ping fires 5 minutes BEFORE each hour (see startChainWatcher),
  // to announce the handoff just ahead of it happening — so "current" here
  // means the slot about to start, not the one about to end. Plain wall-
  // clock `now` at :55 still falls inside the ending hour, which produced
  // exactly that bug: at 00:55, it announced the 00:00 watcher as "current"
  // (already finishing) and the 01:00 watcher as "next" (already starting).
  // A small forward offset — comfortably past the 5-minute early-fire
  // window but nowhere near the following hour's own early-fire window —
  // pushes `now` past the boundary so curSlot resolves to the upcoming hour.
  const nowSecs = Math.floor(Date.now() / 1000) + 10 * 60;
  const curSlot = Math.floor(nowSecs / hour) * hour;
  const nextSlot = curSlot + hour;

  const { results } = await env.DB.prepare(
    `SELECT s.slot_start, s.torn_user_id,
       COALESCE(
         (SELECT username FROM faction_members WHERE torn_user_id = s.torn_user_id AND faction_id = s.faction_id LIMIT 1),
         (SELECT username FROM faction_members WHERE torn_user_id = s.torn_user_id ORDER BY is_active DESC LIMIT 1)
       ) AS username,
       dl.discord_id
     FROM chain_watch_shifts s
     LEFT JOIN users u ON u.torn_user_id = s.torn_user_id
     LEFT JOIN discord_links dl ON dl.user_id = u.id
     WHERE s.faction_id = ? AND s.slot_start IN (?, ?)`
  ).bind(factionId, curSlot, nextSlot).all();

  const byStart = new Map((results || []).map(r => [r.slot_start, r]));
  const current = byStart.get(curSlot) || null;
  const next = byStart.get(nextSlot) || null;

  return {
    current: current ? { torn_user_id: current.torn_user_id, username: current.username, discord_id: current.discord_id || null } : null,
    next: next ? { torn_user_id: next.torn_user_id, username: next.username, discord_id: next.discord_id || null } : null,
    currentSlot: curSlot,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/discord/chain-watcher/watcher?faction_id=X — bot-facing, shared-
// secret auth. Replaces the Google Sheet the bot used to read for its hourly
// shift-rotation ping — sign-ups now happen on the website.
// ─────────────────────────────────────────────────────────────────────────────
export async function getCurrentWatcherForBot(request, env) {
  if (!checkChainBotSecret(request, env)) return errorResponse('Unauthorized', 401);

  const url = new URL(request.url);
  const factionId = validFactionId(url.searchParams.get('faction_id'));
  if (!factionId) return errorResponse('Invalid or missing faction_id', 400);

  try {
    return jsonResponse(await computeCurrentWatcher(env, factionId));
  } catch (err) {
    console.error('getCurrentWatcherForBot error:', err);
    return errorResponse('Failed to compute current watcher', 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/chain-watcher/shifts?faction_id=X&from=unix&to=unix
// Claimed shifts in range (an hour with no row is open). Defaults to a window
// starting an hour ago through 7 days out. Resolves the username from
// faction_members (not users) via a scalar subquery rather than a plain JOIN,
// for two reasons found the hard way: (1) a member can be assigned a shift
// without ever having a website account — an INNER JOIN against users
// silently dropped those rows while still enforcing the one-per-hour UNIQUE
// constraint, making an already-claimed slot look open; (2) leadership signs
// up for shifts across all three factions, not just their own roster's — a
// plain JOIN requiring faction_members.faction_id to match the shift's own
// faction_id dropped THEM too (e.g. an Occ1 leader self-signing up for an
// Occ2 slot). The subquery prefers a faction_members row matching the
// shift's own faction, falling back to any row for that user (so a
// cross-faction signup still resolves a username) rather than requiring one.
// ─────────────────────────────────────────────────────────────────────────────
export async function listShifts(request, env) {
  const url = new URL(request.url);
  const factionId = validFactionId(url.searchParams.get('faction_id'));
  if (!factionId) return errorResponse('Invalid or missing faction_id', 400);

  const nowSecs = Math.floor(Date.now() / 1000);
  const from = parseInt(url.searchParams.get('from'), 10) || (nowSecs - 3600);
  const to   = parseInt(url.searchParams.get('to'), 10)   || (from + 7 * 86400);

  try {
    const result = await env.DB.prepare(
      `SELECT s.id, s.slot_start, s.torn_user_id, s.note,
         COALESCE(
           (SELECT username FROM faction_members WHERE torn_user_id = s.torn_user_id AND faction_id = s.faction_id LIMIT 1),
           (SELECT username FROM faction_members WHERE torn_user_id = s.torn_user_id ORDER BY is_active DESC LIMIT 1)
         ) AS username
       FROM chain_watch_shifts s
       WHERE s.faction_id = ? AND s.slot_start >= ? AND s.slot_start < ?
       ORDER BY s.slot_start ASC`
    ).bind(factionId, from, to).all();

    return jsonResponse({ shifts: result.results || [] });
  } catch (err) {
    console.error('listShifts error:', err);
    return errorResponse('Failed to fetch shifts', 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/chain-watcher/shifts  { faction_id, slot_start, torn_user_id? }
// Claims an open hour slot for the calling member. Once claimed, only
// leadership can free it again (see cancelShift) — there's no self-service
// cancel, by design: the frontend makes members confirm that before signing up.
// A leader may pass torn_user_id to assign the slot to someone else (e.g. a
// member who asked a leader to sign them up) — anyone else attempting that
// is rejected.
// ─────────────────────────────────────────────────────────────────────────────
export async function signUpShift(request, env, user) {
  try {
    const body = await request.json();
    const factionId = validFactionId(body.faction_id);
    const slotStart = parseInt(body.slot_start, 10);

    if (!factionId) return errorResponse('Invalid or missing faction_id', 400);
    if (!slotStart || slotStart % 3600 !== 0) {
      return errorResponse('slot_start must be a unix timestamp on the hour', 400);
    }

    const currentHour = Math.floor(Date.now() / 3600000) * 3600;
    if (slotStart < currentHour) return errorResponse('Cannot sign up for a past shift', 400);

    let targetUserId = user.tornUserId;
    if (body.torn_user_id != null && parseInt(body.torn_user_id, 10) !== user.tornUserId) {
      if (!user.isLeader && !user.isAdmin && !user.isOwner) {
        return errorResponse('Leadership access required to assign another member', 403);
      }
      targetUserId = parseInt(body.torn_user_id, 10);
      const target = await env.DB.prepare(
        `SELECT torn_user_id FROM faction_members WHERE torn_user_id = ? AND faction_id = ? AND is_active = 1`
      ).bind(targetUserId, factionId).first();
      if (!target) return errorResponse('That member is not an active member of this faction', 400);
    }

    await env.DB.prepare(
      `INSERT INTO chain_watch_shifts (faction_id, slot_start, torn_user_id) VALUES (?, ?, ?)`
    ).bind(factionId, slotStart, targetUserId).run();

    return jsonResponse({ success: true });
  } catch (err) {
    if (String(err.message || '').includes('UNIQUE')) {
      return errorResponse('That shift is already taken', 409);
    }
    console.error('signUpShift error:', err);
    return errorResponse('Failed to sign up for shift', 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/chain-watcher/members?faction_id=X — leadership-only.
// Plain active-member roster for the shift-assign picker.
// ─────────────────────────────────────────────────────────────────────────────
export async function listActiveMembers(request, env) {
  const url = new URL(request.url);
  const factionId = validFactionId(url.searchParams.get('faction_id'));
  if (!factionId) return errorResponse('Invalid or missing faction_id', 400);

  try {
    const { results } = await env.DB.prepare(
      `SELECT torn_user_id, username FROM faction_members WHERE faction_id = ? AND is_active = 1 ORDER BY username ASC`
    ).bind(factionId).all();
    return jsonResponse({ members: results || [] });
  } catch (err) {
    console.error('listActiveMembers error:', err);
    return errorResponse('Failed to fetch members', 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /api/chain-watcher/shifts/:id — leadership-only (enforced in
// routes.js; checked again here too). A member who signed up can't remove
// themselves — only leadership frees a slot (e.g. a no-show).
// ─────────────────────────────────────────────────────────────────────────────
export async function cancelShift(request, env, user) {
  try {
    if (!user.isLeader && !user.isAdmin && !user.isOwner) {
      return errorResponse('Leadership access required', 403);
    }

    const url = new URL(request.url);
    const id = parseInt(url.pathname.split('/').pop(), 10);
    if (!id) return errorResponse('Invalid shift id', 400);

    const result = await env.DB.prepare(`DELETE FROM chain_watch_shifts WHERE id = ?`).bind(id).run();
    if (!result.meta.changes) return errorResponse('Shift not found', 404);

    return jsonResponse({ success: true });
  } catch (err) {
    console.error('cancelShift error:', err);
    return errorResponse('Failed to cancel shift', 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/chain-watcher/shifts/:id/note  { note }
// Leadership-only. Record of what happened on a shift (e.g. a no-show) —
// surfaced to leadership in the frontend, not shown to regular members.
// ─────────────────────────────────────────────────────────────────────────────
export async function setShiftNote(request, env) {
  try {
    const match = new URL(request.url).pathname.match(/\/api\/chain-watcher\/shifts\/(?<id>\d+)\/note/);
    const id = match?.groups?.id;
    if (!id) return errorResponse('Invalid shift id', 400);

    const { note } = await request.json();

    const result = await env.DB.prepare(
      `UPDATE chain_watch_shifts SET note = ? WHERE id = ?`
    ).bind(note || null, id).run();

    if (!result.meta.changes) return errorResponse('Shift not found', 404);
    return jsonResponse({ success: true });
  } catch (err) {
    console.error('setShiftNote error:', err);
    return errorResponse('Failed to save note', 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/chain-watcher/shifts/:id/reassign  { torn_user_id, reason }
// Leadership-only. Changes who gets credit for an ALREADY-COMPLETED shift —
// e.g. the signed-up member never showed and someone else actually covered
// it. Only works on a past shift (an upcoming one is still just Remove +
// re-sign-up); a reason is mandatory and becomes the shift's note, since
// that's exactly what it's explaining. original_torn_user_id is set once
// (COALESCE) so it keeps pointing at who was there first even if a shift
// gets reassigned more than once.
// ─────────────────────────────────────────────────────────────────────────────
export async function reassignShift(request, env, user) {
  try {
    if (!user.isLeader && !user.isAdmin && !user.isOwner) {
      return errorResponse('Leadership access required', 403);
    }

    const match = new URL(request.url).pathname.match(/\/api\/chain-watcher\/shifts\/(?<id>\d+)\/reassign/);
    const id = match?.groups?.id;
    if (!id) return errorResponse('Invalid shift id', 400);

    const body = await request.json();
    const newUserId = parseInt(body.torn_user_id, 10);
    const reason = (body.reason || '').trim();
    if (!newUserId) return errorResponse('torn_user_id is required', 400);
    if (!reason) return errorResponse('A reason is required to reassign a past shift', 400);

    const shift = await env.DB.prepare(
      `SELECT faction_id, slot_start, torn_user_id FROM chain_watch_shifts WHERE id = ?`
    ).bind(id).first();
    if (!shift) return errorResponse('Shift not found', 404);

    const currentHour = Math.floor(Date.now() / 3600000) * 3600;
    if (shift.slot_start >= currentHour) {
      return errorResponse('This shift hasn’t completed yet — remove and re-assign it instead', 400);
    }

    const target = await env.DB.prepare(
      `SELECT torn_user_id FROM faction_members WHERE torn_user_id = ? AND faction_id = ? AND is_active = 1`
    ).bind(newUserId, shift.faction_id).first();
    if (!target) return errorResponse('That member is not an active member of this faction', 400);

    await env.DB.prepare(
      `UPDATE chain_watch_shifts
       SET torn_user_id = ?, note = ?,
           original_torn_user_id = COALESCE(original_torn_user_id, ?),
           reassigned_by = ?, reassigned_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    ).bind(newUserId, reason, shift.torn_user_id, user.userId, id).run();

    return jsonResponse({ success: true });
  } catch (err) {
    console.error('reassignShift error:', err);
    return errorResponse('Failed to reassign shift', 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Cron: DMs anyone signed up for a chain-watch shift starting in about an
// hour, if they've linked Discord. Runs every 10 min; the check window (50-70
// min out) is wider than the cron interval so a shift can never slip through
// between two ticks, and reminder_sent_at stops the same shift firing twice.
// ─────────────────────────────────────────────────────────────────────────────
export async function sendShiftReminders(env) {
  if (!env.DISCORD_BOT_TOKEN) {
    console.warn('[chain-watch reminders] no DISCORD_BOT_TOKEN configured, skipping');
    return { sent: 0, failed: 0 };
  }

  const nowSecs = Math.floor(Date.now() / 1000);
  const windowStart = nowSecs + 50 * 60;
  const windowEnd = nowSecs + 70 * 60;

  const { results } = await env.DB.prepare(
    `SELECT s.id, s.faction_id, s.slot_start, dl.discord_id
     FROM chain_watch_shifts s
     JOIN users u ON u.torn_user_id = s.torn_user_id
     JOIN discord_links dl ON dl.user_id = u.id
     WHERE s.reminder_sent_at IS NULL AND s.slot_start >= ? AND s.slot_start < ?
       AND NOT EXISTS (
         -- Skip anyone already on shift the hour immediately before this
         -- one — if they're the current watcher continuing straight into
         -- the next hour, they're already actively watching and don't
         -- need a "starts in an hour" heads up.
         SELECT 1 FROM chain_watch_shifts prev
         WHERE prev.faction_id = s.faction_id AND prev.torn_user_id = s.torn_user_id
           AND prev.slot_start = s.slot_start - 3600
       )`
  ).bind(windowStart, windowEnd).all();

  let sent = 0, failed = 0;
  for (const shift of (results || [])) {
    try {
      const dmRes = await fetch(`${DISCORD_API}/users/@me/channels`, {
        method: 'POST',
        headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipient_id: shift.discord_id }),
      });
      if (!dmRes.ok) throw new Error(`open DM channel: HTTP ${dmRes.status}`);
      const dmChannel = await dmRes.json();

      const factionName = FACTION_NAMES[shift.faction_id] || `faction ${shift.faction_id}`;
      // Discord's <t:...> timestamp renders in each viewer's own local time/format automatically.
      const content = `⏰ Your ${factionName} chain watch shift starts <t:${shift.slot_start}:t> (in about an hour). Thanks for covering it!`;

      const msgRes = await fetch(`${DISCORD_API}/channels/${dmChannel.id}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
      });
      if (!msgRes.ok) throw new Error(`send DM: HTTP ${msgRes.status}`);
      sent++;
    } catch (err) {
      failed++;
      console.error(`[chain-watch reminders] failed for shift ${shift.id}:`, err.message);
    } finally {
      // Mark attempted either way — a failure (e.g. DMs closed, not linked
      // properly) isn't worth retrying every 10 minutes for the same shift.
      await env.DB.prepare(`UPDATE chain_watch_shifts SET reminder_sent_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(shift.id).run();
    }
  }

  console.log(`[chain-watch reminders] ${sent} sent, ${failed} failed`);
  return { sent, failed };
}

const WATCH_GAP_SECONDS = 3 * 86400; // 3+ days with nothing claimed = a separate watch

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/chain-watcher/watch-totals?faction_id=X — leadership-only
// Groups every claimed shift for this faction into separate "watches" by
// gap — a run of claimed hours broken by 3+ days with nothing claimed is
// treated as a different (future) watch rather than lumped into the current
// one's totals, picks whichever group is "current", and returns per-member
// completed/upcoming/total counts for just that group.
// ─────────────────────────────────────────────────────────────────────────────
export async function getWatchTotals(request, env) {
  try {
    const url = new URL(request.url);
    const factionId = validFactionId(url.searchParams.get('faction_id'));
    if (!factionId) return errorResponse('Invalid or missing faction_id', 400);

    const { results } = await env.DB.prepare(
      `SELECT s.slot_start, s.torn_user_id, s.note,
         COALESCE(
           (SELECT username FROM faction_members WHERE torn_user_id = s.torn_user_id AND faction_id = s.faction_id LIMIT 1),
           (SELECT username FROM faction_members WHERE torn_user_id = s.torn_user_id ORDER BY is_active DESC LIMIT 1)
         ) AS username
       FROM chain_watch_shifts s
       WHERE s.faction_id = ?
       ORDER BY s.slot_start ASC`
    ).bind(factionId).all();

    const shifts = results || [];
    if (!shifts.length) {
      return jsonResponse({ watchStart: null, watchEnd: null, totalShifts: 0, members: [] });
    }

    // Split into groups wherever two consecutive claimed hours are more
    // than WATCH_GAP_SECONDS apart.
    const groups = [];
    let current = [shifts[0]];
    for (let i = 1; i < shifts.length; i++) {
      if (shifts[i].slot_start - shifts[i - 1].slot_start > WATCH_GAP_SECONDS) {
        groups.push(current);
        current = [];
      }
      current.push(shifts[i]);
    }
    groups.push(current);

    const nowSecs = Math.floor(Date.now() / 1000);
    // Prefer the group that actually brackets "now"; otherwise the most
    // recently-started group that's already underway; otherwise (nothing
    // has started yet) the earliest upcoming one.
    let activeGroup = groups.find(g => g[0].slot_start <= nowSecs && nowSecs < g[g.length - 1].slot_start + HOUR);
    if (!activeGroup) {
      const pastGroups = groups.filter(g => g[0].slot_start <= nowSecs);
      activeGroup = pastGroups.length ? pastGroups[pastGroups.length - 1] : groups[0];
    }

    const totals = new Map(); // torn_user_id -> { username, completed, upcoming, notes }
    for (const s of activeGroup) {
      const entry = totals.get(s.torn_user_id) || { torn_user_id: s.torn_user_id, username: s.username, completed: 0, upcoming: 0, notes: [] };
      if (s.slot_start + HOUR <= nowSecs) entry.completed++;
      else entry.upcoming++;
      if (s.note) entry.notes.push({ slot_start: s.slot_start, note: s.note });
      totals.set(s.torn_user_id, entry);
    }

    const members = [...totals.values()]
      .map(m => ({ ...m, total: m.completed + m.upcoming }))
      .sort((a, b) => b.total - a.total);

    return jsonResponse({
      watchStart: activeGroup[0].slot_start,
      watchEnd: activeGroup[activeGroup.length - 1].slot_start + HOUR,
      totalShifts: activeGroup.length,
      members,
    });
  } catch (err) {
    console.error('getWatchTotals error:', err);
    return errorResponse('Failed to compute watch totals', 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Sign-up message — the "what watching involves" text shown in the sign-up
// confirmation modal. Stored in system_settings (shared key/value store) so
// leadership can edit it in place instead of it being hardcoded in the
// frontend.
// ─────────────────────────────────────────────────────────────────────────────

const SIGNUP_MESSAGE_KEY = 'chain_watch_signup_message';
const DEFAULT_SIGNUP_MESSAGE =
  '- Be in Torn with enough energy to save the chain.\n' +
  '- Attack when the timer drops below 2 minutes.\n' +
  '- Near a bonus? Flag it to a leader.';

// GET /api/chain-watcher/signup-message — any member
export async function getSignupMessage(request, env) {
  try {
    const row = await env.DB.prepare(`SELECT value FROM system_settings WHERE key = ?`).bind(SIGNUP_MESSAGE_KEY).first();
    return jsonResponse({ message: row?.value ?? DEFAULT_SIGNUP_MESSAGE });
  } catch (err) {
    console.error('getSignupMessage error:', err);
    return errorResponse('Failed to fetch sign-up message', 500);
  }
}

// PUT /api/chain-watcher/signup-message { message } — leadership-only
export async function updateSignupMessage(request, env, user) {
  try {
    const { message } = await request.json();
    if (typeof message !== 'string' || !message.trim()) return errorResponse('Message is required', 400);
    await env.DB.prepare(
      `INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
    ).bind(SIGNUP_MESSAGE_KEY, message).run();
    return jsonResponse({ success: true, message });
  } catch (err) {
    console.error('updateSignupMessage error:', err);
    return errorResponse('Failed to update sign-up message', 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Quick Target — mirrors OccultusBot's findChainUser (the "attack this
// hospital-out target" suggestion it posts when a chain is about to drop):
// a small shared pool of arranged chain-saving accounts, not regular faction
// members. Shared across all three factions, same as the bot's own
// hardcoded list, rather than split per faction. Any member can check it;
// only leadership can edit the pool.
// ─────────────────────────────────────────────────────────────────────────────

async function fetchTornUserProfile(env, tornUserId) {
  const data = await fetchWithRetry(
    `${TORN_API_BASE}/user/${tornUserId}/profile?striptags=true&comment=OccHub`,
    () => getRandomUserApiKey(env),
    env
  );
  return data?.profile || null;
}

// GET /api/chain-watcher/quick-target-pool — leadership-only
export async function listQuickTargets(request, env) {
  try {
    const { results } = await env.DB.prepare(
      `SELECT torn_user_id, username, added_at FROM chain_save_targets ORDER BY added_at DESC`
    ).all();
    return jsonResponse({ targets: results || [] });
  } catch (err) {
    console.error('listQuickTargets error:', err);
    return errorResponse('Failed to fetch the quick target pool', 500);
  }
}

// POST /api/chain-watcher/quick-target-pool  { torn_user_id } — leadership-only
export async function addQuickTarget(request, env, user) {
  try {
    const body = await request.json();
    const tornUserId = parseInt(body.torn_user_id, 10);
    if (!tornUserId) return errorResponse('Invalid or missing torn_user_id', 400);

    let username = null;
    try {
      const profile = await fetchTornUserProfile(env, tornUserId);
      username = profile?.name || null;
    } catch (e) {
      console.error('addQuickTarget: profile lookup failed:', e.message);
    }

    const { meta } = await env.DB.prepare(
      `INSERT OR IGNORE INTO chain_save_targets (torn_user_id, username, added_by) VALUES (?, ?, ?)`
    ).bind(tornUserId, username, user.userId).run();

    if (!meta?.changes) return errorResponse('That user is already in the pool', 409);
    return jsonResponse({ success: true, username });
  } catch (err) {
    console.error('addQuickTarget error:', err);
    return errorResponse('Failed to add quick target', 500);
  }
}

// DELETE /api/chain-watcher/quick-target-pool?torn_user_id=X — leadership-only
export async function removeQuickTarget(request, env) {
  try {
    const url = new URL(request.url);
    const tornUserId = parseInt(url.searchParams.get('torn_user_id'), 10);
    if (!tornUserId) return errorResponse('Invalid or missing torn_user_id', 400);

    await env.DB.prepare(`DELETE FROM chain_save_targets WHERE torn_user_id = ?`).bind(tornUserId).run();
    return jsonResponse({ success: true });
  } catch (err) {
    console.error('removeQuickTarget error:', err);
    return errorResponse('Failed to remove quick target', 500);
  }
}

// GET /api/chain-watcher/quick-target — any member. Shuffles the pool and
// returns the first account currently out of hospital, not travelling/
// jailed (Torn's `status.state === 'Okay'`) — the exact same check the
// bot's findChainUser uses. Best-effort: a dead/rate-limited key or a
// lookup failure on one candidate just moves on to the next rather than
// failing the whole request.
export async function getQuickTarget(request, env) {
  try {
    const { results } = await env.DB.prepare(
      `SELECT torn_user_id, username FROM chain_save_targets`
    ).all();
    const pool = [...(results || [])].sort(() => Math.random() - 0.5);

    for (const candidate of pool) {
      try {
        const profile = await fetchTornUserProfile(env, candidate.torn_user_id);
        if (profile?.status?.state === 'Okay') {
          return jsonResponse({
            target: { torn_user_id: candidate.torn_user_id, username: profile.name || candidate.username },
          });
        }
      } catch (e) {
        console.error(`getQuickTarget: check failed for ${candidate.torn_user_id}:`, e.message);
      }
    }

    return jsonResponse({ target: null });
  } catch (err) {
    console.error('getQuickTarget error:', err);
    return errorResponse('Failed to find a quick target', 500);
  }
}
