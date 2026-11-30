require("dotenv").config();
const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

const API_KEY =
  process.env.FOOTBALL_DATA_TOKEN || process.env.FOOTBALL_API_KEY || "";
const API_BASE = (
  process.env.FOOTBALL_API_BASE || "https://api.football-data.org/v4"
).replace(/\/+$/, "");

const CACHE_TTL_MS =
  Number(process.env.CACHE_SECONDS || process.env.LIVE_POLL_SECONDS || 60) *
  1000;
const STANDINGS_TTL_MS = 15 * 60 * 1000;

let matchesCache = {
  updatedAt: 0,
  data: null
};

const standingsCache = new Map();

const SAMPLE_MATCHES = [
  {
    id: "sample-mci-ars",
    competition: "Premier League",
    competitionCode: "PL",
    status: "LIVE",
    rawStatus: "IN_PLAY",
    minute: "67'",
    kickoff: null,
    matchDay: null,
    isToday: true,
    homeTeam: "Manchester City",
    awayTeam: "Arsenal",
    homeScore: 2,
    awayScore: 1,
    events: []
  }
];

function toIsoDate(dateObj) {
  return dateObj.toISOString().slice(0, 10);
}

function formatStatusLabel(status) {
  switch (status) {
    case "IN_PLAY":
    case "LIVE":
    case "1H":
    case "2H":
      return "LIVE";
    case "PAUSED":
    case "HT":
      return "HT";
    case "FINISHED":
    case "FT":
      return "FT";
    case "TIMED":
    case "SCHEDULED":
    case "NS":
      return "UPCOMING";
    case "POSTPONED":
      return "POSTPONED";
    case "CANCELLED":
      return "CANCELLED";
    default:
      return status || "SCHEDULED";
  }
}

function isApiSportsProvider() {
  return API_BASE.includes("api-sports.io");
}

function mapFootballDataMatch(match, todayIso) {
  const isLiveOrFinished = ["IN_PLAY", "PAUSED", "FINISHED"].includes(
    match.status
  );
  const homeScore = isLiveOrFinished
    ? match.score?.fullTime?.home ?? match.score?.halfTime?.home ?? 0
    : null;
  const awayScore = isLiveOrFinished
    ? match.score?.fullTime?.away ?? match.score?.halfTime?.away ?? 0
    : null;

  const kickoff = match.utcDate || null;
  const matchDay = kickoff ? String(kickoff).slice(0, 10) : todayIso;
  const isToday = matchDay === todayIso;

  return {
    id: match.id,
    competition: match.competition?.name || "Football",
    competitionCode: match.competition?.code || "",
    status: formatStatusLabel(match.status),
    rawStatus: match.status || "SCHEDULED",
    minute:
      match.status === "IN_PLAY" && match.minute ? `${match.minute}'` : "",
    kickoff,
    matchDay,
    isToday,
    homeTeam: match.homeTeam?.shortName || match.homeTeam?.name || "Home Team",
    awayTeam: match.awayTeam?.shortName || match.awayTeam?.name || "Away Team",
    homeScore,
    awayScore,
    events: []
  };
}

function mapApiSportsFixture(item, todayIso) {
  const fixture = item.fixture || {};
  const league = item.league || {};
  const teams = item.teams || {};
  const goals = item.goals || {};
  const shortStatus = fixture.status?.short || "NS";

  const isLive = ["1H", "2H", "HT", "ET", "P", "LIVE"].includes(shortStatus);
  const isFinished = ["FT", "AET", "PEN"].includes(shortStatus);
  const showScore = isLive || isFinished;

  const kickoff = fixture.date || null;
  const matchDay = kickoff ? String(kickoff).slice(0, 10) : todayIso;
  const isToday = matchDay === todayIso;
  const elapsed = fixture.status?.elapsed;

  return {
    id: fixture.id ?? `${teams.home?.name}-${teams.away?.name}`,
    competition: league.name || "Football",
    competitionCode: league.country
      ? league.country.slice(0, 3).toUpperCase()
      : "FB",
    status: formatStatusLabel(shortStatus),
    rawStatus: shortStatus,
    minute:
      shortStatus === "1H" || shortStatus === "2H"
        ? elapsed
          ? `${elapsed}'` : "LIVE" : "", kickoff, matchDay, isToday, homeTeam: teams.home?.name \vert{}\vert{} "Home Team", awayTeam: teams.away?.name \vert{}\vert{} "Away Team", homeScore: showScore ? (goals.home ?? 0) : null, awayScore: showScore ? (goals.away ?? 0) : null, events: [] }; }  async function fetchMatchesFromProvider(token) { const nowDate = new Date(); const todayIso = toIsoDate(nowDate); const endDate = new Date(nowDate.getTime() + 3 * 24 * 60 * 60 * 1000); const dateToIso = toIsoDate(endDate);  if (isApiSportsProvider()) { const url = `${API_BASE}/fixtures?from=${todayIso}&to=${dateToIso}`;
    const response = await fetch(url, {
      method: "GET",
      headers: {
        "x-apisports-key": token,
        Accept: "application/json"
      }
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `API-Sports HTTP ${response.status}:${errorText.slice(0, 140)}`
      );
    }

    const json = await response.json();
    const rawItems = Array.isArray(json.response) ? json.response : [];
    const mappedMatches = rawItems.map((item) =>
      mapApiSportsFixture(item, todayIso)
    );

    const liveMatches = mappedMatches.filter(
      (m) => m.status === "LIVE" || m.status === "HT"
    );
    const todayMatches = mappedMatches.filter((m) => m.isToday);

    return {
      providerName: "api-sports",
      todayIso,
      liveCount: liveMatches.length,
      todayCount: todayMatches.length,
      totalCount: mappedMatches.length,
      matches: mappedMatches
    };
  }

  const baseMatchesEndpoint = API_BASE.endsWith("/matches")
    ? API_BASE
    : `${API_BASE}/matches`; const rangedUrl = `${baseMatchesEndpoint}?dateFrom=${todayIso}&dateTo=${dateToIso}`;

  let response = await fetch(rangedUrl, {
    method: "GET",
    headers: {
      "X-Auth-Token": token,
      Accept: "application/json"
    }
  });

  if (!response.ok && [400, 403, 422].includes(response.status)) {
    response = await fetch(baseMatchesEndpoint, {
      method: "GET",
      headers: {
        "X-Auth-Token": token,
        Accept: "application/json"
      }
    });
  }

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `football-data.org HTTP ${response.status}: ${errorText.slice(0, 140)}` ); }  const json = await response.json(); const rawMatches = Array.isArray(json.matches) ? json.matches : []; const mappedMatches = rawMatches.map((m) => mapFootballDataMatch(m, todayIso));  const liveMatches = mappedMatches.filter((m) => ["IN_PLAY", "PAUSED"].includes(m.rawStatus) ); const todayMatches = mappedMatches.filter((m) => m.isToday);  return { providerName: "football-data.org", todayIso, liveCount: liveMatches.length, todayCount: todayMatches.length, totalCount: mappedMatches.length, matches: mappedMatches }; }  async function fetchStandingsFromProvider(code, token) { const cleanCode = String(code \vert{}\vert{} "PL").toUpperCase();  if (isApiSportsProvider()) { const leagueMap = { PL: 39, PD: 140, SA: 135, BL1: 78, FL1: 61 }; const leagueId = leagueMap[cleanCode] \vert{}\vert{} 39; const season = new Date().getMonth() >= 6 ? new Date().getFullYear() : new Date().getFullYear() - 1; const url = `${API_BASE}/standings?league=${leagueId}&season=${season}`;
    const res = await fetch(url, {
      headers: { "x-apisports-key": token, Accept: "application/json" }
    });
    if (!res.ok) throw new Error(`Standings HTTP ${res.status}`); const json = await res.json(); const table = json.response?.[0]?.league?.standings?.[0] \vert{}\vert{} []; return table.slice(0, 8).map((row) => ({ pos: row.rank, team: row.team?.name \vert{}\vert{} "Team", played: row.all?.played ?? 0, gd: row.goalsDiff >= 0 ? `+${row.goalsDiff}`
          : String(row.goalsDiff ?? 0),
      pts: row.points ?? 0
    }));
  }

  const standingsBase = API_BASE.endsWith("/matches")
    ? API_BASE.replace(/\/matches$/, "")
    : API_BASE;
  const url = `${standingsBase}/competitions/${encodeURIComponent(cleanCode)}/standings`;
  const res = await fetch(url, {
    headers: { "X-Auth-Token": token, Accept: "application/json" }
  });
  if (!res.ok) throw new Error(`Standings HTTP ${res.status}`); const json = await res.json(); const totalBlock = (json.standings \vert{}\vert{} []).find((s) => s.type === "TOTAL") \vert{}\vert{} json.standings?.[0]; const table = totalBlock?.table \vert{}\vert{} []; return table.slice(0, 8).map((row) => ({ pos: row.position, team: row.team?.shortName \vert{}\vert{} row.team?.name \vert{}\vert{} "Team", played: row.playedGames ?? 0, gd: row.goalDifference >= 0 ? `+${row.goalDifference}`
        : String(row.goalDifference ?? 0),
    pts: row.points ?? 0
  }));
}

app.use(cors());
app.use(express.static(path.join(__dirname)));

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    service: "Divya Sport",
    provider: API_KEY
      ? isApiSportsProvider()
        ? "api-sports"
        : "football-data.org"
      : "sample-fallback",
    hasToken: Boolean(API_KEY),
    cacheAgeSeconds: matchesCache.updatedAt
      ? Math.floor((Date.now() - matchesCache.updatedAt) / 1000)
      : null
  });
});

app.get("/api/standings", async (req, res) => {
  const code = String(req.query.code || "PL").toUpperCase();
  const now = Date.now();
  const cached = standingsCache.get(code);

  if (cached && now - cached.updatedAt < STANDINGS_TTL_MS) {
    return res.json({ ok: true, code, cached: true, table: cached.table });
  }

  if (!API_KEY) {
    return res.json({ ok: false, code, table: [] });
  }

  try {
    const table = await fetchStandingsFromProvider(code, API_KEY);
    standingsCache.set(code, { updatedAt: now, table });
    return res.json({ ok: true, code, cached: false, table });
  } catch (err) {
    return res.json({
      ok: false,
      code,
      error: err.message,
      table: cached ? cached.table : []
    });
  }
});

app.get("/api/matches/live", async (req, res) => {
  const now = Date.now();

  if (matchesCache.data && now - matchesCache.updatedAt < CACHE_TTL_MS) {
    return res.json({
      ...matchesCache.data,
      cached: true
    });
  }

  if (!API_KEY) {
    return res.json({
      mode: "sample-fallback",
      provider: "sample-fallback",
      cached: false,
      liveCount: 1,
      todayCount: 1,
      count: SAMPLE_MATCHES.length,
      matches: SAMPLE_MATCHES
    });
  }

  try {
    const result = await fetchMatchesFromProvider(API_KEY);
    const hasMatches = result.matches.length > 0;

    const payload = {
      mode:
        result.liveCount > 0
          ? `${result.providerName}-live` : hasMatches ? `${result.providerName}-window`
            : "sample-fallback",
      provider: result.providerName,
      cached: false,
      today: result.todayIso,
      liveCount: result.liveCount,
      todayCount: result.todayCount,
      count: hasMatches ? result.matches.length : SAMPLE_MATCHES.length,
      matches: hasMatches ? result.matches : SAMPLE_MATCHES
    };

    matchesCache = {
      updatedAt: now,
      data: payload
    };

    return res.json(payload);
  } catch (err) {
    console.error("Error fetching matches:", err.message);

    if (matchesCache.data) {
      return res.json({
        ...matchesCache.data,
        cached: true,
        staleWarning: err.message
      });
    }

    return res.json({
      mode: "sample-fallback",
      provider: "sample-fallback",
      cached: false,
      error: err.message,
      liveCount: 1,
      todayCount: 1,
      count: SAMPLE_MATCHES.length,
      matches: SAMPLE_MATCHES
    });
  }
});

app.use((req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, () => {
  console.log(`Divya Sport backend running on http://localhost:${PORT}`); }); ```  ---  ### Full `index.html`  ```html <!DOCTYPE html> <html lang="en"> <head> <meta charset="UTF-8" /> <meta name="viewport" content="width=device-width, initial-scale=1.0" /> <title>DIVYA SPORT — Your Ultimate Football Companion</title> <style> :root { --bg: #09090b; --panel: #131317; --panel-2: #1a1a20; --panel-hover: #212129; --border: #2a2a34; --gold: #facc15; --gold-deep: #eab308; --gold-soft: rgba(250, 204, 21, 0.14); --text: #f8fafc; --muted: #9ca3af; --live: #22c55e; --danger: #ef4444; }  body.light-theme { --bg: #f4f4f6; --panel: #ffffff; --panel-2: #f9fafb; --panel-hover: #f1f5f9; --border: #e2e8f0; --text: #0f172a; --muted: #475569; }  * { box-sizing: border-box; margin: 0; padding: 0; }  body { background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; min-height: 100vh; }  .shell { display: grid; grid-template-columns: 220px 1fr; min-height: 100vh; }  .sidebar { background: var(--panel); border-right: 1px solid var(--border); padding: 16px 12px; display: flex; flex-direction: column; justify-content: space-between; gap: 16px; position: sticky; top: 0; height: 100vh; overflow-y: auto; }  .logo-box { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 6px; padding-bottom: 12px; border-bottom: 1px solid var(--border); }  .crown-badge { width: 50px; height: 50px; border-radius: 14px; background: radial-gradient(circle at top, rgba(250, 204, 21, 0.25), rgba(250, 204, 21, 0.05)); border: 1px solid rgba(250, 204, 21, 0.45); display: grid; place-items: center; font-size: 1.5rem; }  .brand-title { font-size: 1.05rem; font-weight: 900; letter-spacing: 0.06em; color: var(--gold); }  .nav-list { display: flex; flex-direction: column; gap: 4px; margin-top: 10px; }  .nav-btn { width: 100\%; background: transparent; border: 1px solid transparent; color: var(--muted); padding: 10px 12px; border-radius: 10px; display: flex; align-items: center; gap: 10px; font-size: 0.88rem; font-weight: 600; cursor: pointer; text-align: left; transition: 0.15s ease; }  .nav-btn:hover { background: var(--panel-2); color: var(--text); }  .nav-btn.active { background: var(--gold); color: #111827; font-weight: 800; }  .pro-card { background: linear-gradient(160deg, rgba(250, 204, 21, 0.14), rgba(20, 20, 24, 0.9)); border: 1px solid rgba(250, 204, 21, 0.45); border-radius: 14px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }  .pro-title { font-size: 0.88rem; font-weight: 800; color: var(--gold); display: flex; align-items: center; gap: 6px; }  .pro-sub { font-size: 0.75rem; color: var(--muted); line-height: 1.35; }  .gold-btn { background: var(--gold); color: #111827; border: none; border-radius: 9px; padding: 8px 12px; font-size: 0.8rem; font-weight: 800; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 6px; }  .gold-btn:hover { background: var(--gold-deep); }  .theme-row { display: flex; align-items: center; justify-content: space-between; background: var(--panel-2); border: 1px solid var(--border); border-radius: 999px; padding: 6px 10px; }  .theme-toggle { width: 44px; height: 24px; border-radius: 999px; border: none; background: var(--gold); position: relative; cursor: pointer; }  .theme-toggle::after { content: ""; width: 18px; height: 18px; border-radius: 50\%; background: #111827; position: absolute; top: 3px; right: 3px; transition: transform 0.2s ease; }  body.light-theme .theme-toggle::after { transform: translateX(-20px); }  .main-wrap { padding: 14px 18px 40px; display: flex; flex-direction: column; gap: 14px; max-width: 1440px; width: 100\%; margin: 0 auto; }  .topbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }  .mobile-menu-btn { display: none; background: var(--panel); border: 1px solid var(--border); color: var(--text); padding: 9px 12px; border-radius: 10px; font-weight: 700; cursor: pointer; }  .search-box { flex: 1; min-width: 220px; max-width: 560px; background: var(--panel); border: 1px solid var(--border); border-radius: 999px; padding: 9px 16px; display: flex; align-items: center; gap: 10px; }  .search-box input { width: 100\%; background: transparent; border: none; color: var(--text); font-size: 0.88rem; outline: none; }  .search-box input::placeholder { color: var(--muted); }  .topbar-right { display: flex; align-items: center; gap: 12px; }  .notif-wrap { position: relative; background: var(--panel); border: 1px solid var(--border); width: 38px; height: 38px; border-radius: 50\%; display: grid; place-items: center; cursor: pointer; }  .notif-badge { position: absolute; top: -3px; right: -3px; background: var(--danger); color: #fff; font-size: 0.65rem; font-weight: 800; padding: 1px 5px; border-radius: 999px; }  .mini-avatar { width: 38px; height: 38px; border-radius: 50\%; background: linear-gradient(135deg, var(--gold), #b45309); color: #111827; font-weight: 900; display: grid; place-items: center; font-size: 0.85rem; }  .tagline-script { font-family: Georgia, "Times New Roman", serif; font-style: italic; font-weight: 700; color: var(--gold); font-size: 0.95rem; }  .hero-grid { display: grid; grid-template-columns: 1.55fr 1fr; gap: 14px; }  .hero-banner { position: relative; border-radius: 16px; border: 1px solid rgba(250, 204, 21, 0.35); background: radial-gradient(circle at 75\% 25\%, rgba(250, 204, 21, 0.22), transparent 50\%), linear-gradient(120deg, #0b0d14 0\%, #171510 55\%, #111827 100\%); padding: 24px; display: flex; flex-direction: column; justify-content: space-between; min-height: 225px; overflow: hidden; }  .hero-kicker { display: inline-flex; align-items: center; gap: 6px; font-size: 0.72rem; font-weight: 800; color: var(--gold); background: var(--gold-soft); border: 1px solid rgba(250, 204, 21, 0.35); padding: 4px 10px; border-radius: 999px; width: fit-content; }  .hero-title { font-size: clamp(1.4rem, 2.6vw, 2.05rem); font-weight: 900; line-height: 1.15; margin-top: 10px; color: #ffffff; max-width: 440px; }  .hero-sub { color: #d1d5db; font-size: 0.86rem; margin-top: 8px; max-width: 440px; }  .hero-actions { display: flex; align-items: center; gap: 10px; margin-top: 14px; flex-wrap: wrap; }  .ghost-btn { background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.16); color: #ffffff; border-radius: 9px; padding: 8px 12px; font-size: 0.78rem; font-weight: 700; cursor: pointer; }  .live-panel { background: var(--panel); border: 1px solid var(--border); border-radius: 16px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }  .panel-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }  .panel-title { font-size: 0.95rem; font-weight: 800; display: flex; align-items: center; gap: 8px; }  .live-dot { width: 9px; height: 9px; border-radius: 50\%; background: var(--danger); display: inline-block; }  .link-btn { background: none; border: none; color: var(--muted); font-size: 0.78rem; font-weight: 700; cursor: pointer; }  .link-btn:hover { color: var(--gold); }  .live-item { background: var(--panel-2); border: 1px solid var(--border); border-radius: 11px; padding: 9px 11px; display: grid; grid-template-columns: 1fr auto auto; align-items: center; gap: 10px; cursor: pointer; }  .live-item:hover { background: var(--panel-hover); }  .live-teams { display: flex; flex-direction: column; gap: 4px; font-size: 0.82rem; font-weight: 700; }  .live-score-box { text-align: center; min-width: 52px; }  .live-score-num { font-size: 0.92rem; font-weight: 900; }  .live-min { font-size: 0.72rem; font-weight: 800; color: var(--live); }  .league-pills { display: flex; align-items: center; gap: 8px; overflow-x: auto; padding-bottom: 2px; scrollbar-width: none; }  .league-pills::-webkit-scrollbar { display: none; }  .league-pill { background: var(--panel); border: 1px solid var(--border); color: var(--text); border-radius: 999px; padding: 7px 14px; font-size: 0.8rem; font-weight: 700; white-space: nowrap; cursor: pointer; }  .league-pill.active { background: var(--gold); color: #111827; border-color: var(--gold); }  .mid-grid { display: grid; grid-template-columns: 1fr 1.35fr 1fr; gap: 14px; }  .bottom-grid { display: grid; grid-template-columns: 1.15fr 0.95fr 0.95fr 1fr; gap: 14px; }  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 16px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }  .table-wrap { width: 100\%; overflow-x: auto; }  table { width: 100\%; border-collapse: collapse; font-size: 0.8rem; }  th, td { padding: 6px 4px; text-align: left; border-bottom: 1px solid rgba(255, 255, 255, 0.06); }  th { color: var(--muted); font-size: 0.7rem; text-transform: uppercase; }  .num { text-align: right; font-variant-numeric: tabular-nums; }  .news-layout { display: grid; grid-template-columns: 1.15fr 1fr; gap: 10px; }  .news-feature { position: relative; border-radius: 12px; overflow: hidden; min-height: 175px; background: linear-gradient(160deg, #1e293b, #0f172a); border: 1px solid var(--border); padding: 12px; display: flex; flex-direction: column; justify-content: flex-end; cursor: pointer; }  .breaking-pill { position: absolute; top: 10px; left: 10px; background: var(--danger); color: #fff; font-size: 0.68rem; font-weight: 800; padding: 3px 8px; border-radius: 6px; }  .news-feature-title { font-size: 0.92rem; font-weight: 800; line-height: 1.25; color: #fff; }  .news-meta { font-size: 0.7rem; color: var(--muted); margin-top: 4px; }  .news-side { display: flex; flex-direction: column; gap: 8px; }  .news-mini { background: var(--panel-2); border: 1px solid var(--border); border-radius: 10px; padding: 8px; cursor: pointer; }  .news-mini:hover { background: var(--panel-hover); }  .news-mini-title { font-size: 0.78rem; font-weight: 700; line-height: 1.25; }  .pitch-box { background: linear-gradient(90deg, #14532d 0\%, #166534 50\%, #14532d 100\%); border: 1px solid rgba(255, 255, 255, 0.16); border-radius: 12px; height: 112px; position: relative; overflow: hidden; }  .pitch-box::before { content: ""; position: absolute; left: 50\%; top: 0; bottom: 0; width: 1px; background: rgba(255, 255, 255, 0.25); }  .heat-spot { position: absolute; border-radius: 50\%; filter: blur(8px); opacity: 0.75; }  .poss-bar { height: 7px; border-radius: 999px; background: #2563eb; overflow: hidden; display: flex; }  .poss-home { background: var(--gold); height: 100\%; }  .stat-line { display: flex; justify-content: space-between; font-size: 0.76rem; color: var(--muted); }  .stat-line strong { color: var(--text); }  .fixture-item { background: var(--panel-2); border: 1px solid var(--border); border-radius: 12px; padding: 10px; display: flex; flex-direction: column; gap: 8px; }  .fixture-top { display: flex; justify-content: space-between; align-items: center; font-size: 0.72rem; color: var(--muted); }  .fixture-teams { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 0.82rem; font-weight: 700; }  .view-match-btn { background: var(--gold); color: #111827; border: none; border-radius: 8px; padding: 6px 10px; font-size: 0.74rem; font-weight: 800; cursor: pointer; white-space: nowrap; }  .picks-row { display: flex; gap: 5px; flex-wrap: wrap; }  .pick-chip { background: var(--panel); border: 1px solid var(--border); color: var(--muted); border-radius: 7px; padding: 4px 8px; font-size: 0.7rem; font-weight: 700; cursor: pointer; }  .pick-chip.active { background: var(--gold); color: #111827; border-color: var(--gold); }  .empty-filter-box { background: var(--panel-2); border: 1px solid var(--border); border-radius: 12px; padding: 14px; text-align: center; font-size: 0.8rem; color: var(--muted); }  .player-showcase { background: var(--panel-2); border: 1px solid var(--border); border-radius: 12px; padding: 10px; display: flex; flex-direction: column; gap: 8px; }  .player-metrics { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; text-align: center; }  .metric-box { background: var(--panel); border: 1px solid var(--border); border-radius: 9px; padding: 7px 4px; }  .metric-val { font-size: 0.95rem; font-weight: 900; color: var(--gold); }  .metric-lbl { font-size: 0.68rem; color: var(--muted); }  .insight-item { background: var(--panel-2); border: 1px solid var(--border); border-radius: 10px; padding: 9px; font-size: 0.78rem; font-weight: 700; cursor: pointer; }  .insight-item:hover { background: var(--panel-hover); }  .profile-head { display: flex; align-items: center; gap: 10px; }  .profile-avatar { width: 48px; height: 48px; border-radius: 50\%; background: linear-gradient(135deg, var(--gold), #ca8a04); color: #111827; font-weight: 900; display: grid; place-items: center; font-size: 1rem; }  .profile-stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; text-align: center; border-top: 1px solid var(--border); border-bottom: 1px solid var(--border); padding: 8px 0; }  .modal-backdrop { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.75); display: none; align-items: center; justify-content: center; padding: 16px; z-index: 60; }  .modal-backdrop.open { display: flex; }  .modal-card { background: var(--panel); border: 1px solid var(--border); border-radius: 16px; max-width: 460px; width: 100\%; padding: 18px; display: flex; flex-direction: column; gap: 12px; }  .modal-top { display: flex; justify-content: space-between; align-items: center; }  .close-btn { background: var(--panel-2); border: 1px solid var(--border); color: var(--text); width: 32px; height: 32px; border-radius: 8px; cursor: pointer; font-weight: 800; }  @media (max-width: 1120px) { .mid-grid, .bottom-grid { grid-template-columns: 1fr 1fr; } .hero-grid { grid-template-columns: 1fr; } }  @media (max-width: 780px) { .shell { grid-template-columns: 1fr; } .sidebar { position: fixed; left: -250px; top: 0; z-index: 50; width: 240px; transition: left 0.2s ease; } .sidebar.open { left: 0; } .mobile-menu-btn { display: inline-flex; } .mid-grid, .bottom-grid, .news-layout { grid-template-columns: 1fr; } .tagline-script { display: none; } } </style> </head> <body> <div class="shell"> <aside class="sidebar" id="sidebar"> <div> <div class="logo-box"> <div class="crown-badge">⚽</div> <div class="brand-title">DIVYA SPORT</div> </div>  <nav class="nav-list" id="sideNav"> <button class="nav-btn active" data-section="home" type="button">🏠 Home</button> <button class="nav-btn" data-section="live" type="button">📡 Live Scores</button> <button class="nav-btn" data-section="matches" type="button">📅 Matches</button> <button class="nav-btn" data-section="analysis" type="button">📊 Analysis</button> <button class="nav-btn" data-section="news" type="button">📰 News</button> <button class="nav-btn" data-section="leagues" type="button">🏆 Leagues</button> <button class="nav-btn" data-section="transfers" type="button">🔁 Transfers</button> <button class="nav-btn" data-section="predictions" type="button">🎯 Predictions</button> <button class="nav-btn" data-section="more" type="button">••• More</button> </nav> </div>  <div style="display:flex; flex-direction:column; gap:10px;"> <div class="pro-card"> <div class="pro-title">👑 Divya Sport Premium</div> <div class="pro-sub">Unlock advanced analysis &amp; priority live alerts!</div> <button class="gold-btn" id="openProBtn" type="button">Go Premium →</button> </div>  <div class="theme-row"> <span style="font-size:0.85rem;">☀️</span> <button class="theme-toggle" id="themeBtn" type="button" aria-label="Toggle theme"></button> <span style="font-size:0.85rem;">🌙</span> </div> </div> </aside>  <div class="main-wrap"> <header class="topbar"> <div style="display:flex; align-items:center; gap:10px; flex:1; min-width:220px;"> <button class="mobile-menu-btn" id="menuToggleBtn" type="button">☰ Menu</button> <div class="search-box"> <span>🔍</span> <input id="searchInput" type="search" placeholder="Search for teams, players, or leagues..." autocomplete="off" /> </div> </div>  <div class="topbar-right"> <div class="notif-wrap" id="notifBtn" title="Live & Prediction Updates"> <span>🔔</span> <span class="notif-badge" id="notifCount">3</span> </div> <div class="mini-avatar" title="Matthew Gerald">MG</div> <span class="tagline-script">Watch • Analyze • Enjoy</span> </div> </header>  <section class="hero-grid" id="sec-home"> <div class="hero-banner"> <div> <span class="hero-kicker">👑 DIVYA SPORT HUB • <span id="feedStatusText">Syncing...</span></span> <h1 class="hero-title">Your Ultimate Football Companion</h1> <p class="hero-sub">Live Scores • Expert Analysis • In-Depth Stats</p> </div> <div class="hero-actions"> <button class="gold-btn" id="exploreLiveBtn" type="button">Explore Now →</button> <button class="ghost-btn" id="refreshDataBtn" type="button">↻ Refresh Feed</button> </div> </div>  <div class="live-panel" id="sec-live"> <div class="panel-head"> <div class="panel-title"> <span class="live-dot"></span> <span>Live Now</span> </div> <button class="link-btn" id="seeAllLiveBtn" type="button">See All →</button> </div> <div id="liveNowList" style="display:flex; flex-direction:column; gap:8px;"></div> </div> </section>  <div class="league-pills" id="leaguePills"> <button class="league-pill active" data-league="ALL" type="button">All</button> <button class="league-pill" data-league="Premier League" type="button">🏴󠁧󠁢󠁥󠁮󠁧󠁿 Premier League</button> <button class="league-pill" data-league="La Liga" type="button">🇪🇸 La Liga</button> <button class="league-pill" data-league="Serie A" type="button">🇮🇹 Serie A</button> <button class="league-pill" data-league="Bundesliga" type="button">🇩🇪 Bundesliga</button> <button class="league-pill" data-league="Ligue 1" type="button">🇫🇷 Ligue 1</button> </div>  <section class="mid-grid" id="sec-leagues"> <div class="card"> <div class="panel-head"> <div class="panel-title" id="standingsTitle">🏆 Premier League</div> <button class="link-btn" id="cycleLeagueTableBtn" type="button">See Table →</button> </div> <div class="table-wrap"> <table> <thead> <tr> <th>#</th> <th>Team</th> <th class="num">P</th> <th class="num">GD</th> <th class="num">Pts</th> </tr> </thead> <tbody id="standingsBody"></tbody> </table> </div> </div>  <div class="card" id="sec-news"> <div class="panel-head"> <div class="panel-title">📰 Top Football News</div> <button class="link-btn" id="moreNewsBtn" type="button">See All →</button> </div> <div class="news-layout" id="newsContainer"></div> </div>  <div class="card" id="sec-analysis"> <div class="panel-head"> <div class="panel-title">📊 Match Analysis</div> <button class="link-btn" id="openAnalysisModalBtn" type="button">See More →</button> </div> <div class="pitch-box"> <div class="heat-spot" style="width:68px; height:42px; left:18\%; top:24\%; background:#f97316;"></div> <div class="heat-spot" style="width:56px; height:36px; left:64\%; top:32\%; background:#ef4444;"></div> <div class="heat-spot" style="width:52px; height:32px; left:42\%; top:55\%; background:#eab308;"></div> </div> <div style="font-size:0.78rem; font-weight:700;">Ball Possession</div> <div class="stat-line"> <strong id="possHomeLabel">58\%</strong> <strong id="possAwayLabel">42\%</strong> </div> <div class="poss-bar"> <div class="poss-home" id="possBarFill" style="width:58\%;"></div> </div> <div class="stat-line"><span>Shots</span><strong id="shotsStat">14 - 8</strong></div> <div class="stat-line"><span>Shots on Target</span><strong id="sotStat">7 - 4</strong></div> <div class="stat-line"><span>Pass Accuracy</span><strong id="passStat">89\% - 82\%</strong></div> </div> </section>  <section class="bottom-grid" id="sec-matches"> <div class="card" id="sec-predictions"> <div class="panel-head"> <div class="panel-title">📅 Upcoming Matches</div> <button class="link-btn" id="toggleFavFilterBtn" type="button">★ Favs →</button> </div> <div id="upcomingMatchesList" style="display:flex; flex-direction:column; gap:8px;"></div> </div>  <div class="card" id="sec-transfers"> <div class="panel-head"> <div class="panel-title">⭐ Player Stats</div> <button class="link-btn" id="nextPlayerBtn" type="button">Next →</button> </div> <div class="player-showcase" id="playerCardBox"></div> </div>  <div class="card"> <div class="panel-head"> <div class="panel-title">💡 Football Insights</div> <button class="link-btn" id="moreInsightsBtn" type="button">See All →</button> </div> <div id="insightsList" style="display:flex; flex-direction:column; gap:8px;"></div> </div>  <div class="card" id="sec-more"> <div class="panel-head"> <div class="panel-title">👤 Your Profile</div> <span style="font-size:0.85rem; color:var(--muted);">⚙️</span> </div> <div class="profile-head"> <div class="profile-avatar">MG</div> <div> <div style="font-weight:800; font-size:0.95rem;">Matthew Gerald 👑</div> <div style="font-size:0.76rem; color:var(--muted);">Football Lover</div> <span style="display:inline-block; margin-top:4px; background:var(--gold-soft); color:var(--gold); font-size:0.68rem; font-weight:800; padding:2px 8px; border-radius:999px;">Premium Member</span> </div> </div> <div class="profile-stats"> <div> <div style="font-weight:900; font-size:0.9rem;">126</div> <div style="font-size:0.68rem; color:var(--muted);">Articles</div> </div> <div> <div style="font-weight:900; font-size:0.9rem;" id="userPredCount">24</div> <div style="font-size:0.68rem; color:var(--muted);">Predictions</div> </div> <div> <div style="font-weight:900; font-size:0.9rem;">8.5K</div> <div style="font-size:0.68rem; color:var(--muted);">Followers</div> </div> </div> <button class="gold-btn" id="viewProfileBtn" type="button">View Profile →</button> </div> </section> </div> </div>  <div class="modal-backdrop" id="detailModal"> <div class="modal-card"> <div class="modal-top"> <strong id="modalTitle">Match Details</strong> <button class="close-btn" id="closeModalBtn" type="button">&times;</button> </div> <div id="modalBody" style="font-size:0.86rem; color:var(--muted); line-height:1.45;"></div> </div> </div>  <script> const LEAGUE_LABELS = { "Primera Division": "La Liga", "Primeira Liga": "Liga Portugal", "Championship": "EFL Championship", "UEFA Champions League": "Champions League", "Campeonato Brasileiro Série A": "Brasileirão" };  const FALLBACK_STANDINGS = { "Premier League": [ { pos: 1, team: "Arsenal", played: 12, gd: "+18", pts: 30 }, { pos: 2, team: "Man City", played: 12, gd: "+14", pts: 28 }, { pos: 3, team: "Liverpool", played: 12, gd: "+12", pts: 27 }, { pos: 4, team: "Chelsea", played: 12, gd: "+10", pts: 24 }, { pos: 5, team: "Spurs", played: 12, gd: "+8", pts: 24 } ], "La Liga": [ { pos: 1, team: "Real Madrid", played: 12, gd: "+19", pts: 31 }, { pos: 2, team: "Barcelona", played: 12, gd: "+17", pts: 29 }, { pos: 3, team: "Atletico Madrid", played: 12, gd: "+10", pts: 24 }, { pos: 4, team: "Athletic Club", played: 12, gd: "+6", pts: 21 } ], "Serie A": [ { pos: 1, team: "Inter Milan", played: 12, gd: "+15", pts: 28 }, { pos: 2, team: "Napoli", played: 12, gd: "+13", pts: 27 }, { pos: 3, team: "Atalanta", played: 12, gd: "+11", pts: 25 }, { pos: 4, team: "AC Milan", played: 12, gd: "+7", pts: 22 } ], "Bundesliga": [ { pos: 1, team: "Bayern Munich", played: 11, gd: "+22", pts: 29 }, { pos: 2, team: "RB Leipzig", played: 11, gd: "+11", pts: 24 }, { pos: 3, team: "Bayer Leverkusen", played: 11, gd: "+9", pts: 21 } ], "Ligue 1": [ { pos: 1, team: "PSG", played: 12, gd: "+20", pts: 32 }, { pos: 2, team: "Monaco", played: 12, gd: "+11", pts: 26 }, { pos: 3, team: "Marseille", played: 12, gd: "+9", pts: 23 } ] };  const NEWS_ITEMS = [ { breaking: true, title: "Haaland Fires City to Victory in Thrilling Encounter", meta: "2h ago • 245K views", summary: "Clinical finishing in the final third keeps Manchester City right in the title race as matchday intensity ramps up." }, { breaking: false, title: "Salah Breaks Another Record", meta: "3h ago", summary: "Mohamed Salah adds another milestone to his top-flight goal and assist tally." }, { breaking: false, title: "Mbappé Shines for Real Madrid", meta: "4h ago", summary: "Explosive pace and sharp link-up play headline another standout display." }, { breaking: false, title: "Barca Eye Summer Move", meta: "5h ago", summary: "Transfer scouts monitor midfield and wide depth targets ahead of the next window." } ];  const PLAYERS = [ { name: "Mohamed Salah", role: "Liverpool • RW", goals: 12, assists: 7, rating: "8.4" }, { name: "Erling Haaland", role: "Man City • ST", goals: 14, assists: 2, rating: "8.3" }, { name: "Bukayo Saka", role: "Arsenal • RW", goals: 7, assists: 9, rating: "8.1" } ];  const INSIGHTS = [ { title: "Arsenal's Attacking Pattern Explained", body: "Overloads on the right flank create cutback lanes into the penalty spot while fullbacks invert to guard transitions." }, { title: "Why Real Madrid Struggles in Big Games", body: "High-tempo pressing against deep midfield blocks can stretch spacing if transitions aren't managed early." }, { title: "The Rise of Young Talents in Europe", body: "Teenage wingers and box-to-box midfielders continue to earn regular starting minutes across top five leagues." } ];  const TABLE_CODES = [ { code: "PL", name: "Premier League" }, { code: "PD", name: "La Liga" }, { code: "SA", name: "Serie A" }, { code: "BL1", name: "Bundesliga" }, { code: "FL1", name: "Ligue 1" } ];  let allMatches = []; let selectedLeague = "ALL"; let onlyLiveView = false; let onlyFavView = false; let tableIndex = 0; let playerIndex = 0; let favorites = new Set(JSON.parse(localStorage.getItem("divya_favs") \vert{}\vert{} "[]")); let predictions = JSON.parse(localStorage.getItem("divya_predictions") \vert{}\vert{} "{}");  function savePrefs() { localStorage.setItem("divya_favs", JSON.stringify([...favorites])); localStorage.setItem("divya_predictions", JSON.stringify(predictions)); document.getElementById("userPredCount").textContent = 24 + Object.keys(predictions).length; }  function escapeHtml(str) { return String(str) .replaceAll("&", "&amp;") .replaceAll("<", "&lt;") .replaceAll(">", "&gt;") .replaceAll('"', "&quot;"); }  function cleanLeague(name) { return LEAGUE_LABELS[name] \vert{}\vert{} name \vert{}\vert{} "Football"; }  function formatTime(utcDate) { if (!utcDate) return "TBD"; const d = new Date(utcDate); if (Number.isNaN(d.getTime())) return "TBD"; return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false }); }  function normalizeMatch(m, idx) { const id = String(m.id ?? `${m.homeTeam}-${m.awayTeam}-${idx}`);
      const rawStatus = m.rawStatus || m.status || "SCHEDULED";
      const isLive = ["IN_PLAY", "PAUSED", "LIVE", "HT", "1H", "2H"].includes(rawStatus);
      const isFinished = ["FINISHED", "FT"].includes(rawStatus);
      const competition = cleanLeague(m.competition || "Football");
      return {
        id,
        competition,
        homeTeam: m.homeTeam || "Home",
        awayTeam: m.awayTeam || "Away",
        homeScore: m.homeScore !== null && m.homeScore !== undefined ? String(m.homeScore) : "-",
        awayScore: m.awayScore !== null && m.awayScore !== undefined ? String(m.awayScore) : "-",
        statusText:
          rawStatus === "PAUSED" || m.status === "HT"
            ? "HT"
            : isLive
              ? (m.minute || "LIVE")
              : isFinished
                ? "FT"
                : formatTime(m.kickoff),
        kickoff: m.kickoff || null,
        isLive,
        isFinished
      };
    }

    function openModal(title, htmlBody) {
      document.getElementById("modalTitle").textContent = title;
      document.getElementById("modalBody").innerHTML = htmlBody;
      document.getElementById("detailModal").classList.add("open");
    }

    function openMatchModal(matchId) {
      const m = allMatches.find((item) => item.id === matchId);
      if (!m) return;
      const pick = predictions[m.id] || "None";
      const isFav = favorites.has(m.id);
      openModal(
        `${m.homeTeam} vs${m.awayTeam}`,
        `
          <p><strong>Competition:</strong> ${escapeHtml(m.competition)}</p>
          <p><strong>Status / Time:</strong> ${escapeHtml(m.statusText)}</p>
          <p><strong>Scoreline:</strong> ${escapeHtml(m.homeScore)} —${escapeHtml(m.awayScore)}</p>
          <p><strong>Your Prediction:</strong> ${escapeHtml(pick)}</p>
          <p><strong>Saved Favorite:</strong> ${isFav ? "Yes ★" : "No ☆"}</p>
