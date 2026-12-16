import { jsonResponse, errorResponse } from '../middleware/errorHandler.js';
import { getStaffApiKeyForFaction, getStaffApiKeysForFaction, fetchWithRetry } from '../services/tornApiService.js';
import { logInfo, logWarn, logError } from '../services/logger.js';
import { getKickThresholdCounts } from './activityController.js';

const FACTION_IDS   = [33097, 9728, 9171];
const TORN_API_BASE = 'https://api.torn.com/v2';


// ── Text parsing helpers ──────────────────────────────────────────────────────

function parseScheduledStart(text) {
  const m = text.match(/will begin in \d+ hours? on \w+ (\d{2}:\d{2}:\d{2}) - (\d{2})\/(\d{2})\/(\d{2})/);
  if (!m) return null;
  const [, time, day, month, yr] = m;
  const [h, min, s] = time.split(':').map(Number);
  return Math.floor(Date.UTC(2000 + parseInt(yr, 10), parseInt(month, 10) - 1, parseInt(day, 10), h, min, s) / 1000);
}

function parseOpponentFactionId(text, ourFactionId) {
  const re = /factions\.php\?step=profile&ID=(\d+)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const id = parseInt(m[1], 10);
    if (id !== ourFactionId) return id;
  }
  return null;
}

function parseOpponentName(text, ourFactionId) {
  const re = /factions\.php\?step=profile&ID=(\d+)[^>]*>([^<]+)<\/a>/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (parseInt(m[1], 10) !== ourFactionId) return m[2].trim();
  }
  return null;
}

function parseWarId(text) {
  const m = text.match(/rankID=(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

function parseRankChange(text) {
  const m = text.match(/ranked (down|up) from (.+?) and received/);
  return m ? `Ranked ${m[1]} from ${m[2].trim()}` : null;
}

function parseBonusRespect(text) {
  const m = text.match(/([\d,]+) bonus respect/);
  return m ? parseInt(m[1].replace(/,/g, ''), 10) : null;
}

function parseRewards(text) {
  // Everything after "bonus respect, " is cache rewards, e.g. "1x Heavy Arms Cache, 3x Armor Cache"
  const m = text.match(/bonus respect,\s*(.+?)\s*$/);
  if (!m) return null;
  const items = m[1].split(',').map(s => s.trim()).filter(Boolean);
  return items.length ? JSON.stringify(items) : null;
}

// Items to silently ignore in armory tracking (consumed freely, not worth reporting)
// Exported — also used by armoryController.js's deposit parser, so an item
// excluded from "used" tracking is excluded from "deposited back" too.
export const ARMORY_IGNORE = /^beer$|bottle of beer|can of beer|chloroform|firewalk virus/i;

// A single armory_deposits row at or above this quantity is treated as a bulk
// restock, not "gave back what wasn't used" — excluded everywhere deposits are
// counted (Energy Repaid, the Armory tab, and War Economics). 50 separate
// single-item deposits are fine; one deposit of 50+ is not.
export const BULK_DEPOSIT_THRESHOLD = 50;

// Deposits given back to the armory keep counting toward a war for this long
// AFTER it officially ends — members often don't hand back unused stack items
// until a little after the war actually closes. Applies only to deposits
// (Energy Repaid, the Armory tab's deposit list, and War Economics); Xanax
// *usage* attribution and the armoryAction news fetch cutoff are unaffected —
// those still stop exactly at ended_at.
export const POST_WAR_DEPOSIT_GRACE_SECONDS = 3 * 86400;

export function parseArmoryEntry(text) {
  const userM = text.match(/XID=(\d+)[^>]*>([^<]+)<\/a>/);
  if (!userM) return null;

  let item_name = null;
  let action_type = 'used';

  // "used one of the faction's Xanax items"
  const usedM = text.match(/faction's (.+?) items?/);
  if (usedM) { item_name = usedM[1].trim(); action_type = 'used'; }

  // "filled one of the faction's Empty Blood Bags to create a Blood Bag : A+"
  if (!item_name) {
    const fillM = text.match(/create a (.+?)(?:<|$)/);
    if (fillM && text.includes('filled one of the faction')) { item_name = fillM[1].trim(); action_type = 'used'; }
  }

  // loaned/gave/returned — ignore, we only track consumed items
  if (!item_name) return null;
  if (ARMORY_IGNORE.test(item_name)) return null;
  return { torn_user_id: parseInt(userM[1], 10), username: userM[2].trim(), item_name };
}

// ── Shared: don't credit Energy In for a Xanax the member immediately
// overdosed on. If a member's OD count went up on the same day a Xanax-used
// armory log landed for them, assume that specific Xanax caused the OD
// rather than being spent on energy, and drop it from their Xanax-used count
// before it gets multiplied into Energy In. Used by both war and chain
// energy tracking (enrichEnergyAndOD / fetchChainEnergyData).
//
// xanaxByUserDay: { [torn_user_id]: { [snapshot_date]: count } }
// Returns: { [torn_user_id]: adjustedCount }
export async function suppressSameDayOverdoseXanax(env, { fromDate, toDate, xanaxByUserDay }) {
  const userIds = Object.keys(xanaxByUserDay);
  if (!userIds.length) return {};

  const idPh = userIds.map(() => '?').join(',');
  const { results } = await env.DB.prepare(`
    SELECT torn_user_id, snapshot_date, CAST(json_extract(stats, '$.drugs.overdoses') AS INTEGER) AS val
    FROM personal_stats_snapshots
    WHERE torn_user_id IN (${idPh}) AND snapshot_date >= ? AND snapshot_date <= ?
    ORDER BY torn_user_id, snapshot_date ASC
  `).bind(...userIds, fromDate, toDate).all();

  const byUser = {};
  for (const r of results || []) (byUser[r.torn_user_id] ??= []).push(r);

  const adjusted = {};
  for (const [uid, days] of Object.entries(xanaxByUserDay)) {
    const rows = byUser[uid] || [];
    // Day-over-day OD delta within the window — a rough same-day signal, not
    // the authoritative OD total (that's still computed separately as a
    // window-wide start/end delta wherever it's displayed).
    const odByDay = {};
    for (let i = 1; i < rows.length; i++) {
      const delta = Math.max(0, (rows[i].val ?? 0) - (rows[i - 1].val ?? 0));
      if (delta > 0) odByDay[rows[i].snapshot_date] = delta;
    }
    let total = 0;
    for (const [date, cnt] of Object.entries(days)) {
      total += Math.max(0, cnt - (odByDay[date] || 0));
    }
    adjusted[uid] = total;
  }
  return adjusted;
}

function categoriseAttack(attack, ourFactionId, opponentFactionId) {
  const af  = attack.attacker?.faction?.id ?? null;
  const df  = attack.defender?.faction?.id ?? null;
  const res = attack.result;

  // War assist: our member assisted an attack specifically on the opponent
  if (res === 'Assist' && af === ourFactionId && df === opponentFactionId) return 'assist';
  // Any other assist (chain assists, etc.) — ignore
  if (res === 'Assist') return null;

  if (af === ourFactionId  && df === opponentFactionId) return 'war_attack';
  if (af === opponentFactionId && df === ourFactionId)  return 'war_defend';
  if (af === ourFactionId  && df === ourFactionId)      return 'friendly_hit';
  if (af === ourFactionId)                              return 'outside_attack';
  if (df === ourFactionId)                              return 'outside_defend';
  return null;
}

// ── Score cap (termed wars) ────────────────────────────────────────────────
// Some wars are "termed" — leadership agrees a target score with the
// opponent (e.g. "first to 11000") rather than fighting Torn's real end
// condition, and people inevitably keep hitting past it. score_cap on
// ranked_wars marks that target; everything below finds the moment OUR
// SIDE's cumulative war_attack respect first reached it, and treats war_attack
// hits after that moment as if they didn't happen for stats/payout purposes —
// the attack rows themselves are never deleted, and every other kind of data
// (defends, armory, OD/energy tracking, outside hits) still runs to the real
// war end, per the request.
//
// pairs: [{ts, respectGain}] for war_attack rows only, ORDERED ASCENDING by ts.
// Returns the ts of the attack that first reaches/crosses the cap (inclusive —
// the hit that gets you TO the target counts, only what comes after doesn't),
// or null if there's no cap or the cap hasn't been reached yet.
function computeScoreCapCutoffTs(pairs, scoreCap) {
  if (!scoreCap) return null;
  let cumulative = 0;
  for (const p of pairs) {
    cumulative += p.respectGain || 0;
    if (cumulative >= scoreCap) return p.ts;
  }
  return null;
}

async function getWarScoreCapCutoff(env, warId) {
  const row = await env.DB.prepare(`SELECT score_cap FROM ranked_wars WHERE id=?`).bind(warId).first();
  const scoreCap = row?.score_cap ?? null;
  if (!scoreCap) return { scoreCap: null, cutoffTs: null };

  // Only respect from qualifying hits counts toward a termed war's agreed
  // target — an unqualified landed hit's respect was never really "won" for
  // war-score purposes. NULL (not yet captured, i.e. an older war) passes.
  const { results } = await env.DB.prepare(
    `SELECT started_at AS ts, respect_gain AS respectGain FROM war_attacks
     WHERE ranked_war_id=? AND attack_type='war_attack'
       AND (is_ranked_war = 1 OR is_ranked_war IS NULL)
     ORDER BY started_at ASC, id ASC`
  ).bind(warId).all();
  const cutoffTs = computeScoreCapCutoffTs(results || [], scoreCap);
  return { scoreCap, cutoffTs };
}

// ── Aggregate member stats from war_attacks (shared SQL) ─────────────────────
// attackerStats excludes both 'war_defend' (attacker_id = enemy who hit us) and
// 'outside_defend' (attacker_id = a random outsider, not enemy or ours, who hit
// us) — attacker_id in either case is never one of our own members. Confirmed
// live 2026-07-28: the original fix (2026-07-11) only excluded war_defend,
// letting outside attackers show up as zero-stat ghost rows in Member Stats.

async function buildMemberStats(env, warId) {
  const { scoreCap, cutoffTs } = await getWarScoreCapCutoff(env, warId);
  // Appended to any WHERE clause that already aggregates war_attack rows —
  // a no-op when there's no cap (the `? IS NOT NULL` short-circuits it), so
  // capped and uncapped wars share the exact same query shape.
  const CAP_FILTER = `AND NOT (attack_type='war_attack' AND ? IS NOT NULL AND started_at > ?)`;

  // A landed hit (result not Escape/Lost/Stalemate, not interrupted) only
  // counts as a real war hit when Torn's own is_ranked_war flag agrees —
  // this war required a specific weapon, and a landed hit without it still
  // paid full personal respect while not counting toward the war score.
  // NULL (not yet captured, i.e. an older war) is treated as qualifying, so
  // wars finished before this flag existed keep their already-correct counts.
  const LANDED       = `result NOT IN ('Escape','Lost','Stalemate') AND is_interrupted=0`;
  const QUALIFIES     = `(is_ranked_war = 1 OR is_ranked_war IS NULL)`;
  const DISQUALIFIES  = `is_ranked_war = 0`;

  const { results: attackerStats } = await env.DB.prepare(
    `SELECT
       attacker_id, attacker_name,
       COUNT(CASE WHEN attack_type='war_attack' THEN 1 END)                                                              AS war_attacks,
       COUNT(CASE WHEN attack_type='war_attack' AND ${LANDED} AND ${QUALIFIES} THEN 1 END)                               AS war_hits,
       COUNT(CASE WHEN attack_type='war_attack' AND ${LANDED} AND ${DISQUALIFIES} THEN 1 END)                            AS unqualified_hits,
       COUNT(CASE WHEN attack_type='war_attack' AND (result IN ('Escape','Lost') OR is_interrupted=1) THEN 1 END)        AS war_losses,
       COUNT(CASE WHEN attack_type='war_attack' AND is_interrupted=1 THEN 1 END)                                         AS war_interrupted,
       ROUND(SUM(CASE WHEN attack_type='war_attack' AND ${LANDED} AND ${QUALIFIES} THEN respect_gain ELSE 0 END), 2)     AS war_respect_gained,
       ROUND(SUM(CASE WHEN attack_type='war_attack' AND ${LANDED} AND ${DISQUALIFIES} THEN respect_gain ELSE 0 END), 2)  AS unqualified_respect,
       ROUND(AVG(CASE WHEN attack_type='war_attack'    THEN fair_fight   END), 2)                                        AS avg_fair_fight,
       COUNT(CASE WHEN attack_type='outside_attack'    THEN 1 END)                                                       AS outside_attacks,
       ROUND(SUM(CASE WHEN attack_type='outside_attack' THEN respect_gain ELSE 0 END), 2)                                AS outside_respect,
       COUNT(CASE WHEN attack_type='assist'            THEN 1 END)                                                       AS assists,
       COUNT(CASE WHEN attack_type='friendly_hit'      THEN 1 END)                                                       AS friendly_hits,
       ROUND(SUM(CASE WHEN attack_type='war_attack' AND ${QUALIFIES} AND chain_count IN (10,25,50,100,250,500,1000,2500,5000,10000,25000,50000,100000) THEN respect_gain ELSE 0 END), 2) AS bonus_respect,
       COUNT(CASE WHEN attack_type='war_attack' AND ${QUALIFIES} AND chain_count IN (10,25,50,100,250,500,1000,2500,5000,10000,25000,50000,100000) THEN 1 END)                            AS bonus_count,
       COUNT(CASE WHEN attack_type IN ('war_attack','outside_attack','assist') THEN 1 END) * 25                          AS energy_used
     FROM war_attacks WHERE ranked_war_id=? AND attacker_id>0 AND attack_type NOT IN ('war_defend','outside_defend') ${CAP_FILTER}
     GROUP BY attacker_id, attacker_name ORDER BY war_hits DESC`
  ).bind(warId, cutoffTs, cutoffTs).all();

  const { results: defendStats } = await env.DB.prepare(
    `SELECT
       defender_id, defender_name,
       COUNT(*)                                                                                                    AS total_defends,
       COUNT(CASE WHEN ${LANDED} AND ${QUALIFIES} THEN 1 END)                                                      AS defends_lost,
       COUNT(CASE WHEN ${LANDED} AND ${DISQUALIFIES} THEN 1 END)                                                   AS unqualified_enemy_hits,
       COUNT(CASE WHEN result IN ('Escape','Lost','Stalemate') OR is_interrupted=1 THEN 1 END)                   AS defends_won,
       COUNT(CASE WHEN is_interrupted=1 THEN 1 END)                                                              AS defends_interrupted,
       -- respect_loss in Torn API v2 is 0 for war_defend rows; respect_gain holds the attacker's gain = our member's loss
       ROUND(SUM(CASE WHEN ${LANDED} AND ${QUALIFIES} THEN respect_gain ELSE 0 END), 2) AS respect_lost_defending
     FROM war_attacks WHERE ranked_war_id=? AND attack_type='war_defend' AND defender_id>0
     GROUP BY defender_id, defender_name`
  ).bind(warId).all();

  const totals = await env.DB.prepare(
    `SELECT
       -- Successful hits we landed on the enemy (war_attack, qualifying)
       COUNT(CASE WHEN attack_type='war_attack' AND ${LANDED} AND ${QUALIFIES} THEN 1 END)      AS total_war_hits,

       -- Landed on the enemy but didn't meet this war's qualifying rule
       COUNT(CASE WHEN attack_type='war_attack' AND ${LANDED} AND ${DISQUALIFIES} THEN 1 END)   AS total_unqualified_hits,

       -- Defends we won: enemy attacked us but failed
       COUNT(CASE WHEN attack_type='war_defend'
                   AND (result IN ('Escape','Lost','Stalemate') OR is_interrupted=1) THEN 1 END) AS total_defends_won,

       -- Enemy attacks that landed on us and qualified
       COUNT(CASE WHEN attack_type='war_defend' AND ${LANDED} AND ${QUALIFIES} THEN 1 END)      AS total_enemy_hits,

       -- Enemy attacks that landed on us but didn't qualify
       COUNT(CASE WHEN attack_type='war_defend' AND ${LANDED} AND ${DISQUALIFIES} THEN 1 END)   AS total_unqualified_enemy_hits,

       COUNT(CASE WHEN attack_type='outside_attack' THEN 1 END)                                 AS total_outside_attacks,
       COUNT(CASE WHEN attack_type='assist'         THEN 1 END)                                 AS total_assists,
       COUNT(CASE WHEN attack_type='friendly_hit'   THEN 1 END)                                 AS total_friendly_hits,

       -- Respect we gained from qualifying war attacks only
       ROUND(SUM(CASE WHEN attack_type='war_attack' AND ${LANDED} AND ${QUALIFIES} THEN respect_gain ELSE 0 END), 2) AS total_respect_gained,

       -- Respect from landed-but-unqualified attacks — real respect, doesn't count as war income
       ROUND(SUM(CASE WHEN attack_type='war_attack' AND ${LANDED} AND ${DISQUALIFIES} THEN respect_gain ELSE 0 END), 2) AS total_unqualified_respect,

       -- Respect we lost when the enemy successfully (and qualifyingly) attacked us
       -- (Torn API v2 stores attacker's gain in respect_gain; respect_loss is 0 for these rows)
       ROUND(SUM(CASE WHEN attack_type='war_defend' AND ${LANDED} AND ${QUALIFIES} THEN respect_gain ELSE 0 END), 2) AS total_respect_lost,

       -- Net respect across war context
       ROUND(
         SUM(CASE WHEN attack_type='war_attack' AND ${LANDED} AND ${QUALIFIES} THEN respect_gain ELSE 0 END) -
         SUM(CASE WHEN attack_type='war_defend' AND ${LANDED} AND ${QUALIFIES} THEN respect_gain ELSE 0 END)
       , 2)                                                                                       AS total_net_respect
     FROM war_attacks WHERE ranked_war_id=? ${CAP_FILTER}`
  ).bind(warId, cutoffTs, cutoffTs).first();

  const rows = await enrichEnergyAndOD(env, warId, attackerStats || []);

  // Transparency for the UI — how much this cap is actually holding back, so
  // leadership can see it's doing something (or that the war hasn't hit the
  // agreed target yet, in which case cutoffTs is null and nothing's excluded).
  let scoreCapInfo = null;
  if (scoreCap) {
    const excluded = cutoffTs
      ? await env.DB.prepare(
          `SELECT COUNT(*) AS n, COALESCE(SUM(respect_gain), 0) AS respect
           FROM war_attacks WHERE ranked_war_id=? AND attack_type='war_attack' AND started_at > ?`
        ).bind(warId, cutoffTs).first()
      : { n: 0, respect: 0 };
    scoreCapInfo = {
      score_cap: scoreCap,
      cutoff_ts: cutoffTs,
      reached: cutoffTs != null,
      excluded_attacks: excluded?.n ?? 0,
      excluded_respect: excluded?.respect ?? 0,
    };
  }

  return { attackerStats: rows, defendStats: defendStats || [], totals: totals || {}, scoreCapInfo };
}

// ── Shared: attach Energy In (Xanax) and OD (overdose delta) to attacker rows ─
// Used by both the live path (buildMemberStats) and the Verify Data path
// (verifyWarData) so both produce the same attackerStats shape.

async function enrichEnergyAndOD(env, warId, rows) {
  // NOTE: no early return on empty rows — members with armory activity but
  // no attacks yet still get a row (see "Armory-only members" below).

  // Faction owning this war — armory_deposits is faction-wide (not war-scoped
  // like war_armory_usage), so we scope it ourselves below using the same
  // window trackActiveWars uses to attribute armoryAction news to this war:
  // from = scheduled_start - 3 days (covers the pre-war stacking window), to = ended_at (or now if still active).
  const warRow = await env.DB.prepare(`SELECT faction_id, scheduled_start, started_at, ended_at FROM ranked_wars WHERE id=?`).bind(warId).first();
  const factionId = warRow?.faction_id;

  // ── Energy In: Xanax used during this war (stacking + war period) ──────────
  const { results: xanaxRows } = await env.DB.prepare(
    `SELECT torn_user_id, MAX(username) AS username, COUNT(*) AS xanax_count
     FROM war_armory_usage
     WHERE ranked_war_id=? AND item_name='Xanax' AND (action_type IS NULL OR action_type != 'loaned')
     GROUP BY torn_user_id`
  ).bind(warId).all();
  const xanaxMap = {};
  const armoryNames = {}; // torn_user_id → username, for members with Xanax activity
  for (const x of xanaxRows || []) {
    xanaxMap[x.torn_user_id] = x.xanax_count;
    armoryNames[x.torn_user_id] = x.username;
  }

  // Same data, bucketed by day — feeds suppressSameDayOverdoseXanax below.
  const { results: xanaxDayRows } = await env.DB.prepare(
    `SELECT torn_user_id, date(used_at, 'unixepoch') AS day, COUNT(*) AS cnt
     FROM war_armory_usage
     WHERE ranked_war_id=? AND item_name='Xanax' AND (action_type IS NULL OR action_type != 'loaned')
     GROUP BY torn_user_id, day`
  ).bind(warId).all();
  const xanaxByUserDay = {};
  for (const r of xanaxDayRows || []) (xanaxByUserDay[r.torn_user_id] ??= {})[r.day] = r.cnt;

  // ── OD: overdoses delta from personal stats snapshots over the war's tracked period ──
  const periodRow = await env.DB.prepare(
    `SELECT MIN(started_at) AS min_ts, MAX(started_at) AS max_ts FROM war_attacks WHERE ranked_war_id=?`
  ).bind(warId).first();

  // ── Energy Repaid: Xanax deposited back into the armory during the war period —
  // nets against Energy Out below, since energy spent on a Xanax that was then
  // handed back wasn't actually burned attacking. Ignores bulk restocks (see
  // BULK_DEPOSIT_THRESHOLD) — those aren't "gave back what I didn't use".
  // NOTE: toTs must fall back to "now" (not the last recorded attack's
  // timestamp) when the war has no ended_at yet — a deposit can easily land
  // after the most recent attack but before the war actually ends, and using
  // periodRow.max_ts here previously excluded it until another attack happened.
  // Once the war HAS ended, deposits keep counting for POST_WAR_DEPOSIT_GRACE_SECONDS
  // past ended_at — members often hand back unused stack items a little late.
  const repaidMap = {};
  const repaidFromTs = warRow?.scheduled_start ? warRow.scheduled_start - 3 * 86400 : (warRow?.started_at ?? periodRow?.min_ts);
  const repaidToTs   = warRow?.ended_at ? warRow.ended_at + POST_WAR_DEPOSIT_GRACE_SECONDS : Math.floor(Date.now() / 1000);
  if (factionId && repaidFromTs) {
    const { results: repaidRows } = await env.DB.prepare(
      `SELECT torn_user_id, MAX(username) AS username, SUM(quantity) AS total_deposited
       FROM armory_deposits
       WHERE faction_id=? AND item_name='Xanax' AND quantity < ?
         AND deposited_at >= ? AND deposited_at <= ?
       GROUP BY torn_user_id`
    ).bind(factionId, BULK_DEPOSIT_THRESHOLD, repaidFromTs, repaidToTs).all();
    for (const r of repaidRows || []) {
      repaidMap[r.torn_user_id] = r.total_deposited;
      armoryNames[r.torn_user_id] ??= r.username;
    }
  }

  // ── Armory-only members: used or repaid Xanax but made no attacks (yet) ──
  // Without a row here they had no attacker row at all, and the frontend's
  // defender-only fallback row hardcodes energy to 0 — found live 2026-10-02
  // (war 189, Emmy84: Xanax used, only ever defended → Energy In showed 0).
  const presentIds = new Set(rows.map((r) => r.attacker_id));
  for (const [uid, name] of Object.entries(armoryNames)) {
    const id = Number(uid);
    if (presentIds.has(id)) continue;
    rows.push({
      attacker_id: id, attacker_name: name,
      war_attacks: 0, war_hits: 0, war_losses: 0, war_interrupted: 0,
      war_respect_gained: 0, avg_fair_fight: null,
      outside_attacks: 0, outside_respect: 0, assists: 0, friendly_hits: 0,
      bonus_respect: 0, bonus_count: 0, energy_used: 0,
    });
    presentIds.add(id);
  }
  if (!rows.length) return rows;

  const odMap = {};
  if (periodRow?.min_ts) {
    const fromDate = new Date(periodRow.min_ts * 1000).toISOString().slice(0, 10);
    const toDate   = new Date((periodRow.max_ts || Math.floor(Date.now() / 1000)) * 1000).toISOString().slice(0, 10);
    const [odStartRows, odEndRows] = await Promise.all([
      env.DB.prepare(`
        SELECT p.torn_user_id, CAST(json_extract(p.stats, '$.drugs.overdoses') AS INTEGER) AS val
        FROM personal_stats_snapshots p
        INNER JOIN (
          SELECT torn_user_id, MIN(snapshot_date) AS min_date
          FROM personal_stats_snapshots WHERE snapshot_date >= ? AND snapshot_date <= ? GROUP BY torn_user_id
        ) s ON p.torn_user_id = s.torn_user_id AND p.snapshot_date = s.min_date
      `).bind(fromDate, toDate).all(),
      env.DB.prepare(`
        SELECT p.torn_user_id, CAST(json_extract(p.stats, '$.drugs.overdoses') AS INTEGER) AS val
        FROM personal_stats_snapshots p
        INNER JOIN (
          SELECT torn_user_id, MAX(snapshot_date) AS max_date
          FROM personal_stats_snapshots WHERE snapshot_date >= ? AND snapshot_date <= ? GROUP BY torn_user_id
        ) e ON p.torn_user_id = e.torn_user_id AND p.snapshot_date = e.max_date
      `).bind(fromDate, toDate).all(),
    ]);
    const odStart = {};
    for (const r of odStartRows.results || []) odStart[r.torn_user_id] = r.val ?? 0;
    for (const r of odEndRows.results || []) {
      odMap[r.torn_user_id] = Math.max(0, (r.val ?? 0) - (odStart[r.torn_user_id] ?? 0));
    }
  }

  // Don't credit Energy In for a Xanax immediately followed by an OD the same
  // day — covers the full window Xanax usage is tracked over (stacking period
  // through the last attack), not just the narrower OD-total window above.
  let xanaxAdjustedMap = {};
  if (Object.keys(xanaxByUserDay).length && repaidFromTs) {
    const suppressFromDate = new Date(repaidFromTs * 1000).toISOString().slice(0, 10);
    const suppressToDate   = new Date((periodRow?.max_ts ?? Math.floor(Date.now() / 1000)) * 1000).toISOString().slice(0, 10);
    xanaxAdjustedMap = await suppressSameDayOverdoseXanax(env, {
      fromDate: suppressFromDate, toDate: suppressToDate, xanaxByUserDay,
    });
  }

  for (const row of rows) {
    row.xanax_used      = xanaxAdjustedMap[row.attacker_id] ?? xanaxMap[row.attacker_id] ?? 0;
    row.energy_in       = row.xanax_used * 250;
    row.xanax_deposited = repaidMap[row.attacker_id] || 0;
    row.energy_repaid   = row.xanax_deposited * 250;
    // Energy Out itself stays raw (attack count * 25) — Energy Repaid only
    // factors into the overall Energy Net below, it doesn't get baked into
    // either Energy In or Energy Out individually.
    row.overdoses       = odMap[row.attacker_id] || 0;
  }

  return rows;
}

// ── Summarise completed war (raw rows kept until payout is saved to rankings) ─

async function summariseAndCleanWar(env, warId, factionId) {
  const stats = await buildMemberStats(env, warId);
  const summaryJson = JSON.stringify(stats);
  await env.DB.prepare(`UPDATE ranked_wars SET summary_json=? WHERE id=?`).bind(summaryJson, warId).run();
  console.log(`summariseAndCleanWar: war ${warId} — summary stored (raw attack rows kept until hits_saved)`);
  // Finalise the war-warning login checks now the war has ended (best effort).
  await captureWarEndChecks(env, warId, factionId).catch(() => {});
}

// ── War-warning snapshots (revive setting + login activity) ──────────────────
// Feeds Leadership > Warnings > Generate > War. Captured best-effort from the
// every-10-min war cron: once shortly after a war goes active (revive setting +
// last_action baseline), and once when it ends (last_action again → did they log
// in at all during the war). Never allowed to throw into the war-tracking flow.

async function fetchFactionMembersForChecks(env, factionId) {
  // revive_setting is only populated when the request uses a LEADERSHIP key
  // belonging to that same faction — a non-leadership or other-faction key
  // returns "Unknown" for every member. getStaffApiKeyForFaction selects only
  // Leader/Co-leader/Council/Archon keys for this faction and returns null if
  // none is available (no fallback to a rank-and-file member key).
  const keyProbe = await getStaffApiKeyForFaction(env, factionId);
  if (!keyProbe?.key) return null;
  const data = await fetchWithRetry(
    `${TORN_API_BASE}/faction/${factionId}/members?striptags=true&comment=OccHub`,
    () => getStaffApiKeyForFaction(env, factionId),
    env
  );
  const list = Array.isArray(data?.members) ? data.members : [];
  return list.map((m) => ({
    torn_user_id:   m.id,
    username:       m.name ?? null,
    revive_setting: m.revive_setting ?? null,
    last_action:    m.last_action?.timestamp ?? null,
  }));
}

export async function captureWarStartChecks(env, warId, factionId) {
  try {
    const existing = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM war_warning_checks WHERE ranked_war_id=?`
    ).bind(warId).first();
    if ((existing?.c ?? 0) > 0) return; // already captured for this war

    const members = await fetchFactionMembersForChecks(env, factionId);
    if (!members || !members.length) return;

    for (const m of members) {
      const flagged = m.revive_setting === 'Everyone' ? 1 : 0;
      await env.DB.prepare(
        `INSERT INTO war_warning_checks
           (ranked_war_id, faction_id, torn_user_id, username,
            revive_setting_at_start, revives_flagged, last_action_at_start)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(ranked_war_id, torn_user_id) DO NOTHING`
      ).bind(warId, factionId, m.torn_user_id, m.username, m.revive_setting, flagged, m.last_action).run();
    }
    await logInfo(env, { category: 'war_cron', event: 'war_checks_captured', message: `War ${warId}: captured start checks for ${members.length} members`, meta: { warId, factionId, count: members.length } }).catch(() => {});
  } catch (e) {
    console.error(`captureWarStartChecks: war ${warId}: ${e.message}`);
    await logError(env, { category: 'war_cron', event: 'war_checks_error', message: `War ${warId} start-check capture failed: ${e.message}`, meta: { warId, factionId } }).catch(() => {});
  }
}

async function captureWarEndChecks(env, warId, factionId) {
  try {
    const pending = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM war_warning_checks WHERE ranked_war_id=? AND end_captured_at IS NULL`
    ).bind(warId).first();
    if ((pending?.c ?? 0) === 0) return; // nothing captured at start, or already finalised

    const warRow = await env.DB.prepare(
      `SELECT started_at FROM ranked_wars WHERE id=?`
    ).bind(warId).first();
    const startedAt = warRow?.started_at ?? 0;

    const members = await fetchFactionMembersForChecks(env, factionId);
    const byId = new Map((members || []).map((m) => [m.torn_user_id, m]));

    const { results: checkRows } = await env.DB.prepare(
      `SELECT torn_user_id, last_action_at_start FROM war_warning_checks WHERE ranked_war_id=?`
    ).bind(warId).all();

    for (const cr of (checkRows || [])) {
      const startAction = cr.last_action_at_start ?? null;
      const endAction   = byId.get(cr.torn_user_id)?.last_action ?? startAction;
      // Logged in during the war if their last_action advanced at all between
      // the start snapshot and now, OR the start snapshot was already inside
      // the war window (start capture can be up to a couple of hours late).
      const loggedIn = (
        (endAction != null && startAction != null && endAction > startAction) ||
        (startAction != null && startedAt > 0 && startAction >= startedAt)
      ) ? 1 : 0;
      await env.DB.prepare(
        `UPDATE war_warning_checks
         SET last_action_at_end=?, logged_in_during_war=?, end_captured_at=CURRENT_TIMESTAMP
         WHERE ranked_war_id=? AND torn_user_id=?`
      ).bind(endAction, loggedIn, warId, cr.torn_user_id).run();
    }
    await logInfo(env, { category: 'war_cron', event: 'war_checks_finalised', message: `War ${warId}: finalised login checks for ${(checkRows || []).length} members`, meta: { warId, factionId } }).catch(() => {});
  } catch (e) {
    console.error(`captureWarEndChecks: war ${warId}: ${e.message}`);
    await logError(env, { category: 'war_cron', event: 'war_checks_error', message: `War ${warId} end-check capture failed: ${e.message}`, meta: { warId, factionId } }).catch(() => {});
  }
}

// ── Fetch live scores from rankedwars API and update DB ───────────────────────

// notBefore: earliest plausible start of THIS war (see warNewsFloor). Older
// ranked wars against the same opponent (rematches) must never match.
async function fetchAndUpdateScores(env, warId, factionId, opponentId, notBefore = 0) {
  let data;
  try {
    data = await fetchWithRetry(
      `${TORN_API_BASE}/faction/rankedwars?limit=20&sort=DESC&comment=OccHub`,
      () => getStaffApiKeyForFaction(env, factionId),
      env
    );
  } catch { return null; }

  for (const rw of data.rankedwars || []) {
    const ids = rw.factions.map((f) => f.id);
    if (!ids.includes(factionId) || !ids.includes(opponentId)) continue;
    if ((rw.start || 0) < notBefore) continue; // an earlier war vs the same opponent

    const ourFac = rw.factions.find((f) => f.id === factionId);
    const oppFac = rw.factions.find((f) => f.id === opponentId);
    if (!ourFac || !oppFac) continue;

    // War ended: end timestamp is set in the API
    if (rw.end > 0) {
      return { ended: true, tornWarId: rw.id, winner: rw.winner, target: rw.target, endedAt: rw.end, ourScore: ourFac.score, oppScore: oppFac.score, ourChain: ourFac.chain, oppChain: oppFac.chain };
    }

    // War still active — update live scores
    await env.DB.prepare(
      `UPDATE ranked_wars SET our_score=?, opponent_score=?, target=?, our_chain=?, opponent_chain=?, torn_war_id=?, last_checked_at=CURRENT_TIMESTAMP WHERE id=?`
    ).bind(ourFac.score, oppFac.score, rw.target, ourFac.chain, oppFac.chain, rw.id, warId).run();

    console.log(`fetchAndUpdateScores: war ${warId} scores updated — us=${ourFac.score} opp=${oppFac.score} target=${rw.target}`);
    return { ended: false, ourScore: ourFac.score, oppScore: oppFac.score };
  }

  // War not found in rankedwars API response — log for diagnostics
  console.warn(`fetchAndUpdateScores: war ${warId} (faction ${factionId} vs ${opponentId}) not found in rankedwars response (${(data.rankedwars || []).length} wars returned)`);
  return null;
}

// ── Cron: check for new war matches (Tuesday 01:00 UTC) ──────────────────────

export async function checkWarMatches(env, trigger = 'cron') {
  const now          = Math.floor(Date.now() / 1000);
  const sevenDaysAgo = now - 7 * 24 * 3600;
  const results      = [];

  for (const factionId of FACTION_IDS) {
    try {
      const keyProbe = await getStaffApiKeyForFaction(env, factionId);
      if (!keyProbe?.key) { results.push({ factionId, error: 'no API key' }); continue; }

      const data = await fetchWithRetry(
        `${TORN_API_BASE}/faction/news?striptags=false&limit=100&sort=DESC&cat=rankedWar&comment=OccHub`,
        () => getStaffApiKeyForFaction(env, factionId),
        env
      );

      for (const item of data.news || []) {
        if (item.timestamp < sevenDaysAgo)     continue;
        if (!item.text.includes('will begin')) continue;

        const scheduledStart = parseScheduledStart(item.text);
        const opponentId     = parseOpponentFactionId(item.text, factionId);
        const opponentName   = parseOpponentName(item.text, factionId);
        if (!scheduledStart || !opponentId) continue;

        const existing = await env.DB.prepare(
          `SELECT id FROM ranked_wars WHERE faction_id=? AND opponent_faction_id=? AND scheduled_start=?`
        ).bind(factionId, opponentId, scheduledStart).first();

        if (!existing) {
          await env.DB.prepare(
            `INSERT INTO ranked_wars (faction_id, opponent_faction_id, opponent_faction_name, status, scheduled_start, last_checked_at)
             VALUES (?, ?, ?, 'matched', ?, CURRENT_TIMESTAMP)`
          ).bind(factionId, opponentId, opponentName, scheduledStart).run();
          results.push({ factionId, opponentId, opponentName, scheduledStart, action: 'created' });
          // Start tracking the opponent's activity (Activity page → War view).
          // Best effort — never allowed to break war-match handling.
          await import('./factionActivityController.js')
            .then(({ trackWarOpponent }) => trackWarOpponent(env, opponentId, opponentName, scheduledStart))
            .catch(e => console.error(`checkWarMatches: activity tracking for ${opponentId} failed: ${e.message}`));
          console.log(`checkWarMatches: faction ${factionId} vs ${opponentId} scheduled ${new Date(scheduledStart * 1000).toISOString()}`);
          await logInfo(env, { category: 'war_cron', event: 'war_matched', message: `Faction ${factionId} matched vs ${opponentName} (${opponentId}), starts ${new Date(scheduledStart * 1000).toISOString()}`, meta: { factionId, opponentId, opponentName, scheduledStart } }).catch(() => {});

          // Auto-populate the Faction Operations countdown card — advances an
          // existing manually-created "enlisting" schedule if leadership set one
          // up ahead of time, otherwise creates the active-stage row from
          // scratch. Removes the need to manually mark a war as matched.
          //
          // Only the SOONEST enlisting placeholder is consumed here — leadership
          // often queues up several weeks of enlisting placeholders at once (one
          // per upcoming week). An unscoped UPDATE would stamp every one of them
          // with this single match's date/opponent, collapsing them into
          // duplicate copies of the same war that all vanish together once that
          // shared date passes — emptying the whole schedule after one war ends.
          // Found live 2026-09-02: faction 33097 had 4 duplicate "active" rows
          // for the same war (ids 26/27/28/31) from exactly this bug.
          const scheduledAtIso = new Date(scheduledStart * 1000).toISOString();
          const nextEnlisting = await env.DB.prepare(
            `SELECT id FROM faction_schedules
             WHERE faction_id=? AND type='war' AND stage='enlisting'
             ORDER BY COALESCE(scheduled_at, '9999-12-31') ASC, id ASC
             LIMIT 1`
          ).bind(factionId).first();

          const advanced = nextEnlisting
            ? await env.DB.prepare(
                `UPDATE faction_schedules
                 SET stage='active', scheduled_at=?, opponent_faction_id=?, opponent_faction_name=?
                 WHERE id=?
                 RETURNING id`
              ).bind(scheduledAtIso, opponentId, opponentName, nextEnlisting.id).first()
            : null;

          if (!advanced) {
            await env.DB.prepare(
              `INSERT INTO faction_schedules (faction_id, type, stage, scheduled_at, opponent_faction_id, opponent_faction_name)
               VALUES (?, 'war', 'active', ?, ?, ?)`
            ).bind(factionId, scheduledAtIso, opponentId, opponentName).run();
          }
        } else {
          results.push({ factionId, opponentId, action: 'exists' });
        }
      }
    } catch (err) {
      console.error(`checkWarMatches: faction ${factionId}:`, err.message);
      results.push({ factionId, error: err.message });
    }
  }
  return results;
}

// ── Cron: track matched/active wars (every 30 minutes) ───────────────────────

export async function trackActiveWars(env, trigger = 'cron') {
  const now          = Math.floor(Date.now() / 1000);
  const fourDaysAgo  = now - 7 * 24 * 3600; // 7 days covers 3-day match window + 3-day war + buffer

  const { results: wars } = await env.DB.prepare(
    `SELECT * FROM ranked_wars WHERE status IN ('matched', 'active')`
  ).all();

  if (!wars?.length) return { checked: 0, errors: [] };

  let checked = 0;
  const errors = [];

  for (const war of wars) {
    const { id: warId, faction_id: factionId, opponent_faction_id: opponentId,
            status, scheduled_start, started_at: warStartedAtInitial,
            last_attack_fetched: lastAttackId, created_at } = war;
    // Mutable — a matched→active transition detected later in this same poll
    // must update this before it's used by fetchAndStoreAttacks, or the fetch
    // runs with no lower time bound and vacuums in pre-war activity.
    let warStartedAt = warStartedAtInitial;
    const createdAtUnix = created_at
      ? Math.floor(new Date(created_at.replace(' ', 'T') + 'Z').getTime() / 1000)
      : null;
    // Earliest timestamp any news/rankedwars entry for THIS war can have.
    // Rematches vs a past opponent leave old "has begun"/"defeated" posts (and
    // old rankedwars entries) that otherwise match on faction IDs alone — found
    // live 2026-10-01: war 189 (33097 vs Violent Resolution, scheduled
    // 2026-10-01) was "ended" days early by a 2025-08-03 defeat post from a
    // previous war vs the same faction, and stamped with another war's rewards.
    // "has begun" posts land seconds after scheduled_start, so allow 5 min slack.
    const newsFloor = scheduled_start
      ? scheduled_start - 300
      : (createdAtUnix ?? now) - 7 * 24 * 3600;
    try {
      const apiKeyObj = await getStaffApiKeyForFaction(env, factionId); const apiKey = apiKeyObj?.key ?? null;
      if (!apiKey) {
        console.warn(`trackActiveWars: no API key for faction ${factionId}`);
        await logError(env, { category: 'war_cron', event: 'war_poll_error', message: `No API key for faction ${factionId} (war ${warId})`, meta: { warId, factionId } }).catch(() => {});
        errors.push({ warId, factionId, error: `no API key for faction ${factionId}` });
        continue;
      }

      // ── 1. Fetch live scores from rankedwars API ────────────────────────────
      // For active wars: updates scores OR detects war end
      if (status === 'active') {
        const scoreResult = await fetchAndUpdateScores(env, warId, factionId, opponentId, newsFloor);

        if (scoreResult?.ended) {
          const result       = scoreResult.winner === factionId ? 'won' : 'lost';
          const tornEndedAt  = scoreResult.endedAt; // exact end time from Torn API
          // Save final scores before summarising
          await env.DB.prepare(
            `UPDATE ranked_wars SET our_score=?, opponent_score=?, target=?, our_chain=?, opponent_chain=?, torn_war_id=?, status='completed', ended_at=?, result=?, last_checked_at=CURRENT_TIMESTAMP WHERE id=?`
          ).bind(scoreResult.ourScore, scoreResult.oppScore, scoreResult.target, scoreResult.ourChain, scoreResult.oppChain, scoreResult.tornWarId, tornEndedAt, result, warId).run();

          // Final attack fetch capped at exact Torn war end time
          await fetchAndStoreAttacks(env, warId, factionId, opponentId, warStartedAt || 0, lastAttackId || 0, tornEndedAt);

          await summariseAndCleanWar(env, warId, factionId);
          console.log(`trackActiveWars: war ${warId} ended (scores API) — ${result}`);
          await logInfo(env, { category: 'war_cron', event: 'war_ended', message: `War ${warId} ended (scores API): ${result}`, meta: { warId, factionId, result } }).catch(() => {});
          checked++;
          continue;
        }

        if (scoreResult === null) {
          await logWarn(env, { category: 'war_cron', event: 'war_score_miss', message: `War ${warId}: not found in rankedwars API — scores not updated`, meta: { warId, factionId, opponentId } }).catch(() => {});
        }
      }

      // ── 2. Check rankedWar news for state changes ───────────────────────────
      let newsItems = [];
      try {
        const newsData = await fetchWithRetry(
          `${TORN_API_BASE}/faction/news?striptags=false&limit=100&sort=DESC&cat=rankedWar&comment=OccHub`,
          () => getStaffApiKeyForFaction(env, factionId),
          env
        );
        newsItems = (newsData.news || []).filter((n) => n.timestamp >= newsFloor);
      } catch (e) {
        console.warn(`trackActiveWars: war ${warId} news fetch failed: ${e.message}`);
      }

      if (newsItems.length) {
        const items = newsItems;

        for (const item of items) {
          const involvesBoth = item.text.includes(`ID=${factionId}`) && item.text.includes(`ID=${opponentId}`);
          if (!involvesBoth) continue;

          // War ended — "defeated ... in a ranked war [view]"
          if (item.text.includes('defeated') && item.text.includes('rankID=')) {
            const tornWarId    = parseWarId(item.text);
            const weWon        = item.text.match(new RegExp(`ID=${factionId}[^>]*>[^<]+<\\/a> defeated`));
            const result       = weWon ? 'won' : 'lost';
            const warEndedAt   = item.timestamp;
            let rankChange     = null;
            let bonusRespect   = null;
            let rewardsJson = null;
            for (const n of items) {
              if ((n.text.includes('ranked down') || n.text.includes('ranked up')) && n.text.includes('bonus respect')) {
                rankChange   = parseRankChange(n.text);
                bonusRespect = parseBonusRespect(n.text);
                rewardsJson  = parseRewards(n.text);
                break;
              }
            }
            await env.DB.prepare(
              `UPDATE ranked_wars SET status='completed', ended_at=?, torn_war_id=?, result=?, rank_change=?, bonus_respect=?, rewards_json=?, last_checked_at=CURRENT_TIMESTAMP WHERE id=? AND status!='completed'`
            ).bind(warEndedAt, tornWarId, result, rankChange, bonusRespect, rewardsJson, warId).run();

            // Final attack fetch capped at war end — captures any attacks that
            // occurred since the last cron run up to the exact war end timestamp.
            await fetchAndStoreAttacks(env, warId, factionId, opponentId, warStartedAt || 0, lastAttackId || 0, warEndedAt);

            await summariseAndCleanWar(env, warId, factionId);
            console.log(`trackActiveWars: war ${warId} ended (news) — ${result}`);
            await logInfo(env, { category: 'war_cron', event: 'war_ended', message: `War ${warId} ended (news): ${result}`, meta: { warId, factionId, result } }).catch(() => {});
            checked++;
            continue;
          }

          // War started — "has begun". Wars always start exactly on the hour, and
          // scheduled_start already holds that exact second (parsed from the
          // earlier "will begin... HH:MM:SS" announcement) — use it rather than
          // this news post's own timestamp, which Torn generates a few seconds
          // after the real start (confirmed live: 18:00:17 vs the war report's
          // actual 18:00:00, cutting off the war's opening seconds of attacks).
          if (status === 'matched' && item.text.includes('has begun')) {
            const actualStart = scheduled_start ?? item.timestamp;
            await env.DB.prepare(
              `UPDATE ranked_wars SET status='active', started_at=?, last_checked_at=CURRENT_TIMESTAMP WHERE id=? AND status='matched'`
            ).bind(actualStart, warId).run();
            warStartedAt = actualStart; // keep local value in sync — used by fetchAndStoreAttacks below this same poll
            console.log(`trackActiveWars: war ${warId} now ACTIVE`);
            await logInfo(env, { category: 'war_cron', event: 'war_started', message: `War ${warId} (faction ${factionId} vs ${opponentId}) now ACTIVE`, meta: { warId, factionId, opponentId } }).catch(() => {});
            break;
          }
        }
      }

      // Promote to active by scheduled_start if news missed it
      if (status === 'matched' && scheduled_start && scheduled_start <= now) {
        await env.DB.prepare(
          `UPDATE ranked_wars SET status='active', started_at=?, last_checked_at=CURRENT_TIMESTAMP WHERE id=? AND status='matched'`
        ).bind(scheduled_start, warId).run();
        warStartedAt = scheduled_start; // keep local value in sync — used by fetchAndStoreAttacks below this same poll
      }

      // ── 3. Armory usage ─────────────────────────────────────────────────────
      const currentWar = await env.DB.prepare(`SELECT status, ended_at FROM ranked_wars WHERE id=?`).bind(warId).first();
      const armoryEndCap = currentWar?.ended_at ?? now;
      // from = max(matchmaking detection time, scheduled_start - 3 days)
      // scheduled_start - 3 days covers the full pre-war announcement window.
      // createdAtUnix (when we inserted the matched row) is the floor — no items before matchmaking.
      const armoryEarliest = scheduled_start ? scheduled_start - (3 * 86400) : fourDaysAgo;
      const armoryFrom = createdAtUnix ? Math.max(armoryEarliest, createdAtUnix) : armoryEarliest;
      let newArmory = 0;
      let armoryMeta = null;
      const armoryKeyObj = await getStaffApiKeyForFaction(env, factionId);
      const armoryKeyUser = armoryKeyObj?.username ?? 'unknown';
      const armoryKeyType = armoryKeyObj ? 'leadership' : 'fallback';
      try {
        // Paginated newest → oldest, following the API's own `prev` cursor
        // (same as fetchAndStoreAttacks). A routine 10-min poll stops after
        // page 1 because it reaches already-logged news; a backlog (missed
        // polls, or a war wrongly marked completed — war 189, 2026-10-01) keeps
        // paging back to armoryFrom instead of silently keeping only the
        // newest 100 actions. Stops on: a page containing already-logged
        // items (caught up — only once armory_backfilled, see its migration),
        // no more pages / items, the window start, or MAX_ARMORY_PAGES.
        const MAX_ARMORY_PAGES = 40; // 4,000 armory actions per poll
        const backfilled = !!war.armory_backfilled;
        let reachedStart = false, caughtUp = false;
        const baseUrl = `${TORN_API_BASE}/faction/news?striptags=false&limit=100&sort=DESC&from=${armoryFrom}&cat=armoryAction&comment=OccHub`;
        let nextUrl = baseUrl;
        let fetched = 0, pages = 0, dupArmory = 0;
        while (nextUrl && pages < MAX_ARMORY_PAGES) {
          const armoryData = await fetchWithRetry(nextUrl, () => getStaffApiKeyForFaction(env, factionId), env);
          const armoryItems = armoryData.news || [];
          pages++;
          fetched += armoryItems.length;
          if (!armoryItems.length) { reachedStart = true; break; }
          let pageDup = 0;
          for (const item of armoryItems) {
            if (item.timestamp > armoryEndCap) continue;
            const parsed = parseArmoryEntry(item.text);
            if (!parsed) continue;
            const { meta } = await env.DB.prepare(
              `INSERT OR IGNORE INTO war_armory_usage (ranked_war_id, faction_id, torn_news_id, torn_user_id, username, item_name, used_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            ).bind(warId, factionId, item.id, parsed.torn_user_id, parsed.username, parsed.item_name, item.timestamp).run();
            if (meta?.changes > 0) newArmory++; else { dupArmory++; pageDup++; }
          }
          if (pageDup > 0 && backfilled) { caughtUp = true; break; } // caught up with already-logged news
          const oldestTs = armoryItems[armoryItems.length - 1].timestamp;
          if (oldestTs <= armoryFrom) { reachedStart = true; break; } // reached the window start
          const prevUrl = armoryData._metadata?.links?.prev;
          if (!prevUrl) { reachedStart = true; break; }             // no older pages
          const prevTo  = new URL(prevUrl).searchParams.get('to') ?? oldestTs;
          nextUrl = `${baseUrl}&to=${prevTo}`;
        }
        if (!reachedStart && !caughtUp && pages >= MAX_ARMORY_PAGES) {
          await logWarn(env, { category: 'war_cron', event: 'war_armory_page_cap', message: `War ${warId}: armory backfill hit ${MAX_ARMORY_PAGES}-page cap before reaching the window start — retries next poll`, meta: { warId, factionId, fetched } }).catch(() => {});
        }
        if (!backfilled && reachedStart) {
          await env.DB.prepare(`UPDATE ranked_wars SET armory_backfilled=1 WHERE id=?`).bind(warId).run();
        }
        armoryMeta = { fetched, pages, newArmory, dupArmory, keyUser: armoryKeyUser, keyType: armoryKeyType };
      } catch (e) {
        console.error(`trackActiveWars: war ${warId} armory fetch failed (key: ${armoryKeyUser} [${armoryKeyType}]): ${e.message}`);
        await logError(env, { category: 'war_cron', event: 'war_poll_error', message: `War ${warId} armory fetch failed (key: ${armoryKeyUser} [${armoryKeyType}]): ${e.message}`, meta: { warId, factionId, keyUser: armoryKeyUser, keyType: armoryKeyType } }).catch(() => {});
      }

      // ── 4. Fetch attacks (active wars only, isolated to this faction) ───────
      let newAttacks = 0;
      if (currentWar?.status === 'active') {
        newAttacks = await fetchAndStoreAttacks(env, warId, factionId, opponentId, warStartedAt || 0, lastAttackId || 0, null);
      }

      await env.DB.prepare(`UPDATE ranked_wars SET last_checked_at=CURRENT_TIMESTAMP WHERE id=?`).bind(warId).run();

      await logInfo(env, {
        category: 'war_cron',
        event: 'war_poll',
        message: `[${trigger}] War ${warId} (${factionId} vs ${opponentId}, ${currentWar?.status ?? status}): +${newAttacks} attacks, +${newArmory} new armory (${armoryMeta?.dupArmory ?? 0} already logged, ${armoryMeta?.fetched ?? 0} fetched over ${armoryMeta?.pages ?? 0} page(s)) via ${armoryKeyUser} [${armoryKeyType}]`,
        meta: { warId, factionId, opponentId, status: currentWar?.status ?? status, trigger, newAttacks, newArmory, dupArmory: armoryMeta?.dupArmory ?? 0, armoryFetched: armoryMeta?.fetched ?? 0, armoryPages: armoryMeta?.pages ?? 0, keyUser: armoryKeyUser, keyType: armoryKeyType },
      }).catch(() => {});

      // War-warning snapshot: capture each member's revive setting + last_action
      // once, as close to war start as the 10-min cron allows. captureWarStartChecks
      // no-ops if it already ran for this war; the time gate just bounds how many
      // times we re-check that (first 24h of the war → cheap COUNT queries only).
      if (currentWar?.status === 'active' && warStartedAt && warStartedAt >= now - 86400) {
        await captureWarStartChecks(env, warId, factionId).catch(() => {});
      }

      checked++;
    } catch (err) {
      console.error(`trackActiveWars: war ${warId}:`, err.message);
      errors.push({ warId, factionId, error: err.message });
      await logError(env, {
        category: 'war_cron',
        event: 'war_poll_error',
        message: `War ${warId} (faction ${factionId}): ${err.message}`,
      }).catch(() => {});
    }
  }
  return { checked, errors };
}

async function fetchAndStoreAttacks(env, warId, factionId, opponentFactionId, warStartedAt, lastAttackId, warEndedAt = null) {
  // lastAttackId: highest torn attack ID already stored — stop when we see IDs <= this
  // warEndedAt: when set, attacks after this timestamp are ignored (final-fetch on war end)
  // Pagination: follow _metadata.links.prev "to" timestamp until we've gone past war start
  // INSERT OR IGNORE handles any page-boundary overlaps automatically

  let nextUrl     = `${TORN_API_BASE}/faction/attacks?limit=100&sort=DESC&comment=OccHub`;
  let maxId       = lastAttackId; // highest ID seen this poll, informational only — NOT what gets persisted
  let totalNew    = 0;
  let reachedBoundary = false; // true once we've connected back to lastAttackId or the war start
  const MAX_PAGES = 30; // 3,000 raw attacks/poll headroom; watermark logic below is the real gap guard

  // A brand-new attack can take a short while to become visible via this endpoint
  // (confirmed live: several real attacks were seen for the first time a poll or
  // two after they actually happened, by which point a same-poll advance to the
  // literal max ID already seen had moved the watermark past their eventual slot,
  // permanently skipping them — id<=lastAttackId looked like "already processed"
  // when it had never actually been inserted). So the persisted watermark is
  // capped to attacks old enough to be past that visibility window, not to
  // whatever the newest ID happened to be this poll — anything younger keeps
  // getting re-scanned (harmlessly, via INSERT OR IGNORE) until it ages past
  // the buffer, giving a straggler at least one more poll's chance to show up.
  const WATERMARK_SAFETY_BUFFER = 600; // seconds — one full cron cycle of grace
  const safeCutoff = Math.floor(Date.now() / 1000) - WATERMARK_SAFETY_BUFFER;
  let safeMaxId   = lastAttackId; // highest ID old enough to safely persist as the new watermark

  for (let page = 0; page < MAX_PAGES; page++) {
    let data;
    try {
      data = await fetchWithRetry(nextUrl, () => getStaffApiKeyForFaction(env, factionId), env);
    } catch (e) { console.error(`fetchAndStoreAttacks: ${e.message}`); break; }

    const attacks = data.attacks || [];
    if (!attacks.length) { reachedBoundary = true; break; } // no data at all == nothing further back

    let allOlderThanWar = true;  // assume true; set false if any attack is within war window
    let hitWatermark    = false;

    for (const attack of attacks) {
      // Stop indicator: we've reached already-fetched territory
      if (attack.id <= lastAttackId) { hitWatermark = true; break; }

      // Track max ID seen this run
      if (attack.id > maxId) maxId = attack.id;
      if (attack.started <= safeCutoff && attack.id > safeMaxId) safeMaxId = attack.id;

      // Skip attacks that occurred after the war ended
      if (warEndedAt && attack.started > warEndedAt) continue;

      // Skip attacks from before the war started (boundary pages mix pre/post-war attacks)
      if (warStartedAt > 0 && attack.started < warStartedAt) continue;

      // If this attack started during the war window, mark page as relevant
      if (attack.started >= warStartedAt) allOlderThanWar = false;

      const attackType = categoriseAttack(attack, factionId, opponentFactionId);
      if (!attackType) continue;

      const { meta } = await env.DB.prepare(
        `INSERT OR IGNORE INTO war_attacks
           (ranked_war_id, faction_id, torn_attack_id, attacker_id, attacker_name,
            defender_id, defender_name, attack_type, result, respect_gain, respect_loss,
            is_interrupted, fair_fight, started_at, chain_count, is_ranked_war)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        warId, factionId, attack.id,
        attack.attacker?.id   ?? 0, attack.attacker?.name ?? null,
        attack.defender?.id   ?? 0, attack.defender?.name ?? null,
        attackType, attack.result ?? null,
        attack.respect_gain   ?? 0, attack.respect_loss ?? 0,
        attack.is_interrupted ? 1 : 0, attack.modifiers?.fair_fight ?? 1,
        attack.started, attack.chain ?? 0,
        attack.is_ranked_war != null ? (attack.is_ranked_war ? 1 : 0) : null
      ).run();
      if (meta?.changes > 0) totalNew++;
    }

    // Stop if we've hit the watermark or the page only contains pre-war attacks or no more pages
    if (hitWatermark || allOlderThanWar) { reachedBoundary = true; break; }

    // Follow the prev link for the next (older) page
    const prevUrl = data._metadata?.links?.prev;
    if (!prevUrl) { reachedBoundary = true; break; } // no more pages == naturally reached the end

    // Extract `to` timestamp from the prev URL for the next fetch
    nextUrl = `${TORN_API_BASE}/faction/attacks?limit=100&sort=DESC&comment=OccHub` +
              `&to=${new URL(prevUrl).searchParams.get('to')}`;
  }

  // Only advance the watermark once we've confirmed a gapless connection back to
  // lastAttackId (or the war start / end of history). If MAX_PAGES was exhausted
  // mid-run, advancing anyway would permanently skip the unfetched middle section —
  // instead leave the watermark where it was so the next poll retries and expands
  // further back until it reconnects (INSERT OR IGNORE makes re-fetching safe).
  // Persists safeMaxId (buffered), not maxId (bleeding edge) — see comment above.
  if (reachedBoundary && safeMaxId > lastAttackId) {
    await env.DB.prepare(
      `UPDATE ranked_wars SET last_attack_fetched=?, last_checked_at=CURRENT_TIMESTAMP WHERE id=?`
    ).bind(safeMaxId, warId).run();
  } else if (!reachedBoundary) {
    console.warn(`fetchAndStoreAttacks: war ${warId} — hit MAX_PAGES (${MAX_PAGES}) before reconnecting to watermark; will retry next poll`);
    await logWarn(env, {
      category: 'war_cron', event: 'war_attack_fetch_truncated',
      message: `War ${warId}: attack fetch truncated at ${MAX_PAGES} pages — watermark not advanced, will retry`,
      meta: { warId, factionId, lastAttackId, maxIdSeen: maxId },
    }).catch(() => {});
  }
  if (totalNew > 0) console.log(`fetchAndStoreAttacks: war ${warId} — ${totalNew} new attacks (maxId=${maxId}, safeMaxId=${safeMaxId}, reachedBoundary=${reachedBoundary})`);
  return totalNew;
}

// ── GET /api/leadership/wars?faction_id=X ────────────────────────────────────

export async function getWars(request, env) {
  try {
    const url       = new URL(request.url);
    const factionId = parseInt(url.searchParams.get('faction_id'), 10);
    if (!factionId || !FACTION_IDS.includes(factionId)) {
      return errorResponse('Invalid or missing faction_id', 400);
    }
    const { results } = await env.DB.prepare(
      `SELECT * FROM ranked_wars WHERE faction_id=? ORDER BY COALESCE(scheduled_start, 0) DESC LIMIT 5`
    ).bind(factionId).all();
    return jsonResponse({ wars: results || [] });
  } catch (err) {
    console.error('getWars error:', err);
    return errorResponse('Failed to fetch wars', 500);
  }
}

// ── GET /api/leadership/wars/archive — full war history for a faction (same
// ordering as getWars, no LIMIT), lightweight fields only — used to populate
// the "browse other past wars" dropdown below the most-recent-5 view. Full
// detail for a selected war is fetched on demand via getWarDetails.
export async function getWarsArchive(request, env) {
  try {
    const url       = new URL(request.url);
    const factionId = parseInt(url.searchParams.get('faction_id'), 10);
    if (!factionId || !FACTION_IDS.includes(factionId)) {
      return errorResponse('Invalid or missing faction_id', 400);
    }
    const { results } = await env.DB.prepare(
      `SELECT id, opponent_faction_name, opponent_faction_id, status, result,
              started_at, ended_at, scheduled_start, is_paid
       FROM ranked_wars WHERE faction_id=? ORDER BY COALESCE(scheduled_start, 0) DESC`
    ).bind(factionId).all();
    return jsonResponse({ wars: results || [] });
  } catch (err) {
    console.error('getWarsArchive error:', err);
    return errorResponse('Failed to fetch war archive', 500);
  }
}

// ── GET /api/leadership/war/:id ───────────────────────────────────────────────
// Falls back to summary_json when raw attack rows have been purged.

// Everyone in the faction for this war, for the payout list (incl. members who
// never attacked). Prefers the war-start roster captured in war_warning_checks;
// falls back to the faction's current active members if that was never captured.
async function getWarRoster(env, warId, factionId) {
  const { results: checked } = await env.DB.prepare(
    `SELECT torn_user_id, username FROM war_warning_checks WHERE ranked_war_id=?`
  ).bind(warId).all();
  if (checked?.length) return checked;
  if (!factionId) return [];
  const { results: current } = await env.DB.prepare(
    `SELECT torn_user_id, username FROM faction_members WHERE faction_id=? AND is_active=1`
  ).bind(factionId).all();
  return current || [];
}

export async function getWarDetails(request, env) {
  try {
    const match = request.url.match(/\/war\/(\d+)(?:$|\?|\/)/);
    const warId = match ? parseInt(match[1], 10) : null;
    if (!warId) return errorResponse('Invalid war ID', 400);

    const war = await env.DB.prepare(
      `SELECT rw.*, u.username AS payout_processed_by_username
       FROM ranked_wars rw
       LEFT JOIN users u ON u.id = rw.payout_processed_by
       WHERE rw.id=?`
    ).bind(warId).first();
    if (!war) return errorResponse('War not found', 404);

    const roster = await getWarRoster(env, warId, war.faction_id);

    // Once leadership has applied Verify Data, summary_json is authoritative —
    // skip live recomputation from war_attacks even if raw rows still exist
    // (they always do pre-payout, which is exactly when Verify gets used).
    if (!war.verified_override) {
      // Check whether raw attack rows exist
      const attackCount = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM war_attacks WHERE ranked_war_id=?`
      ).bind(warId).first();

      if ((attackCount?.n ?? 0) > 0) {
        // Live data from war_attacks
        const { attackerStats, defendStats, totals, scoreCapInfo } = await buildMemberStats(env, warId);
        return jsonResponse({ war, summary: totals, attackerStats, defendStats, fromSummary: false, scoreCapInfo, roster });
      }
    }

    // Archived / verified data from summary_json
    if (war.summary_json) {
      const archived = JSON.parse(war.summary_json);
      let archivedAttackerStats = archived.attackerStats || [];
      // summary_json saved before bonus_count existed has no such field —
      // backfill it from raw war_attacks (still present pre-payout) rather
      // than silently treating every member's bonus attacks as zero.
      if (archivedAttackerStats.length && archivedAttackerStats.every(r => r.bonus_count === undefined)) {
        const { results: bonusRows } = await env.DB.prepare(
          `SELECT attacker_id, COUNT(*) AS bonus_count
           FROM war_attacks
           WHERE ranked_war_id=? AND attacker_id>0 AND attack_type='war_attack'
             AND chain_count IN (10,25,50,100,250,500,1000,2500,5000,10000,25000,50000,100000)
           GROUP BY attacker_id`
        ).bind(warId).all();
        const bonusCountMap = {};
        for (const r of bonusRows || []) bonusCountMap[r.attacker_id] = r.bonus_count;
        archivedAttackerStats = archivedAttackerStats.map(r => ({ ...r, bonus_count: bonusCountMap[r.attacker_id] ?? 0 }));
      }
      return jsonResponse({ war, summary: archived.totals || {}, attackerStats: archivedAttackerStats, defendStats: archived.defendStats || [], fromSummary: true, roster });
    }

    return jsonResponse({ war, summary: {}, attackerStats: [], defendStats: [], fromSummary: false, roster });
  } catch (err) {
    console.error('getWarDetails error:', err);
    return errorResponse('Failed to fetch war details', 500);
  }
}

// ── GET /api/leadership/war/:id/armory ───────────────────────────────────────

export async function getWarArmory(request, env) {
  try {
    const match = request.url.match(/\/war\/(\d+)\/armory/);
    const warId = match ? parseInt(match[1], 10) : null;
    if (!warId) return errorResponse('Invalid war ID', 400);

    const { results } = await env.DB.prepare(
      `SELECT
         a.torn_user_id, a.username, a.item_name,
         COUNT(*) AS count,
         COUNT(CASE WHEN w.started_at IS NULL OR a.used_at < w.started_at THEN 1 END)      AS stacking_count,
         COUNT(CASE WHEN w.started_at IS NOT NULL AND a.used_at >= w.started_at THEN 1 END) AS war_count,
         MIN(a.used_at) AS first_used, MAX(a.used_at) AS last_used
       FROM war_armory_usage a
       JOIN ranked_wars w ON w.id = a.ranked_war_id
       WHERE a.ranked_war_id=? AND (a.action_type IS NULL OR a.action_type != 'loaned')
       GROUP BY a.torn_user_id, a.username, a.item_name
       ORDER BY a.torn_user_id, MAX(a.used_at) DESC`
    ).bind(warId).all();

    // Deposits (items given back) — armory_deposits is faction-wide, not
    // war-scoped, so we attribute rows to this war using the same window
    // trackActiveWars uses to fetch armoryAction news for it (scheduled_start
    // - 3 days through ended_at + POST_WAR_DEPOSIT_GRACE_SECONDS, or now if
    // still active). Bulk restocks are excluded (see BULK_DEPOSIT_THRESHOLD)
    // for any item, not just Xanax.
    const war = await env.DB.prepare(
      `SELECT faction_id, scheduled_start, started_at, ended_at FROM ranked_wars WHERE id=?`
    ).bind(warId).first();

    let depositResults = [];
    if (war?.faction_id) {
      const fromTs = war.scheduled_start ? war.scheduled_start - 3 * 86400 : war.started_at;
      const toTs   = war.ended_at ? war.ended_at + POST_WAR_DEPOSIT_GRACE_SECONDS : Math.floor(Date.now() / 1000);
      if (fromTs) {
        const { results: deposits } = await env.DB.prepare(
          `SELECT torn_user_id, username, item_name, SUM(quantity) AS count, MIN(deposited_at) AS first_used, MAX(deposited_at) AS last_used
           FROM armory_deposits
           WHERE faction_id=? AND deposited_at >= ? AND deposited_at <= ?
             AND quantity < ?
           GROUP BY torn_user_id, username, item_name
           ORDER BY torn_user_id, MAX(deposited_at) DESC`
        ).bind(war.faction_id, fromTs, toTs, BULK_DEPOSIT_THRESHOLD).all();
        depositResults = deposits || [];
      }
    }

    return jsonResponse({ armory: results || [], deposits: depositResults });
  } catch (err) {
    console.error('getWarArmory error:', err);
    return errorResponse('Failed to fetch armory data', 500);
  }
}

// ── War Economics: faction's payout cut (profit) vs armory items consumed net
// of items deposited back (expense, can go negative — more given back than
// used nets as extra profit) vs a manual bounty-expense placeholder vs
// free-form "Other" expenses (comment + amount, war_other_expenses table) ──
// Once hits_saved, this is frozen into economics_json and never recomputed —
// item_prices_cache drifts every 6h, so a historic war's dollar figures must
// not silently change after the fact. Called both by the GET route below and
// by saveWarHits (which computes it live one last time, then freezes it).
// EXCEPTION: "Other" expenses can still be added/removed after the freeze —
// addWarOtherExpense/deleteWarOtherExpense patch the frozen economics_json's
// other_expense/net_profit fields directly rather than triggering a full
// recompute, so a later Other-expense edit can't accidentally pull in
// drifted armory/item prices for an already-finalised war.

export async function computeWarEconomics(env, warId) {
  const war = await env.DB.prepare(
    `SELECT payout_json, hits_saved, economics_json, faction_id, scheduled_start, started_at, ended_at
     FROM ranked_wars WHERE id=?`
  ).bind(warId).first();
  if (!war) return null;

  if (war.hits_saved && war.economics_json) {
    return JSON.parse(war.economics_json);
  }

  const settings       = war.payout_json ? (JSON.parse(war.payout_json).settings || {}) : {};
  const totalAmount    = parseFloat(settings.totalAmount) || 0;
  const factionSharePct = settings.factionShare ?? 10;
  // retainedAmount: member pay that was never paid out and so stays with the
  // faction (excluded members' even-split shares when not redistributed, plus
  // per-member rounding remainders). Computed by the payout calculator.
  // faction_profit stays the TOTAL (cut + retained) so net_profit math is unchanged.
  const shareProfit    = Math.round(totalAmount * factionSharePct / 100 * 100) / 100;
  const retainedProfit = Math.round((parseFloat(settings.retainedAmount) || 0) * 100) / 100;
  const factionProfit  = Math.round((shareProfit + retainedProfit) * 100) / 100;

  // Real bounty spend assigned to this war (see bountyController.js) — replaces
  // the earlier manual placeholder now that actual bounty tracking exists.
  const { results: bountyRows } = await env.DB.prepare(
    `SELECT target_username, SUM(bounty_count) AS count, SUM(total_cost) AS total_cost
     FROM bounties WHERE ranked_war_id=?
     GROUP BY target_username
     ORDER BY total_cost DESC`
  ).bind(warId).all();
  const bountyBreakdown = bountyRows || [];
  const bountyExpense = Math.round(bountyBreakdown.reduce((s, r) => s + r.total_cost, 0) * 100) / 100;

  const { results: usedRows } = await env.DB.prepare(
    `SELECT item_name, COUNT(*) AS used_qty
     FROM war_armory_usage
     WHERE ranked_war_id=? AND (action_type IS NULL OR action_type != 'loaned')
     GROUP BY item_name`
  ).bind(warId).all();

  // Same war-attribution window as getWarArmory — armory_deposits is faction-
  // wide, not war-scoped, so we bound it ourselves.
  const fromTs = war.scheduled_start ? war.scheduled_start - 3 * 86400 : war.started_at;
  const toTs   = war.ended_at ? war.ended_at + POST_WAR_DEPOSIT_GRACE_SECONDS : Math.floor(Date.now() / 1000);
  let depositedRows = [];
  if (war.faction_id && fromTs) {
    const { results } = await env.DB.prepare(
      `SELECT item_name, SUM(quantity) AS deposited_qty
       FROM armory_deposits
       WHERE faction_id=? AND deposited_at >= ? AND deposited_at <= ? AND quantity < ?
       GROUP BY item_name`
    ).bind(war.faction_id, fromTs, toTs, BULK_DEPOSIT_THRESHOLD).all();
    depositedRows = results || [];
  }

  const byItem = {};
  for (const r of usedRows || [])      { (byItem[r.item_name] ??= { used_qty: 0, deposited_qty: 0 }).used_qty      = r.used_qty; }
  for (const r of depositedRows)       { (byItem[r.item_name] ??= { used_qty: 0, deposited_qty: 0 }).deposited_qty = r.deposited_qty; }

  const itemNames = Object.keys(byItem);
  const priceMap = {};
  if (itemNames.length) {
    const placeholders = itemNames.map(() => '?').join(',');
    const { results: priceRows } = await env.DB.prepare(
      `SELECT name, effective_price FROM item_prices_cache WHERE name IN (${placeholders})`
    ).bind(...itemNames).all();
    for (const p of priceRows || []) priceMap[p.name] = p.effective_price;
  }

  const armoryBreakdown = itemNames.map(name => {
    const { used_qty, deposited_qty } = byItem[name];
    const unitPrice = priceMap[name] ?? 0;
    const netQty = used_qty - deposited_qty;
    return { item_name: name, used_qty, deposited_qty, net_qty: netQty, unit_price: unitPrice, value: Math.round(netQty * unitPrice * 100) / 100 };
  }).sort((a, b) => b.value - a.value);

  const armoryExpense = Math.round(armoryBreakdown.reduce((s, r) => s + r.value, 0) * 100) / 100;

  const { results: otherRows } = await env.DB.prepare(
    `SELECT id, amount, comment, created_by_username, created_at FROM war_other_expenses WHERE ranked_war_id=? ORDER BY created_at DESC`
  ).bind(warId).all();
  const otherBreakdown = otherRows || [];
  const otherExpense = Math.round(otherBreakdown.reduce((s, r) => s + (r.amount || 0), 0) * 100) / 100;

  const netProfit = Math.round((factionProfit - armoryExpense - bountyExpense - otherExpense) * 100) / 100;

  return {
    faction_profit: factionProfit,
    share_profit: shareProfit,
    retained_profit: retainedProfit,
    armory_expense: armoryExpense,
    armory_breakdown: armoryBreakdown,
    bounty_expense: bountyExpense,
    bounty_breakdown: bountyBreakdown,
    other_expense: otherExpense,
    other_breakdown: otherBreakdown,
    net_profit: netProfit,
    computed_at: Math.floor(Date.now() / 1000),
  };
}

// ── War other expenses (comment + amount, feeds War Economics' net_profit) ──

// GET /api/leadership/war/:id/other-expenses
export async function getWarOtherExpenses(request, env) {
  try {
    const match = request.url.match(/\/war\/(\d+)\/other-expenses/);
    const warId = match ? parseInt(match[1], 10) : null;
    if (!warId) return errorResponse('Invalid war ID', 400);

    const { results } = await env.DB.prepare(
      `SELECT id, amount, comment, created_by_username, created_at FROM war_other_expenses WHERE ranked_war_id=? ORDER BY created_at DESC`
    ).bind(warId).all();
    return jsonResponse({ expenses: results || [] });
  } catch (err) {
    console.error('getWarOtherExpenses error:', err);
    return errorResponse('Failed to fetch war expenses', 500);
  }
}

// If a war's economics were already frozen (hits_saved), patch just the
// other_expense/other_breakdown/net_profit fields in the stored economics_json
// rather than fully recomputing — a full recompute would also refresh
// armory_expense against today's (drifted) item_prices_cache, which is
// exactly what freezing on payout was meant to prevent.
async function patchFrozenEconomicsForOtherExpenses(env, warId) {
  const war = await env.DB.prepare(
    `SELECT hits_saved, economics_json FROM ranked_wars WHERE id=?`
  ).bind(warId).first();
  if (!war?.hits_saved || !war.economics_json) return;

  const economics = JSON.parse(war.economics_json);
  const { results: otherRows } = await env.DB.prepare(
    `SELECT id, amount, comment, created_by_username, created_at FROM war_other_expenses WHERE ranked_war_id=? ORDER BY created_at DESC`
  ).bind(warId).all();
  const otherBreakdown = otherRows || [];
  const otherExpense = Math.round(otherBreakdown.reduce((s, r) => s + (r.amount || 0), 0) * 100) / 100;

  economics.other_expense = otherExpense;
  economics.other_breakdown = otherBreakdown;
  economics.net_profit = Math.round(
    (economics.faction_profit - economics.armory_expense - economics.bounty_expense - otherExpense) * 100
  ) / 100;

  await env.DB.prepare(`UPDATE ranked_wars SET economics_json=? WHERE id=?`)
    .bind(JSON.stringify(economics), warId).run();
}

// POST /api/leadership/war/:id/other-expenses
// Body: { amount, comment }
export async function addWarOtherExpense(request, env, user) {
  try {
    const match = request.url.match(/\/war\/(\d+)\/other-expenses/);
    const warId = match ? parseInt(match[1], 10) : null;
    if (!warId) return errorResponse('Invalid war ID', 400);

    const { amount, comment } = await request.json();
    const parsedAmount = parseFloat(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount === 0) return errorResponse('amount must be a non-zero number', 400);
    if (!comment || !comment.trim()) return errorResponse('comment is required', 400);

    const war = await env.DB.prepare(`SELECT faction_id FROM ranked_wars WHERE id=?`).bind(warId).first();
    if (!war) return errorResponse('War not found', 404);

    const now = Math.floor(Date.now() / 1000);
    const { meta } = await env.DB.prepare(`
      INSERT INTO war_other_expenses (ranked_war_id, faction_id, amount, comment, created_by, created_by_username, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(warId, war.faction_id, parsedAmount, comment.trim(), user.tornUserId, user.username, now).run();

    await patchFrozenEconomicsForOtherExpenses(env, warId);

    return jsonResponse({ message: 'Expense added', id: meta.last_row_id });
  } catch (err) {
    console.error('addWarOtherExpense error:', err);
    return errorResponse('Failed to add war expense', 500);
  }
}

// DELETE /api/leadership/war/other-expenses/:id
export async function deleteWarOtherExpense(request, env) {
  try {
    const id = parseInt(new URL(request.url).pathname.split('/').pop(), 10);
    if (!id) return errorResponse('Invalid expense ID', 400);

    const row = await env.DB.prepare(`SELECT ranked_war_id FROM war_other_expenses WHERE id=?`).bind(id).first();
    if (!row) return errorResponse('Expense not found', 404);

    await env.DB.prepare(`DELETE FROM war_other_expenses WHERE id=?`).bind(id).run();
    await patchFrozenEconomicsForOtherExpenses(env, row.ranked_war_id);

    return jsonResponse({ message: 'Expense deleted' });
  } catch (err) {
    console.error('deleteWarOtherExpense error:', err);
    return errorResponse('Failed to delete war expense', 500);
  }
}

// ── GET /api/leadership/war/:id/economics ────────────────────────────────────

export async function getWarEconomics(request, env) {
  try {
    const match = request.url.match(/\/war\/(\d+)\/economics/);
    const warId = match ? parseInt(match[1], 10) : null;
    if (!warId) return errorResponse('Invalid war ID', 400);

    const economics = await computeWarEconomics(env, warId);
    if (!economics) return errorResponse('War not found', 404);
    return jsonResponse(economics);
  } catch (err) {
    console.error('getWarEconomics error:', err);
    return errorResponse('Failed to compute war economics', 500);
  }
}

// ── GET /api/wars/summary  (public — for home page) ──────────────────────────

export async function getWarsSummary(request, env) {
  try {
    const summary = {};
    for (const factionId of FACTION_IDS) {
      const { results } = await env.DB.prepare(
        `SELECT id, faction_id, opponent_faction_id, opponent_faction_name,
                status, scheduled_start, started_at, ended_at, result, rank_change, bonus_respect, rewards_json,
                our_score, opponent_score, target, our_chain, opponent_chain, last_checked_at
         FROM ranked_wars WHERE faction_id=? ORDER BY COALESCE(scheduled_start, 0) DESC LIMIT 5`
      ).bind(factionId).all();
      summary[factionId] = results || [];
    }
    return jsonResponse({ summary });
  } catch (err) {
    console.error('getWarsSummary error:', err);
    return errorResponse('Failed to fetch wars summary', 500);
  }
}

// ── GET /api/leadership/war-stats ────────────────────────────────────────────
// All-time/global per-member war stats, one row per (member, war) they saved
// hits for — permanent record, unaffected by war_attacks getting purged.
// Frontend aggregates/sorts client-side so any column can be a leaderboard.
// Filters: faction_id (optional, all factions if omitted), year+month (optional
// single calendar month, filtered on the war's started_at — same convention as
// the armory deposit log's month mode).

export async function getWarStats(request, env) {
  try {
    const url       = new URL(request.url);
    const factionId = url.searchParams.get('faction_id');
    const year      = url.searchParams.get('year');
    const month     = url.searchParams.get('month');

    const clauses = [];
    const params  = [];
    if (factionId) { clauses.push('wh.faction_id = ?'); params.push(parseInt(factionId, 10)); }
    if (year && month) {
      const y = parseInt(year, 10);
      const m = parseInt(month, 10);
      const monthStartTs = Math.floor(Date.UTC(y, m - 1, 1) / 1000);
      const monthEndTs   = Math.floor(Date.UTC(y, m, 1) / 1000) - 1;
      clauses.push('rw.started_at >= ? AND rw.started_at <= ?');
      params.push(monthStartTs, monthEndTs);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

    const { results } = await env.DB.prepare(
      `SELECT wh.ranked_war_id, wh.faction_id, wh.torn_user_id, wh.username,
              wh.war_hits, wh.war_attempts, wh.war_losses, wh.outside_hits, wh.assists,
              wh.respect_gained, wh.respect_lost, wh.defends_won, wh.defends_lost,
              wh.avg_fair_fight, wh.payout_amount, wh.units,
              rw.opponent_faction_name, rw.started_at, rw.ended_at, rw.result, rw.is_manual
       FROM war_hits wh
       JOIN ranked_wars rw ON rw.id = wh.ranked_war_id
       ${where}
       ORDER BY rw.started_at DESC`
    ).bind(...params).all();

    return jsonResponse({ rows: results || [] });
  } catch (err) {
    console.error('getWarStats error:', err);
    return errorResponse('Failed to fetch war stats', 500);
  }
}

// ── GET /api/leadership/war/:id/payout ───────────────────────────────────────

export async function getWarPayout(request, env) {
  try {
    const id = parseInt(request.url.match(/\/war\/(\d+)\/payout/)?.[1], 10);
    if (!id) return errorResponse('Invalid war id', 400);
    const war = await env.DB.prepare(`SELECT payout_json, is_paid FROM ranked_wars WHERE id=?`).bind(id).first();
    if (!war) return errorResponse('War not found', 404);
    return jsonResponse({ payout: war.payout_json ? JSON.parse(war.payout_json) : null, is_paid: !!war.is_paid });
  } catch (err) {
    console.error('getWarPayout error:', err);
    return errorResponse('Failed to fetch payout', 500);
  }
}

// ── POST /api/leadership/war/:id/score-cap ───────────────────────────────────
// Sets/clears the termed-war score target. body: { score_cap: number|null }

export async function setWarScoreCap(request, env) {
  try {
    const id = parseInt(request.url.match(/\/war\/(\d+)\/score-cap/)?.[1], 10);
    if (!id) return errorResponse('Invalid war id', 400);
    const { score_cap } = await request.json();
    const value = (score_cap === null || score_cap === undefined || score_cap === '') ? null : parseInt(score_cap, 10);
    if (value != null && (!Number.isFinite(value) || value <= 0)) {
      return errorResponse('score_cap must be a positive number, or null to clear it', 400);
    }
    await env.DB.prepare(`UPDATE ranked_wars SET score_cap=? WHERE id=?`).bind(value, id).run();
    return jsonResponse({ ok: true, score_cap: value });
  } catch (err) {
    console.error('setWarScoreCap error:', err);
    return errorResponse('Failed to set score cap', 500);
  }
}

// ── POST /api/leadership/war/:id/payout ──────────────────────────────────────

export async function saveWarPayout(request, env) {
  try {
    const id = parseInt(request.url.match(/\/war\/(\d+)\/payout/)?.[1], 10);
    if (!id) return errorResponse('Invalid war id', 400);
    const body = await request.json();
    const { payout, is_paid } = body;
    await env.DB.prepare(
      `UPDATE ranked_wars SET payout_json=?, is_paid=?, last_checked_at=CURRENT_TIMESTAMP WHERE id=?`
    ).bind(JSON.stringify(payout), is_paid ? 1 : 0, id).run();
    return jsonResponse({ ok: true });
  } catch (err) {
    console.error('saveWarPayout error:', err);
    return errorResponse('Failed to save payout', 500);
  }
}

// ── POST /api/leadership/war/:id/save-hits ───────────────────────────────────
// Writes permanent war_hits records for ranking. Requires is_paid=1 on the war.
// Protected by hits_saved flag to prevent double-saves.

export async function saveWarHits(request, env, user) {
  try {
    const id = parseInt(request.url.match(/\/war\/(\d+)\/save-hits/)?.[1], 10);
    if (!id) return errorResponse('Invalid war id', 400);

    const war = await env.DB.prepare(`SELECT faction_id, is_paid, hits_saved, verified_override FROM ranked_wars WHERE id=?`).bind(id).first();
    if (!war) return errorResponse('War not found', 404);
    if (!war.is_paid) return errorResponse('War must be fully paid before saving to rankings', 400);
    if (war.hits_saved) return errorResponse('Hits already saved to rankings for this war', 409);

    const body = await request.json();
    const { members } = body;
    if (!Array.isArray(members) || !members.length) return errorResponse('members array required', 400);

    let saved = 0;
    for (const m of members) {
      if (!m.torn_user_id) continue;
      await env.DB.prepare(
        `INSERT INTO war_hits
           (ranked_war_id, faction_id, torn_user_id, username, war_hits, outside_hits, assists, respect_gained, payout_amount, units, rank_hits, saved_by,
            respect_lost, war_attempts, war_losses, defends_won, defends_lost, avg_fair_fight)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(ranked_war_id, torn_user_id) DO UPDATE SET
           username=excluded.username, war_hits=excluded.war_hits,
           outside_hits=excluded.outside_hits, assists=excluded.assists,
           respect_gained=excluded.respect_gained, payout_amount=excluded.payout_amount,
           units=excluded.units, rank_hits=excluded.rank_hits, saved_by=excluded.saved_by, saved_at=CURRENT_TIMESTAMP,
           respect_lost=excluded.respect_lost, war_attempts=excluded.war_attempts,
           war_losses=excluded.war_losses, defends_won=excluded.defends_won,
           defends_lost=excluded.defends_lost, avg_fair_fight=excluded.avg_fair_fight`
      ).bind(
        id, war.faction_id, m.torn_user_id, m.username ?? null,
        m.war_hits ?? 0, m.outside_hits ?? 0, m.assists ?? 0,
        m.respect_gained ?? 0, m.payout_amount ?? 0, m.units ?? 0,
        // rank_hits: the member's actual attack count, capped only by an
        // attack cap if one was set — never by respect. Falls back to
        // war_hits (uncapped) if the frontend didn't send one.
        m.rank_hits ?? (m.war_hits ?? 0),
        user.userId,
        m.respect_lost ?? 0, m.war_attempts ?? (m.war_hits ?? 0), m.war_losses ?? 0,
        m.defends_won ?? 0, m.defends_lost ?? 0, m.avg_fair_fight ?? 0
      ).run();

      // Ensure member is in faction_members (add if unknown)
      if (m.username) {
        await env.DB.prepare(
          `INSERT OR IGNORE INTO faction_members
             (torn_user_id, username, faction_id, is_active, joined_at, last_updated_at)
           VALUES (?, ?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
        ).bind(m.torn_user_id, m.username, war.faction_id).run();
      }

      saved++;
    }

    // Freeze the profit/expense snapshot now, one last time on the live path
    // (hits_saved isn't set yet) — item_prices_cache drifts every 6h, so this
    // war's dollar figures must not keep changing after payout is finalised.
    const economics = await computeWarEconomics(env, id);

    await env.DB.prepare(
      `UPDATE ranked_wars SET hits_saved=1, payout_verified=?, payout_processed_by=?, payout_processed_at=CURRENT_TIMESTAMP, economics_json=? WHERE id=?`
    ).bind(war.verified_override ? 1 : 0, user.userId, economics ? JSON.stringify(economics) : null, id).run();
    // Raw attack rows are no longer needed once payout is finalised and hits are in rankings
    await env.DB.prepare(`DELETE FROM war_attacks WHERE ranked_war_id=?`).bind(id).run();
    return jsonResponse({ saved, message: `${saved} member war records saved to rankings` });
  } catch (err) {
    console.error('saveWarHits error:', err);
    return errorResponse('Failed to save war hits', 500);
  }
}

// ── POST /api/leadership/wars/manual ─────────────────────────────────────────
// Creates a manual war entry (for historic data) + saves war_hits.
// Accepts: { faction_id, started_at, opponent_name, members: [{torn_user_id, username, war_hits}] }

export async function createManualWar(request, env, user) {
  try {
    const body = await request.json();
    const { faction_id, started_at, opponent_name, members } = body;

    if (!faction_id || !FACTION_IDS.includes(faction_id)) return errorResponse('Invalid faction_id', 400);
    if (!started_at) return errorResponse('started_at (unix timestamp) required', 400);
    if (!Array.isArray(members) || !members.length) return errorResponse('members array required', 400);

    // Create the ranked_wars entry
    const result = await env.DB.prepare(
      `INSERT INTO ranked_wars
         (faction_id, opponent_faction_id, opponent_faction_name, status, started_at,
          is_manual, hits_saved, is_paid, last_checked_at)
       VALUES (?, 0, ?, 'manual', ?, 1, 1, 1, CURRENT_TIMESTAMP)`
    ).bind(faction_id, opponent_name || 'Manual Entry', started_at).run();

    const warId = result.meta?.last_row_id;
    if (!warId) return errorResponse('Failed to create war entry', 500);

    // Build all insert statements first, then execute in batches of 100.
    // This replaces N sequential awaits with a handful of batch calls,
    // reducing 800 round trips to ~8 and keeping well within Worker CPU limits.
    const warHitsStmts    = [];
    const factionMemberStmts = [];
    let saved = 0;

    for (const m of members) {
      if (!((m.war_hits ?? 0) > 0)) continue;

      let tornId   = m.torn_user_id ? parseInt(m.torn_user_id, 10) : null;
      let username = m.username ?? null;

      // Username-only lookup still requires a DB read — keep sequential but these are rare
      if (!tornId && username) {
        const found = await env.DB.prepare(
          `SELECT torn_user_id FROM faction_members WHERE username=? AND faction_id=? LIMIT 1`
        ).bind(username, faction_id).first();
        if (found) tornId = found.torn_user_id;
      }
      if (!tornId) continue;

      warHitsStmts.push(
        env.DB.prepare(
          `INSERT INTO war_hits
             (ranked_war_id, faction_id, torn_user_id, username, war_hits, outside_hits, assists, respect_gained, payout_amount, units, rank_hits, saved_by, war_attempts)
           VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?, ?)
           ON CONFLICT(ranked_war_id, torn_user_id) DO UPDATE SET
             username=excluded.username, war_hits=excluded.war_hits, units=excluded.units, rank_hits=excluded.rank_hits,
             saved_by=excluded.saved_by, saved_at=CURRENT_TIMESTAMP, war_attempts=excluded.war_attempts`
        ).bind(warId, faction_id, tornId, username, m.war_hits, m.war_hits, m.war_hits, user.userId, m.war_hits)
      );

      if (username) {
        factionMemberStmts.push(
          env.DB.prepare(
            `INSERT OR IGNORE INTO faction_members
               (torn_user_id, username, faction_id, is_active, joined_at, last_updated_at)
             VALUES (?, ?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
          ).bind(tornId, username, faction_id)
        );
      }

      saved++;
    }

    // Execute war_hits inserts in batches of 100
    for (let i = 0; i < warHitsStmts.length; i += 100) {
      await env.DB.batch(warHitsStmts.slice(i, i + 100));
    }

    // Execute faction_members inserts in batches of 100
    for (let i = 0; i < factionMemberStmts.length; i += 100) {
      await env.DB.batch(factionMemberStmts.slice(i, i + 100));
    }

    return jsonResponse({ warId, saved, message: `Manual war entry created with ${saved} member records` });
  } catch (err) {
    console.error('createManualWar error:', err);
    return errorResponse('Failed to create manual war entry', 500);
  }
}

// ── GET /api/leadership/war/:id/attacks ──────────────────────────────────────
// Returns raw war_attacks rows for debugging column counts.

export async function getWarAttackLog(request, env) {
  try {
    const match = request.url.match(/\/war\/(\d+)\/attacks/);
    const warId = match ? parseInt(match[1], 10) : null;
    if (!warId) return errorResponse('Invalid war ID', 400);

    const war = await env.DB.prepare(
      `SELECT started_at, ended_at, scheduled_start, opponent_faction_name FROM ranked_wars WHERE id=?`
    ).bind(warId).first();
    if (!war) return errorResponse('War not found', 404);

    const { results: attacks } = await env.DB.prepare(
      `SELECT torn_attack_id, attacker_id, attacker_name, defender_id, defender_name,
              attack_type, result, is_interrupted, respect_gain, respect_loss,
              fair_fight, chain_count, started_at
       FROM war_attacks WHERE ranked_war_id=?
       ORDER BY started_at ASC`
    ).bind(warId).all();

    return jsonResponse({ war, attacks: attacks || [] });
  } catch (err) {
    console.error('getWarAttackLog error:', err);
    return errorResponse('Failed to fetch attack log', 500);
  }
}

// ── Verify: rotate across a key pool for one paginated request ────────────────
// Torn rate-limits per API key ("Torn API error: Too many requests" — a 200
// response with an error body, not an HTTP 429), so hundreds of sequential
// pages on one key trip it well before any real per-faction ceiling. Each
// page starts at a different key (offset by page number) so load is spread
// preemptively; on a rate-limit hit specifically, it also tries the other
// keys in the pool before giving up on the page entirely.
async function fetchPageRotating(url, keyPool, page, usedKeys) {
  let lastErr = null;
  for (let attempt = 0; attempt < keyPool.length; attempt++) {
    const keyObj = keyPool[(page + attempt) % keyPool.length];
    try {
      const data = await fetchWithRetry(url, { Authorization: `ApiKey ${keyObj.key}` });
      usedKeys.set(keyObj.tornUserId, keyObj.username);
      return { data, keyUsed: keyObj.username };
    } catch (e) {
      lastErr = e;
      if (!/too many requests/i.test(e.message)) throw e; // non-rate-limit error: no point trying other keys
    }
  }
  throw lastErr;
}

// ── Verify: fetch all attacks in a timestamp range from Torn API ──────────────

async function fetchAttacksInRange(keyPool, factionId, opponentFactionId, startAt, endAt) {
  const seen      = new Set();
  const collected = [];
  const usedKeys  = new Map(); // tornUserId -> username, keys actually exercised
  // Visibility into what was actually scanned vs. what made it into the
  // returned stats — rawFirst/rawLast track every attack examined (including
  // ones discarded as non-war-relevant), collectedFirst/collectedLast track
  // only the ones that ended up counted.
  let rawFirst = null, rawLast = null, rawCount = 0;
  let collectedFirst = null, collectedLast = null;
  // `to=endAt` turned out not to actually bound the query server-side (confirmed
  // live: this kept paginating for the full 300 pages well past the war's end).
  // MAX_PAGES is now just a hard safety ceiling — the real stop conditions are
  // the ASC-order check and the non-advancing-cursor check inside the loop below.
  const MAX_PAGES = 300;
  // Per-page trace — proves or disproves whether the cursor is actually
  // advancing each page (fromUsed should differ page to page; newCount should
  // stay > 0 until the natural end; if fromUsed repeats or newCount flatlines
  // to 0 for many consecutive pages, the "next" cursor isn't progressing).
  const pageTrace = [];

  let nextUrl = `${TORN_API_BASE}/faction/attacks?limit=100&sort=ASC&from=${startAt}&to=${endAt}&comment=OccHub`;
  let truncated = true; // stays true unless we observe a natural end-of-data condition below
  let error = null; // set only if a page fetch throws — distinguishes "gave up early" from a true page-limit hit
  let pagesFetched = 0;
  let fromUsed = startAt;
  // Torn's own forward cursor isn't fully trustworthy — confirmed live that it
  // can go stuck (repeat the same `from` forever) exactly where more real data
  // may still exist, not just at the genuine end. Rather than treat a stuck/
  // non-progressing cursor as proof we're done, fall back to a `from` we
  // reconstruct ourselves (last raw timestamp seen + 1) and keep trying, up to
  // a small cap — bounded because rawLast only advances on genuine new data,
  // so a truly-finished window will exhaust the cap within a handful of pages
  // instead of silently truncating.
  // 2 retries (3 total stalled pages incl. the one that first revealed the
  // stall) is the expected, normal cost of confirming genuine end-of-data —
  // the frontend treats that baseline as routine and only flags an excess.
  let stuckRecoveries = 0;
  const MAX_STUCK_RECOVERIES = 2;

  for (let page = 0; page < MAX_PAGES; page++) {
    let data, keyUsed;
    try {
      ({ data, keyUsed } = await fetchPageRotating(nextUrl, keyPool, page, usedKeys));
    } catch (e) {
      console.error(`fetchAttacksInRange p${page}: ${e.message}`);
      error = { message: e.message, page };
      break;
    }
    pagesFetched++;

    const attacks = data.attacks || [];
    const seenBefore = seen.size;
    // Sorted ASC by Torn — the first attack past endAt proves everything after
    // it (this page and all future pages) is also past endAt, since `to` isn't
    // actually trimming the query. Stop here instead of paging to MAX_PAGES.
    let pastEnd = false;
    for (const attack of attacks) {
      if (attack.started > endAt) { pastEnd = true; break; }
      if (seen.has(attack.id)) continue;
      seen.add(attack.id);
      rawCount++;
      if (rawFirst === null) rawFirst = attack.started;
      rawLast = attack.started;
      if (attack.started < startAt) continue;

      const attack_type = categoriseAttack(attack, factionId, opponentFactionId);
      if (attack_type) {
        collected.push({ ...attack, attack_type });
        if (collectedFirst === null) collectedFirst = attack.started;
        collectedLast = attack.started;
      }
    }

    const newCountThisPage = seen.size - seenBefore;
    const nextLink   = data._metadata?.links?.next;
    const cursorFrom = nextLink ? new URL(nextLink).searchParams.get('from') : null;
    pageTrace.push({
      page, itemCount: attacks.length, newCount: newCountThisPage,
      firstTs: attacks[0]?.started ?? null, lastTs: attacks[attacks.length - 1]?.started ?? null,
      fromUsed, nextFrom: cursorFrom, keyUsed,
    });

    if (pastEnd) { truncated = false; break; }

    // A truly empty page is the one unambiguous "nothing left" signal.
    if (!attacks.length) { truncated = false; break; }

    // Torn's cursor not moving (or moving but yielding nothing new — same
    // symptom) isn't proof there's no more data in range, just proof this
    // particular cursor value is unreliable here. Reconstruct `from` from the
    // last raw timestamp actually seen and keep going instead of stopping.
    const cursorStuck = !cursorFrom || cursorFrom === fromUsed || newCountThisPage === 0;
    if (cursorStuck) {
      if (rawLast === null || stuckRecoveries >= MAX_STUCK_RECOVERIES) { truncated = false; break; }
      stuckRecoveries++;
      fromUsed = String(rawLast + 1);
    } else {
      stuckRecoveries = 0;
      fromUsed = cursorFrom;
    }
    nextUrl = `${TORN_API_BASE}/faction/attacks?limit=100&sort=ASC&from=${fromUsed}&to=${endAt}&comment=OccHub`;
  }

  return {
    attacks: collected, truncated, error, pagesFetched, usedKeys,
    rawFirst, rawLast, rawCount, collectedFirst, collectedLast, pageTrace,
  };
}

// ── Verify: aggregate raw attack objects into member stats (mirrors buildMemberStats) ─

const CHAIN_BONUS_COUNTS = new Set([10,25,50,100,250,500,1000,2500,5000,10000,25000,50000,100000]);

function aggregateVerifiedAttacks(attacks, scoreCap = null) {
  // Same termed-war score cap as buildMemberStats, applied to the freshly
  // re-fetched Torn data instead of our stored war_attacks — excludes
  // war_attack entries past the moment cumulative respect first reached the
  // target, everything else (defends, outside hits, assists) is untouched.
  let workingAttacks = attacks;
  let scoreCapInfo = null;
  if (scoreCap) {
    const warAttackPairs = attacks
      .filter(a => a.attack_type === 'war_attack')
      .slice()
      .sort((a, b) => a.started - b.started)
      .map(a => ({ ts: a.started, respectGain: a.respect_gain ?? 0 }));
    const cutoffTs = computeScoreCapCutoffTs(warAttackPairs, scoreCap);
    if (cutoffTs != null) {
      const excludedRows = attacks.filter(a => a.attack_type === 'war_attack' && a.started > cutoffTs);
      workingAttacks = attacks.filter(a => !(a.attack_type === 'war_attack' && a.started > cutoffTs));
      scoreCapInfo = {
        score_cap: scoreCap, cutoff_ts: cutoffTs, reached: true,
        excluded_attacks: excludedRows.length,
        excluded_respect: excludedRows.reduce((s, a) => s + (a.respect_gain ?? 0), 0),
      };
    } else {
      scoreCapInfo = { score_cap: scoreCap, cutoff_ts: null, reached: false, excluded_attacks: 0, excluded_respect: 0 };
    }
  }
  attacks = workingAttacks;

  const aMap = {}; // attacker stats keyed by id
  const dMap = {}; // defender stats keyed by id

  const getA = (id, name) => {
    if (!aMap[id]) aMap[id] = {
      attacker_id: id, attacker_name: name,
      war_hits: 0, war_losses: 0, war_interrupted: 0,
      war_respect_gained: 0, avg_fair_fight: 0,
      outside_attacks: 0, assists: 0, friendly_hits: 0,
      bonus_respect: 0, bonus_count: 0, energy_used: 0,
      // Landed a real hit on the opposing faction, but didn't meet this
      // war's qualifying rule (Torn's own is_ranked_war flag) — not a loss,
      // not a normal war hit, and not an outside_attack (that's a third
      // faction, not the war opponent).
      unqualified_hits: 0, unqualified_respect: 0,
      _ff_sum: 0, _ff_count: 0,
    };
    return aMap[id];
  };

  const getD = (id, name) => {
    if (!dMap[id]) dMap[id] = {
      defender_id: id, defender_name: name,
      defends_won: 0, defends_lost: 0, defends_interrupted: 0,
      respect_lost_defending: 0, unqualified_enemy_hits: 0,
    };
    return dMap[id];
  };

  for (const a of attacks) {
    const { attack_type, result, is_interrupted, respect_gain = 0, modifiers, chain = 0 } = a;
    // "Landed" is the old, full criteria (a real hit on the opponent,
    // personally) — independent of whether Torn's is_ranked_war flag says it
    // actually counts toward the war score. A landed hit that isn't
    // ranked-war-qualifying (this war's pan-only rule, confirmed via Verify)
    // still happened against the opposing faction and still paid real
    // respect, so it's its own bucket ("unqualified") rather than being folded
    // into either a real war hit or a loss.
    const landed      = !['Escape','Lost','Stalemate'].includes(result) && !is_interrupted;
    const rankedHit    = landed && a.is_ranked_war === true;
    const unqualifiedHit  = landed && !rankedHit;

    if (attack_type === 'war_attack') {
      const m = getA(a.attacker?.id ?? 0, a.attacker?.name ?? null);
      if (rankedHit) { m.war_hits++; m.war_respect_gained += respect_gain; }
      else if (unqualifiedHit) { m.unqualified_hits++; m.unqualified_respect += respect_gain; }
      else m.war_losses++;
      if (is_interrupted) m.war_interrupted++;
      if (rankedHit && CHAIN_BONUS_COUNTS.has(chain)) { m.bonus_respect += respect_gain; m.bonus_count++; }
      m._ff_sum += modifiers?.fair_fight ?? 1; m._ff_count++;
      m.energy_used += 25;
    } else if (attack_type === 'outside_attack') {
      const m = getA(a.attacker?.id ?? 0, a.attacker?.name ?? null);
      m.outside_attacks++;
      m.energy_used += 25;
    } else if (attack_type === 'assist') {
      const m = getA(a.attacker?.id ?? 0, a.attacker?.name ?? null);
      m.assists++;
      m.energy_used += 25;
    } else if (attack_type === 'friendly_hit') {
      const m = getA(a.attacker?.id ?? 0, a.attacker?.name ?? null);
      m.friendly_hits++;
      m.energy_used += 25;
    } else if (attack_type === 'war_defend') {
      const d = getD(a.defender?.id ?? 0, a.defender?.name ?? null);
      if (rankedHit) { d.defends_lost++; d.respect_lost_defending += respect_gain; }
      else if (unqualifiedHit) { d.unqualified_enemy_hits++; }
      else d.defends_won++;
      if (is_interrupted) d.defends_interrupted++;
    }
  }

  const attackerStats = Object.values(aMap).map(m => ({
    ...m,
    avg_fair_fight:      m._ff_count > 0 ? Math.round(m._ff_sum / m._ff_count * 100) / 100 : 0,
    war_respect_gained:  Math.round(m.war_respect_gained * 100) / 100,
    bonus_respect:       Math.round(m.bonus_respect * 100) / 100,
    unqualified_respect:    Math.round(m.unqualified_respect * 100) / 100,
    _ff_sum: undefined, _ff_count: undefined,
  })).sort((a, b) => b.war_hits - a.war_hits);

  const defendStats = Object.values(dMap).map(d => ({
    ...d, respect_lost_defending: Math.round(d.respect_lost_defending * 100) / 100,
  }));

  let total_war_hits = 0, total_defends_won = 0, total_enemy_hits = 0;
  let total_outside_attacks = 0, total_assists = 0, total_friendly_hits = 0;
  let total_respect_gained = 0, total_respect_lost = 0;
  let total_unqualified_hits = 0, total_unqualified_respect = 0, total_unqualified_enemy_hits = 0;

  for (const a of attacks) {
    const { attack_type, result, is_interrupted, respect_gain = 0 } = a;
    const landed     = !['Escape','Lost','Stalemate'].includes(result) && !is_interrupted;
    const rankedHit   = landed && a.is_ranked_war === true;
    const unqualifiedHit = landed && !rankedHit;
    if (attack_type === 'war_attack') {
      if (rankedHit) { total_war_hits++; total_respect_gained += respect_gain; }
      else if (unqualifiedHit) { total_unqualified_hits++; total_unqualified_respect += respect_gain; }
    } else if (attack_type === 'war_defend') {
      if (rankedHit) { total_enemy_hits++; total_respect_lost += respect_gain; }
      else if (unqualifiedHit) total_unqualified_enemy_hits++;
      else total_defends_won++;
    } else if (attack_type === 'outside_attack') total_outside_attacks++;
    else if (attack_type === 'assist')           total_assists++;
    else if (attack_type === 'friendly_hit')     total_friendly_hits++;
  }

  return {
    attackerStats,
    defendStats,
    totals: {
      total_war_hits,
      total_defends_won,
      total_enemy_hits,
      total_outside_attacks,
      total_assists,
      total_friendly_hits,
      total_respect_gained: Math.round(total_respect_gained * 100) / 100,
      total_respect_lost:   Math.round(total_respect_lost   * 100) / 100,
      total_net_respect:    Math.round((total_respect_gained - total_respect_lost) * 100) / 100,
      total_unqualified_hits,
      total_unqualified_respect:    Math.round(total_unqualified_respect * 100) / 100,
      total_unqualified_enemy_hits,
    },
    scoreCapInfo,
  };
}

// ── POST /api/leadership/war/:id/verify ──────────────────────────────────────
// Fetches all attacks in range from Torn API and returns new stats without writing to DB.

export async function verifyWarData(request, env) {
  try {
    const match = request.url.match(/\/war\/(\d+)\/verify$/);
    const warId = match ? parseInt(match[1], 10) : null;
    if (!warId) return errorResponse('Invalid war ID', 400);

    const war = await env.DB.prepare(
      `SELECT faction_id, opponent_faction_id, started_at, ended_at, score_cap FROM ranked_wars WHERE id=?`
    ).bind(warId).first();
    if (!war) return errorResponse('War not found', 404);

    const body      = await request.json().catch(() => ({}));
    const startAt   = body.start_at ?? war.started_at;
    const endAt     = body.end_at   ?? war.ended_at;
    if (!startAt || !endAt) return errorResponse('start_at and end_at are required', 400);

    const keyPool = await getStaffApiKeysForFaction(env, war.faction_id);
    if (!keyPool.length) return errorResponse('No leadership API key available for this faction', 503);

    const {
      attacks, truncated, error: attacksError, pagesFetched: attacksPages, usedKeys: attacksKeys,
      rawFirst: attacksRawFirst, rawLast: attacksRawLast, rawCount: attacksRawCount,
      collectedFirst: attacksVerifiedFirst, collectedLast: attacksVerifiedLast, pageTrace: attacksTrace,
    } = await fetchAttacksInRange(
      keyPool, war.faction_id, war.opponent_faction_id, startAt, endAt
    );
    if (attacksError) {
      await logError(env, { category: 'war_verify', event: 'attacks_fetch_aborted',
        message: `War ${warId} verify: attacks fetch aborted at page ${attacksError.page} (${attacksPages} pages fetched OK): ${attacksError.message}`,
        meta: { warId, factionId: war.faction_id, ...attacksError, pagesFetched: attacksPages, keysUsed: [...attacksKeys.values()] } }).catch(() => {});
    }

    const stats = aggregateVerifiedAttacks(attacks, war.score_cap ?? null);
    stats.attackerStats = await enrichEnergyAndOD(env, warId, stats.attackerStats);

    // Record of every leadership key actually exercised this run — requested
    // so admins can audit rotation instead of assuming a single key.
    await logInfo(env, { category: 'war_verify', event: 'verify_keys_used',
      message: `War ${warId} verify used ${attacksKeys.size} key(s): ${[...attacksKeys.values()].join(', ')}`,
      faction_id: war.faction_id,
      meta: { warId, keysUsed: [...attacksKeys.entries()].map(([tornUserId, username]) => ({ tornUserId, username })) } }).catch(() => {});

    // Proves/disproves whether the cursor is advancing efficiently — groups
    // per-page yield by which key served that page. If specific keys
    // consistently yield far fewer new items per page than others (rather
    // than every key yielding ~0), that points to per-key visibility
    // differences (Torn key access levels) rather than a fully broken cursor.
    if (truncated) {
      const attacksByKey = {};
      for (const t of attacksTrace) {
        const k = t.keyUsed ?? 'unknown';
        if (!attacksByKey[k]) attacksByKey[k] = { pages: 0, itemCount: 0, newCount: 0 };
        attacksByKey[k].pages++;
        attacksByKey[k].itemCount += t.itemCount;
        attacksByKey[k].newCount  += t.newCount;
      }
      await logWarn(env, { category: 'war_verify', event: 'verify_pagination_yield',
        message: `War ${warId} verify hit the page ceiling — ${attacksPages} attack pages yielded ${attacksRawCount} unique`,
        faction_id: war.faction_id,
        meta: { warId, attacksPages, attacksRawCount, attacksByKey } }).catch(() => {});
    }

    // Trimmed raw rows — sent back so "Apply" can replace war_attacks itself,
    // keeping the Attack Log debug tab in sync with the verified data too.
    const rawAttacks = attacks.map(a => ({
      torn_attack_id: a.id,
      attacker_id:    a.attacker?.id   ?? 0,
      attacker_name:  a.attacker?.name ?? null,
      defender_id:    a.defender?.id   ?? 0,
      defender_name:  a.defender?.name ?? null,
      attack_type:    a.attack_type,
      result:         a.result ?? null,
      respect_gain:   a.respect_gain ?? 0,
      respect_loss:   a.respect_loss ?? 0,
      is_interrupted: a.is_interrupted ? 1 : 0,
      fair_fight:     a.modifiers?.fair_fight ?? 1,
      started_at:     a.started,
      chain_count:    a.chain ?? 0,
      is_ranked_war:  a.is_ranked_war != null ? (a.is_ranked_war ? 1 : 0) : null,
    }));

    // Diff against whatever's currently tracked in war_attacks, so leadership can
    // see exactly which attacks verification added/removed vs live tracking —
    // useful for spotting systematic gaps in the live tracker over time.
    // Only possible pre-hits_saved; raw rows are purged once payout is finalised.
    const { results: liveRows } = await env.DB.prepare(
      `SELECT torn_attack_id, attacker_name, defender_name, attack_type, result, respect_gain, started_at
       FROM war_attacks WHERE ranked_war_id=?`
    ).bind(warId).all();

    let diff = null;
    if (liveRows && liveRows.length > 0) {
      const liveIds     = new Set(liveRows.map(r => r.torn_attack_id));
      const verifiedIds = new Set(rawAttacks.map(a => a.torn_attack_id));
      diff = {
        missingFromLive: rawAttacks.filter(a => !liveIds.has(a.torn_attack_id)),
        extraInLive:     liveRows.filter(r => !verifiedIds.has(r.torn_attack_id)),
      };
    }

    return jsonResponse({
      ...stats,
      attacks: rawAttacks,
      attack_count: attacks.length,
      truncated,
      attacks_pages: attacksPages,
      attacks_error: attacksError?.message ?? null,
      // Fetched = every raw attack Torn returned that we actually examined (incl.
      // ones discarded as non-war-relevant). Verified = only the ones counted
      // into the stats above. A gap between these ranges and the requested
      // range is the visibility the "still slightly off" report needs.
      attacks_fetched_range:  { first: attacksRawFirst, last: attacksRawLast, count: attacksRawCount },
      attacks_verified_range: { first: attacksVerifiedFirst, last: attacksVerifiedLast },
      key_user: attacksKeys.size === 1 ? [...attacksKeys.values()][0] : `${attacksKeys.size} leadership keys`,
      key_users: [...attacksKeys.values()],
      range: { start_at: startAt, end_at: endAt },
      // Per-page pagination trace (visible in the Network tab response) — shows
      // whether the cursor is genuinely advancing (fromUsed/newCount changing
      // each page) or stuck re-scanning the same window.
      attacks_trace: attacksTrace,
      diff,
    });
  } catch (err) {
    console.error('verifyWarData error:', err);
    return errorResponse('Verification failed: ' + err.message, 500);
  }
}

// ── POST /api/leadership/war/:id/verify/apply ─────────────────────────────────
// Overwrites summary_json with the verified stats, and — unless the war is
// already paid/locked — replaces the raw war_attacks rows too, so the Attack
// Log debug tab shows the same verified data instead of the original (possibly
// bad) live-tracked log.

export async function applyVerifiedWarData(request, env) {
  try {
    const match = request.url.match(/\/war\/(\d+)\/verify\/apply$/);
    const warId = match ? parseInt(match[1], 10) : null;
    if (!warId) return errorResponse('Invalid war ID', 400);

    const { attackerStats, defendStats, totals, attacks, armoryUsage } = await request.json();

    const war = await env.DB.prepare(`SELECT faction_id, hits_saved FROM ranked_wars WHERE id=?`).bind(warId).first();
    if (!war) return errorResponse('War not found', 404);

    // Once payout is finalised and raw rows purged, don't resurrect them —
    // the summary_json override is the only thing that should change.
    if (!war.hits_saved && Array.isArray(attacks) && attacks.length > 0) {
      await env.DB.prepare(`DELETE FROM war_attacks WHERE ranked_war_id=?`).bind(warId).run();

      const insertStmt = env.DB.prepare(
        `INSERT OR IGNORE INTO war_attacks
           (ranked_war_id, faction_id, torn_attack_id, attacker_id, attacker_name,
            defender_id, defender_name, attack_type, result, respect_gain, respect_loss,
            is_interrupted, fair_fight, started_at, chain_count, is_ranked_war)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const bound = attacks.map(a => insertStmt.bind(
        warId, war.faction_id, a.torn_attack_id, a.attacker_id, a.attacker_name,
        a.defender_id, a.defender_name, a.attack_type, a.result,
        a.respect_gain ?? 0, a.respect_loss ?? 0, a.is_interrupted ?? 0,
        a.fair_fight ?? 1, a.started_at, a.chain_count ?? 0,
        a.is_ranked_war != null ? (a.is_ranked_war ? 1 : 0) : null
      ));

      // D1 batch sends many statements in one round trip instead of awaiting
      // each insert individually — chunked to stay well under batch size limits.
      const CHUNK = 200;
      for (let i = 0; i < bound.length; i += CHUNK) {
        await env.DB.batch(bound.slice(i, i + CHUNK));
      }
    }

    // Same replace treatment for verified armory usage, locked the same way
    // once hits_saved (war_armory_usage isn't purged at payout time, but we
    // still don't want a stray re-apply changing the log after the fact).
    if (!war.hits_saved && Array.isArray(armoryUsage) && armoryUsage.length > 0) {
      await env.DB.prepare(`DELETE FROM war_armory_usage WHERE ranked_war_id=?`).bind(warId).run();

      const armoryInsertStmt = env.DB.prepare(
        `INSERT OR IGNORE INTO war_armory_usage
           (ranked_war_id, faction_id, torn_news_id, torn_user_id, username, item_name, used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      const armoryBound = armoryUsage.map(a => armoryInsertStmt.bind(
        warId, war.faction_id, a.torn_news_id, a.torn_user_id, a.username, a.item_name, a.used_at
      ));

      const CHUNK = 200;
      for (let i = 0; i < armoryBound.length; i += CHUNK) {
        await env.DB.batch(armoryBound.slice(i, i + CHUNK));
      }
    }

    await env.DB.prepare(
      `UPDATE ranked_wars SET summary_json=?, verified_override=1 WHERE id=?`
    ).bind(JSON.stringify({ attackerStats, defendStats, totals }), warId).run();

    return jsonResponse({
      ok: true,
      attacksReplaced: !war.hits_saved && Array.isArray(attacks) ? attacks.length : 0,
      armoryReplaced:  !war.hits_saved && Array.isArray(armoryUsage) ? armoryUsage.length : 0,
    });
  } catch (err) {
    console.error('applyVerifiedWarData error:', err);
    return errorResponse('Failed to apply verified data: ' + err.message, 500);
  }
}

// ── POST /api/admin/wars/check  (manual trigger) ─────────────────────────────

export async function triggerWarCheck(request, env) {
  try {
    const matchResults  = await checkWarMatches(env, 'manual');
    const trackResults  = await trackActiveWars(env, 'manual');
    return jsonResponse({ message: 'War check + track complete', matchResults, trackResults });
  } catch (err) {
    console.error('triggerWarCheck error:', err);
    return errorResponse('War check failed', 500);
  }
}

// ── POST /api/admin/wars/backfill ─────────────────────────────────────────────
// One-shot: fetch last 10 ranked wars per faction from Torn API and insert any
// not already in the DB. Skips wars already present (by torn_war_id).
// Safe to call multiple times — duplicates are ignored.

export async function backfillHistoricWars(request, env) {
  const summary = [];

  for (const factionId of FACTION_IDS) {
    try {
      const apiKeyObj = await getStaffApiKeyForFaction(env, factionId); const apiKey = apiKeyObj?.key ?? null;
      if (!apiKey) { summary.push({ factionId, error: 'no API key' }); continue; }

      const res = await fetch(
        `${TORN_API_BASE}/faction/rankedwars?limit=10&sort=DESC&comment=OccHub`,
        { headers: { Authorization: `ApiKey ${apiKey}` } }
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.error) throw new Error(data.error.error || JSON.stringify(data.error));

      const wars   = data.rankedwars || [];
      let inserted = 0;
      let skipped  = 0;

      for (const rw of wars) {
        // Only store wars that include this faction
        const ourFac = rw.factions?.find(f => f.id === factionId);
        const oppFac = rw.factions?.find(f => f.id !== factionId);
        if (!ourFac || !oppFac) { skipped++; continue; }

        // Skip if already stored by torn_war_id
        const existing = await env.DB.prepare(
          `SELECT id FROM ranked_wars WHERE torn_war_id=? AND faction_id=?`
        ).bind(rw.id, factionId).first();
        if (existing) { skipped++; continue; }

        const isCompleted = rw.end > 0;
        const status      = isCompleted ? 'completed' : (rw.start > 0 ? 'active' : 'matched');
        const result      = isCompleted
          ? (rw.winner === factionId ? 'won' : 'lost')
          : null;

        await env.DB.prepare(
          `INSERT INTO ranked_wars
             (faction_id, opponent_faction_id, opponent_faction_name,
              torn_war_id, status, result,
              started_at, ended_at,
              our_score, opponent_score, target,
              our_chain, opponent_chain,
              hits_saved, last_checked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, CURRENT_TIMESTAMP)`
        ).bind(
          factionId,
          oppFac.id,
          oppFac.name ?? null,
          rw.id,
          status,
          result,
          rw.start > 0 ? rw.start : null,
          isCompleted  ? rw.end   : null,
          ourFac.score ?? 0,
          oppFac.score ?? 0,
          rw.target    ?? 0,
          ourFac.chain ?? 0,
          oppFac.chain ?? 0
        ).run();

        inserted++;
      }

      summary.push({ factionId, wars: wars.length, inserted, skipped });
    } catch (err) {
      console.error(`backfillHistoricWars faction ${factionId}:`, err);
      summary.push({ factionId, error: err.message });
    }
  }

  return jsonResponse({ summary });
}

// ── Cron-independent report: War warnings for a calendar month ───────────────
// Mirrors generateChainWarningReport. One card per war that started in the
// selected month; each card carries two member lists built from
// war_warning_checks (captured by the war cron): members whose revive_setting
// was "Everyone" at war start, and members with no login recorded during the
// war. Wars with no snapshot rows (started before this feature shipped, or the
// capture failed) are surfaced via no_data_wars rather than a false all-clear.
export async function generateWarWarningReport(request, env) {
  try {
    const url   = new URL(request.url);
    const year  = parseInt(url.searchParams.get('year'), 10);
    const month = parseInt(url.searchParams.get('month'), 10);
    if (!year || !month || month < 1 || month > 12) {
      return errorResponse('year and month (1-12) are required', 400);
    }

    const factionsParam = url.searchParams.get('factions');
    const factions = (factionsParam ? factionsParam.split(',') : FACTION_IDS.map(String))
      .map((s) => parseInt(s, 10))
      .filter((f) => FACTION_IDS.includes(f));
    if (!factions.length) return errorResponse('At least one valid faction is required', 400);
    // Members who DID log in but were active for less than this many minutes
    // across the war are flagged alongside the no-login ones. 0 = off.
    const minActiveMinutes = Math.max(0, parseInt(url.searchParams.get('min_active_minutes'), 10) || 0);

    const monthStart  = `${year}-${String(month).padStart(2, '0')}-01`;
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const monthEnd    = `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;
    const monthStartTs = Math.floor(new Date(monthStart + 'T00:00:00Z').getTime() / 1000);
    const monthEndTs   = Math.floor(new Date(monthEnd   + 'T23:59:59Z').getTime() / 1000);

    const ph = factions.map(() => '?').join(',');
    const { results: warRows } = await env.DB.prepare(`
      SELECT id, faction_id, opponent_faction_name, scheduled_start, started_at, ended_at, result
      FROM ranked_wars
      WHERE faction_id IN (${ph})
        AND COALESCE(started_at, scheduled_start) >= ?
        AND COALESCE(started_at, scheduled_start) <= ?
      ORDER BY faction_id, COALESCE(started_at, scheduled_start) ASC
    `).bind(...factions, monthStartTs, monthEndTs).all();

    // Already-warned members for this month's War warnings — month-scoped, same
    // as the Chain generator (one member_warnings row per member per report run).
    const warnedRows = await env.DB.prepare(`
      SELECT DISTINCT torn_user_id FROM member_warnings
      WHERE warning_type = 'War' AND period_year = ? AND period_month = ?
    `).bind(year, month).all();
    const warnedSet  = new Set((warnedRows.results || []).map((r) => r.torn_user_id));
    const kickCounts = await getKickThresholdCounts(env, year, month);

    const wars = [];
    const noDataWars = [];

    for (const war of (warRows || [])) {
      const { results: checkRows } = await env.DB.prepare(`
        SELECT wc.torn_user_id, wc.username, wc.revive_setting_at_start, wc.revives_flagged,
               wc.last_action_at_start, wc.last_action_at_end, wc.logged_in_during_war,
               wc.end_captured_at,
               fm.level, fm.is_active, fm.faction_id AS current_faction_id
        FROM war_warning_checks wc
        LEFT JOIN faction_members fm ON fm.torn_user_id = wc.torn_user_id
        WHERE wc.ranked_war_id = ?
      `).bind(war.id).all();

      const startTs = war.started_at ?? war.scheduled_start ?? null;

      if (!checkRows || !checkRows.length) {
        noDataWars.push({
          ranked_war_id: war.id,
          faction_id: war.faction_id,
          opponent_faction_name: war.opponent_faction_name,
          started_at: startTs,
        });
        continue;
      }

      const warStartDate = new Date((startTs ?? monthStartTs) * 1000).toISOString().slice(0, 10);
      const warEndDate   = new Date((war.ended_at ?? startTs ?? monthEndTs) * 1000).toISOString().slice(0, 10);

      // A War/All exemption covers a member if its date range overlaps the
      // war's own dates at all.
      const exemptionRows = await env.DB.prepare(`
        SELECT torn_user_id, exemption_type, date_start, date_end, reason
        FROM member_exemptions
        WHERE exemption_type IN ('War', 'All') AND date_start <= ? AND date_end >= ?
      `).bind(warEndDate, warStartDate).all();
      const exemptionByUser = {};
      for (const r of (exemptionRows.results || [])) {
        exemptionByUser[r.torn_user_id] ??= { type: r.exemption_type, date_start: r.date_start, date_end: r.date_end, reason: r.reason };
      }

      // ── Active time across the war, from Torn's cumulative other.activity.time
      // (seconds active) in personal_stats_snapshots. A snapshot dated D holds
      // the state at the END of D (taken 01:00 UTC on D+1), so: end-of-day
      // before the war started → end of the day it ended. Whole calendar days,
      // so it slightly OVER-states time active in the war itself — errs towards
      // fewer false flags. null when either snapshot is missing (e.g. the
      // end-of-war snapshot isn't taken yet) — never flagged on a null.
      const baselineDate = new Date(Date.parse(`${warStartDate}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
      const windowDays   = Math.round((Date.parse(`${warEndDate}T00:00:00Z`) - Date.parse(`${warStartDate}T00:00:00Z`)) / 86400000) + 1;
      const activeMinutesById = {};
      {
        // Members scoped via a subquery on this war's roster, not an IN (?,?,…)
        // list — D1 caps bound parameters at 100 and a roster can be ~100.
        const roster = `SELECT torn_user_id FROM war_warning_checks WHERE ranked_war_id = ?`;
        const [baseRows, endRows] = await Promise.all([
          env.DB.prepare(`
            SELECT p.torn_user_id, CAST(json_extract(p.stats, '$.other.activity.time') AS INTEGER) AS t
            FROM personal_stats_snapshots p
            JOIN (SELECT torn_user_id, MAX(snapshot_date) d FROM personal_stats_snapshots
                  WHERE torn_user_id IN (${roster}) AND snapshot_date <= ? GROUP BY torn_user_id) b
              ON b.torn_user_id = p.torn_user_id AND b.d = p.snapshot_date
          `).bind(war.id, baselineDate).all(),
          env.DB.prepare(`
            SELECT p.torn_user_id, CAST(json_extract(p.stats, '$.other.activity.time') AS INTEGER) AS t
            FROM personal_stats_snapshots p
            JOIN (SELECT torn_user_id, MIN(snapshot_date) d FROM personal_stats_snapshots
                  WHERE torn_user_id IN (${roster}) AND snapshot_date >= ? GROUP BY torn_user_id) e
              ON e.torn_user_id = p.torn_user_id AND e.d = p.snapshot_date
          `).bind(war.id, warEndDate).all(),
        ]);
        const base = {};
        for (const r of (baseRows.results || [])) base[r.torn_user_id] = r.t;
        for (const r of (endRows.results || [])) {
          if (r.t == null || base[r.torn_user_id] == null) continue;
          activeMinutesById[r.torn_user_id] = Math.max(0, Math.round((r.t - base[r.torn_user_id]) / 60));
        }
      }

      // ── War hits + net respect per member, for this war. Paid-out wars have
      // them in war_hits (written at Save to Rankings, raw attacks purged);
      // otherwise the stored summary_json from war end (score cap already
      // applied there). Net = war respect gained − respect lost defending,
      // same as Member Stats. Members with no row simply did nothing → 0.
      const perfById = {};
      let perfReady = false;
      {
        const w = await env.DB.prepare(`SELECT hits_saved, summary_json FROM ranked_wars WHERE id=?`).bind(war.id).first();
        if (w?.hits_saved) {
          const { results: hr } = await env.DB.prepare(
            `SELECT torn_user_id, war_hits, respect_gained, respect_lost FROM war_hits WHERE ranked_war_id=?`
          ).bind(war.id).all();
          for (const r of (hr || [])) perfById[r.torn_user_id] = { war_hits: r.war_hits || 0, net_respect: (r.respect_gained || 0) - (r.respect_lost || 0) };
          // war_hits only has rows for members who attacked or were paid — a
          // member who only got hit has none, so take their respect lost from
          // the summary's defendStats (kept after payout) instead of showing 0.
          if (w.summary_json) {
            try {
              for (const d of (JSON.parse(w.summary_json).defendStats || [])) {
                if (perfById[d.defender_id]) continue;
                perfById[d.defender_id] = { war_hits: 0, net_respect: -(parseFloat(d.respect_lost_defending) || 0) };
              }
            } catch { /* malformed summary — war_hits rows still stand */ }
          }
          perfReady = true;
        } else if (w?.summary_json) {
          try {
            const sj = JSON.parse(w.summary_json);
            for (const a of (sj.attackerStats || [])) {
              perfById[a.attacker_id] = { war_hits: a.war_hits || 0, net_respect: parseFloat(a.war_respect_gained) || 0 };
            }
            for (const d of (sj.defendStats || [])) {
              const p = (perfById[d.defender_id] ??= { war_hits: 0, net_respect: 0 });
              p.net_respect -= parseFloat(d.respect_lost_defending) || 0;
            }
            perfReady = true;
          } catch { /* malformed summary — leave perf unknown */ }
        }
      }
      const perfFor = (id) => perfReady ? (perfById[id] ?? { war_hits: 0, net_respect: 0 }) : null;

      const enrich = (row, reason) => ({
        torn_user_id: row.torn_user_id,
        war_hits: perfFor(row.torn_user_id)?.war_hits ?? null,
        net_respect: perfFor(row.torn_user_id) ? Math.round(perfFor(row.torn_user_id).net_respect * 100) / 100 : null,
        username: row.username,
        faction_id: row.current_faction_id ?? null,
        level: row.level ?? null,
        reason,
        active_minutes: activeMinutesById[row.torn_user_id] ?? null,
        revive_setting: row.revive_setting_at_start ?? null,
        last_action_at_start: row.last_action_at_start ?? null,
        last_action_at_end: row.last_action_at_end ?? null,
        exemption: exemptionByUser[row.torn_user_id] ?? null,
        already_warned: warnedSet.has(row.torn_user_id),
        kick_count_6mo: kickCounts[row.torn_user_id] ?? 0,
        at_kick_threshold: (kickCounts[row.torn_user_id] ?? 0) >= 3,
      });

      // Departed members excluded, same convention as Energy/Chain.
      const active = checkRows.filter((r) => r.is_active === 1);

      const revivesOn = active
        .filter((r) => r.revives_flagged === 1)
        .map((r) => enrich(r, 'Revives set to "Everyone" at war start'))
        .sort((a, b) => (a.username || '').localeCompare(b.username || ''));

      // No login at all, or — when a threshold is set — logged in but active
      // for less than minActiveMinutes across the war.
      const noLogin = active
        .filter((r) => r.end_captured_at != null)
        .map((r) => {
          if (r.logged_in_during_war === 0) return enrich(r, 'No login recorded during the war');
          const mins = activeMinutesById[r.torn_user_id];
          if (minActiveMinutes > 0 && mins != null && mins < minActiveMinutes) {
            return enrich(r, `Only ${mins} min active during the war (under ${minActiveMinutes} min)`);
          }
          return null;
        })
        .filter(Boolean)
        .sort((a, b) => (a.username || '').localeCompare(b.username || ''));

      wars.push({
        ranked_war_id: war.id,
        faction_id: war.faction_id,
        opponent_faction_name: war.opponent_faction_name,
        started_at: startTs,
        ended_at: war.ended_at ?? null,
        result: war.result ?? null,
        end_checks_done: checkRows.some((r) => r.end_captured_at != null),
        activity_window_days: windowDays,
        activity_data_ready: Object.keys(activeMinutesById).length > 0,
        performance_data_ready: perfReady,
        revives_on: revivesOn,
        no_login: noLogin,
      });
    }

    return jsonResponse({
      year, month,
      month_start: monthStart, month_end: monthEnd,
      factions,
      min_active_minutes: minActiveMinutes,
      no_data_wars: noDataWars,
      wars,
    });
  } catch (err) {
    console.error('generateWarWarningReport error:', err);
    return errorResponse('Failed to generate war warning report', 500);
  }
}
