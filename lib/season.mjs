// The Leaderboard's season log: every tracked player's game-by-game line for one league, and the
// season totals built from it. Only tracked players' lines are stored. College only fetches alumni-team
// games; the NBA and G League read every game, since a call-up or assignment can put a tracked player
// on any team. The caller stores the ledger (Netlify Blobs on Netlify, a JSON file in data/ locally);
// the page only reads the small board.
import { DEFAULT_LEAGUE, LEAGUES, fetchJson, readLine, etYmd, scoreboardUrl } from "./core.mjs";

const ESPN_ROOT = "https://site.api.espn.com/apis/site/v2/sports/basketball";
// Version 2 added +/- (pro leagues) and each game's team names. An older ledger is rebuilt.
const LEDGER_VERSION = 2;
export const BOARD_VERSION = 2;
// Each line: [gameId, date, teamId, teamAbbr, started, min, pts, reb, oreb, dreb, ast, stl, blk, tov, pf, fgm, fga, tpm, tpa, ftm, fta, pm]
// pm (+/-) is 0 in college, where box scores don't have it; the pages hide it there.
const STATS = ["min", "pts", "reb", "oreb", "dreb", "ast", "stl", "blk", "tov", "pf", "fgm", "fga", "tpm", "tpa", "ftm", "fta", "pm"];
const FIRST_STAT = 5;
const statOf = (line, k) => line[FIRST_STAT + STATS.indexOf(k)] ?? 0;
const isoOf = (ymd) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;

// ESPN names a season by the year it ends; from August on, the coming season.
export function currentSeason(now = new Date()) {
  const [y, m] = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit" }).format(now).split("-").map(Number);
  return m >= 8 ? y + 1 : y;
}

// A key of the player list. Only tracked players' lines are stored, so changing the list starts the
// log over (a new player's earlier games were never saved). It refills within a few refreshes.
// College keys include each player's team, since only that team's games are pulled. Pro keys don't:
// every game is read, so a trade or call-up doesn't need a rebuild.
export const alumniKey = (match) => (LEAGUES[match.league]?.pro
  ? [...match.alumni, ...match.visitors].map((c) => c.espnId)
  : match.alumni.map((c) => `${c.espnId}:${c.teamId}`)).sort().join(",");

export function emptyLedger(season, match, league = DEFAULT_LEAGUE) {
  return { v: LEDGER_VERSION, league, season, alumniKey: alumniKey(match), updated: null, doneDates: [], games: {}, players: {} };
}
export function ensureLedger(ledger, season, match, league = DEFAULT_LEAGUE) {
  const ok = ledger?.v === LEDGER_VERSION && ledger.league === league && ledger.season === season && ledger.alumniKey === alumniKey(match);
  return ok ? ledger : emptyLedger(season, match, league);
}

// Every date in the league's season window, walked directly. ESPN's college calendar stops at the
// end of the regular season, so walking it would miss conference tournaments and March Madness.
function seasonDates(league, season, today) {
  const [from, to] = LEAGUES[league].season;
  const start = `${season - 1}${from}`, end = `${season}${to}`;
  const out = [];
  for (const d = new Date(Date.UTC(+start.slice(0, 4), +start.slice(4, 6) - 1, +start.slice(6, 8))); ; d.setUTCDate(d.getUTCDate() + 1)) {
    const ymd = d.toISOString().slice(0, 10).replaceAll("-", "");
    if (ymd > today || ymd > end) return out;
    out.push(ymd);
  }
}

// One game's tracked lines, and why any tracked player listed without stats didn't play. ESPN's date
// bucket is kept as the game's date, even when a late tip falls on the next calendar day.
function readGame(sum, match, ymd) {
  const lines = [];
  const dnp = {};
  for (const side of sum.boxscore?.players || []) {
    const block = side.statistics?.[0];
    for (const a of block?.athletes || []) {
      if (!match.find(a.athlete.id)) continue;
      if (a.didNotPlay || !a.stats?.length) { dnp[a.athlete.id] = (a.reason && a.reason.trim()) || "Did Not Play"; continue; }
      const x = readLine(block.labels, a.stats);
      lines.push({
        id: a.athlete.id, name: a.athlete.displayName, pos: a.athlete.position?.abbreviation || "",
        line: [sum.header.id, isoOf(ymd), side.team.id, side.team.abbreviation, a.starter ? 1 : 0, ...STATS.map((k) => x[k] ?? 0)],
      });
    }
  }
  return { lines, dnp };
}

// Adds finished games the ledger doesn't have yet, until the time budget runs out. A date whose
// scoreboard still fails after retries is skipped and tried again next time.
export async function updateLedger(ledger, match, { budgetMs = 6000, concurrency = 6 } = {}) {
  const started = Date.now();
  const timeLeft = () => budgetMs - (Date.now() - started);
  const L = LEAGUES[ledger.league];
  const base = `${ESPN_ROOT}/${L.slug}`;
  const counted = new Set(L.types);
  const today = etYmd();
  const yesterday = etYmd(new Date(Date.now() - 864e5));
  const done = new Set(ledger.doneDates);
  const doneBefore = done.size;
  const open = seasonDates(ledger.league, ledger.season, today).filter((d) => !done.has(d));
  const pending = [];

  for (let i = 0; i < open.length && timeLeft() > 1500; i += 10) {
    const boards = await Promise.all(open.slice(i, i + 10).map((d) => fetchJson(scoreboardUrl(ledger.league, d))
      .then((b) => [d, b])
      .catch((e) => { console.error(`scoreboard ${ledger.league} ${d}: ${e.message}`); return null; })));
    for (const entry of boards) {
      if (!entry) continue;
      const [d, b] = entry;
      let allIn = true;
      for (const ev of b.events || []) {
        const comp = ev.competitions[0];
        if (!counted.has(ev.season?.type)) continue;
        if (!L.pro && !comp.competitors.some((c) => match.teamIds.has(c.team.id))) continue;
        const status = comp.status.type;
        if (status.completed) {
          if (!ledger.games[ev.id]) { pending.push({ ev, d }); allIn = false; }
        } else if (status.state === "post" || (status.state === "pre" && d < yesterday)) {
          continue; // canceled or postponed: it will never finish under this date
        } else allIn = false;
      }
      // A past date with every game in is never checked again.
      if (allIn && d < today) done.add(d);
    }
  }
  ledger.doneDates = [...done];

  let added = 0;
  const queue = [...pending];
  async function worker() {
    while (queue.length && timeLeft() > 800) {
      const { ev, d } = queue.shift();
      try {
        const sum = await fetchJson(`${base}/summary?event=${ev.id}`);
        // Small-school games sometimes never get a box score. Stop asking once the day has passed.
        if (!sum.boxscore?.players?.length) {
          if (d < yesterday) { ledger.games[ev.id] = { d: isoOf(d), t: [], tn: [], tid: [], s: [], skipped: "no box score" }; added++; }
          continue;
        }
        const { lines, dnp } = readGame(sum, match, d);
        for (const { id, name, pos, line } of lines) {
          const p = (ledger.players[id] ||= { n: name, p: pos, lines: [] });
          p.n = name; if (pos) p.p = pos;
          if (!p.lines.some((l) => l[0] === ev.id)) p.lines.push(line);
        }
        const teams = ev.competitions[0].competitors.slice().sort((a, b) => (a.homeAway === "home") - (b.homeAway === "home"));
        ledger.games[ev.id] = {
          d: isoOf(d), t: teams.map((c) => c.team.abbreviation), tn: teams.map((c) => c.team.shortDisplayName || c.team.displayName),
          tid: teams.map((c) => c.team.id), s: teams.map((c) => Number(c.score) || 0), dnp,
        };
        added++;
      } catch (e) {
        // ESPN sometimes has no summary at all for a finished game (a 404, seen in the G League).
        // Once the day has passed, close it out like a game with no box score instead of asking forever.
        if (/ESPN 404/.test(e.message) && d < yesterday) { ledger.games[ev.id] = { d: isoOf(d), t: [], tn: [], tid: [], s: [], skipped: "no summary (404)" }; added++; continue; }
        console.error(`game ${ev.id}: ${e.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (added) ledger.updated = new Date().toISOString();
  return { added, waiting: pending.length - added, changed: added > 0 || done.size !== doneBefore };
}

// Season totals for every tracked player, including anyone who hasn't played yet. In the pro leagues,
// visitors (call-ups, assignments) are added once they've played a game in this league.
// names: ESPN's spelling for players who haven't played yet (from their team rosters), else the CSV's.
export function buildBoard(ledger, match, names = new Map()) {
  const pro = !!LEAGUES[ledger.league].pro;
  const schedule = {}; // team id -> its games, oldest first
  for (const [id, g] of Object.entries(ledger.games)) {
    if (g.skipped) continue;
    g.tid.forEach((tid, i) => (schedule[tid] ||= []).push({ id, ...g, mine: i }));
  }
  for (const list of Object.values(schedule)) list.sort((a, b) => a.d.localeCompare(b.d) || a.id.localeCompare(b.id));
  const visit = match.visit || (() => "");

  const who = [...match.alumni, ...(match.visitors || []).filter((c) => ledger.players[c.espnId]?.lines.length)];
  const players = who.map((c) => {
    const p = ledger.players[c.espnId];
    const lines = [...(p?.lines || [])].sort((a, b) => a[1].localeCompare(b[1]));
    const tot = Object.fromEntries(STATS.map((k) => [k, 0]));
    for (const l of lines) for (const k of STATS) tot[k] += statOf(l, k);
    const away = visit(c.espnId);
    // A pro player's current team is the one in their latest box score, since trades and moves
    // between the NBA and G League don't wait for the CSV. College keeps the CSV team.
    const teamId = (pro && lines.at(-1)?.[2]) || c.teamId;
    const byGame = new Map(lines.map((l) => [l[0], l]));
    // A visitor's "team games" are just the games they played in this league.
    const games = away ? (schedule[teamId] || []).filter((g) => byGame.has(g.id)) : (schedule[teamId] || []);
    const latest = games.at(-1);
    const team = lines.at(-1)?.[3] || latest?.t[latest.mine] || "";
    const school = pro && latest ? latest.tn?.[latest.mine] || team : c.team;
    const last5 = games.slice(-5).reverse().map((g) => {
      const mine = g.s[g.mine], theirs = g.s[1 - g.mine];
      const row = { g: g.id, d: g.d, opp: g.t[1 - g.mine], home: g.mine === 1, r: mine > theirs ? "W" : "L", s: `${mine}-${theirs}` };
      const l = byGame.get(g.id);
      // ESPN lists some players as did-not-play, and leaves others off the box entirely.
      if (!l) return { ...row, dnp: g.dnp?.[c.espnId] || "Not in box score" };
      return { ...row, gs: l[4], ...Object.fromEntries(STATS.map((k) => [k, statOf(l, k)])) };
    });
    return {
      id: c.espnId, name: p?.n || names.get(c.espnId) || c.name, pos: p?.p || "", school, team, visit: away, last5, teamGames: games.length,
      gp: lines.length, gs: lines.reduce((n, l) => n + l[4], 0), ...tot,
    };
  });
  return {
    boardVersion: BOARD_VERSION, league: ledger.league, pro, season: ledger.season, alumniKey: ledger.alumniKey,
    label: `${ledger.season - 1}-${String(ledger.season).slice(2)}`,
    games: Object.values(ledger.games).filter((g) => !g.skipped).length,
    updated: ledger.updated,
    players,
    others: match.others,
    totalAlumni: match.total,
  };
}
