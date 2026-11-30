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
  Number(process.env.CACHE_SECONDS || process.env.LIVE_POLL_SECONDS || 45) *
  1000;
const STANDINGS_TTL_MS = 15 * 60 * 1000;
const SCORERS_TTL_MS = 15 * 60 * 1000;

let matchesCache = {
  updatedAt: 0,
  data: null
};

const standingsCache = new Map();
const scorersCache = new Map();

const SAMPLE_MATCHES = [
  {
    id: "sample-mci-ars",
    competition: "Premier League",
    competitionCode: "PL",
    status: "LIVE",
    rawStatus: "IN_PLAY",
    minute: "67' • 2H",
    clockLabel: "67' • 2H",
    kickoff: null,
    matchDay: null,
    isToday: true,
    isSample: true,
    homeTeam: "Manchester City",
    awayTeam: "Arsenal",
    homeCrest: "",
    awayCrest: "",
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
    case "ET":
    case "P":
      return "LIVE";
    case "PAUSED":
    case "HT":
      return "HT";
    case "FINISHED":
    case "FT":
    case "AET":
    case "PEN":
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
  return API_BASE.indexOf("api-sports.io") !== -1;
}

function resolveFootballDataScore(match, side) {
  const score = match.score || {};
  const current = score.current && score.current[side];
  const regular = score.regularTime && score.regularTime[side];
  const full = score.fullTime && score.fullTime[side];
  const half = score.halfTime && score.halfTime[side];

  if (match.status === "FINISHED") {
    return full ?? regular ?? half ?? 0;
  }
  if (match.status === "IN_PLAY" || match.status === "PAUSED") {
    return current ?? regular ?? half ?? full ?? 0;
  }
  return null;
}

function buildFootballDataClock(match) {
  if (match.status === "FINISHED") return "FT";
  if (match.status === "PAUSED") return "HT";
  if (match.status === "IN_PLAY") {
    const minNum = Number(match.minute);
    if (!Number.isNaN(minNum) && minNum > 0) {
      const halfTag = minNum <= 45 ? "1H" : "2H";
      return String(minNum) + "' • " + halfTag;
    }
    return "LIVE • 1H";
  }
  return "";
}

function mapFootballDataMatch(match, todayIso) {
  const isLiveOrFinished = ["IN_PLAY", "PAUSED", "FINISHED"].includes(
    match.status
  );
  const homeScore = isLiveOrFinished
    ? resolveFootballDataScore(match, "home")
    : null;
  const awayScore = isLiveOrFinished
    ? resolveFootballDataScore(match, "away")
    : null;

  const kickoff = match.utcDate || null;
  const matchDay = kickoff ? String(kickoff).slice(0, 10) : todayIso;
  const isToday = matchDay === todayIso;
  const clockLabel = buildFootballDataClock(match);

  return {
    id: match.id,
    competition: (match.competition && match.competition.name) || "Football",
    competitionCode: (match.competition && match.competition.code) || "",
    status: formatStatusLabel(match.status),
    rawStatus: match.status || "SCHEDULED",
    minute: clockLabel,
    clockLabel: clockLabel,
    kickoff: kickoff,
    matchDay: matchDay,
    isToday: isToday,
    isSample: false,
    homeTeam:
      (match.homeTeam && (match.homeTeam.shortName || match.homeTeam.name)) ||
      "Home Team",
    awayTeam:
      (match.awayTeam && (match.awayTeam.shortName || match.awayTeam.name)) ||
      "Away Team",
    homeCrest: (match.homeTeam && match.homeTeam.crest) || "",
    awayCrest: (match.awayTeam && match.awayTeam.crest) || "",
    homeScore: homeScore,
    awayScore: awayScore,
    events: []
  };
}

function mapApiSportsFixture(item, todayIso) {
  const fixture = item.fixture || {};
  const league = item.league || {};
  const teams = item.teams || {};
  const goals = item.goals || {};
  const st = fixture.status || {};
  const shortStatus = st.short || "NS";

  const isLive = ["1H", "2H", "HT", "ET", "P", "LIVE"].includes(shortStatus);
  const isFinished = ["FT", "AET", "PEN"].includes(shortStatus);
  const showScore = isLive || isFinished;

  const kickoff = fixture.date || null;
  const matchDay = kickoff ? String(kickoff).slice(0, 10) : todayIso;
  const isToday = matchDay === todayIso;
  const elapsed = st.elapsed;

  let clockLabel = "";
  if (isFinished) {
    clockLabel = shortStatus === "FT" ? "FT" : shortStatus;
  } else if (shortStatus === "HT") {
    clockLabel = "HT";
  } else if (shortStatus === "1H") {
    clockLabel = elapsed ? String(elapsed) + "' • 1H" : "LIVE • 1H";
  } else if (shortStatus === "2H") {
    clockLabel = elapsed ? String(elapsed) + "' • 2H" : "LIVE • 2H";
  } else if (isLive) {
    clockLabel = elapsed ? String(elapsed) + "'" : "LIVE";
  }

  return {
    id:
      fixture.id ??
      String((teams.home && teams.home.name) || "home") +
        "-" +
        String((teams.away && teams.away.name) || "away"),
    competition: league.name || "Football",
    competitionCode: league.country
      ? String(league.country).slice(0, 3).toUpperCase()
      : "FB",
    status: formatStatusLabel(shortStatus),
    rawStatus: shortStatus,
    minute: clockLabel,
    clockLabel: clockLabel,
    kickoff: kickoff,
    matchDay: matchDay,
    isToday: isToday,
    isSample: false,
    homeTeam: (teams.home && teams.home.name) || "Home Team",
    awayTeam: (teams.away && teams.away.name) || "Away Team",
    homeCrest: (teams.home && teams.home.logo) || "",
    awayCrest: (teams.away && teams.away.logo) || "",
    homeScore: showScore ? (goals.home ?? 0) : null,
    awayScore: showScore ? (goals.away ?? 0) : null,
    events: []
  };
}

async function fetchMatchesFromProvider(token) {
  const nowDate = new Date();
  const todayIso = toIsoDate(nowDate);
  const yesterdayIso = toIsoDate(new Date(nowDate.getTime() - 24 * 60 * 60 * 1000));
  const endDate = new Date(nowDate.getTime() + 3 * 24 * 60 * 60 * 1000);
  const dateToIso = toIsoDate(endDate);

  if (isApiSportsProvider()) {
    const url =
      API_BASE +
      "/fixtures?from=" +
      encodeURIComponent(yesterdayIso) +
      "&to=" +
      encodeURIComponent(dateToIso);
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
        "API-Sports HTTP " +
          response.status +
          ": " +
          errorText.slice(0, 140)
      );
    }

    const json = await response.json();
    const rawItems = Array.isArray(json.response) ? json.response : [];
    const mappedMatches = rawItems.map(function (item) {
      return mapApiSportsFixture(item, todayIso);
    });

    const liveMatches = mappedMatches.filter(function (m) {
      return m.status === "LIVE" || m.status === "HT";
    });
    const todayMatches = mappedMatches.filter(function (m) {
      return m.isToday;
    });

    return {
      providerName: "api-sports",
      todayIso: todayIso,
      liveCount: liveMatches.length,
      todayCount: todayMatches.length,
      totalCount: mappedMatches.length,
      matches: mappedMatches
    };
  }

  const baseMatchesEndpoint = API_BASE.endsWith("/matches")
    ? API_BASE
    : API_BASE + "/matches";
  const rangedUrl =
    baseMatchesEndpoint +
    "?dateFrom=" +
    encodeURIComponent(yesterdayIso) +
    "&dateTo=" +
    encodeURIComponent(dateToIso);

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
      "football-data.org HTTP " +
        response.status +
        ": " +
        errorText.slice(0, 140)
    );
  }

  const json = await response.json();
  const rawMatches = Array.isArray(json.matches) ? json.matches : [];
  const mappedMatches = rawMatches.map(function (m) {
    return mapFootballDataMatch(m, todayIso);
  });

  const liveMatches = mappedMatches.filter(function (m) {
    return ["IN_PLAY", "PAUSED"].includes(m.rawStatus);
  });
  const todayMatches = mappedMatches.filter(function (m) {
    return m.isToday;
  });

  return {
    providerName: "football-data.org",
    todayIso: todayIso,
    liveCount: liveMatches.length,
    todayCount: todayMatches.length,
    totalCount: mappedMatches.length,
    matches: mappedMatches
  };
}

async function fetchStandingsFromProvider(code, token) {
  const cleanCode = String(code || "PL").toUpperCase();

  if (isApiSportsProvider()) {
    const leagueMap = { PL: 39, PD: 140, SA: 135, BL1: 78, FL1: 61 };
    const leagueId = leagueMap[cleanCode] || 39;
    const season =
      new Date().getMonth() >= 6
        ? new Date().getFullYear()
        : new Date().getFullYear() - 1;
    const url =
      API_BASE +
      "/standings?league=" +
      encodeURIComponent(String(leagueId)) +
      "&season=" +
      encodeURIComponent(String(season));
    const res = await fetch(url, {
      headers: { "x-apisports-key": token, Accept: "application/json" }
    });
    if (!res.ok) throw new Error("Standings HTTP " + res.status);
    const json = await res.json();
    const table =
      (json.response &&
        json.response[0] &&
        json.response[0].league &&
        json.response[0].league.standings &&
        json.response[0].league.standings[0]) ||
      [];
    return table.slice(0, 10).map(function (row) {
      return {
        pos: row.rank,
        team: (row.team && row.team.name) || "Team",
        crest: (row.team && row.team.logo) || "",
        played: (row.all && row.all.played) ?? 0,
        gd:
          row.goalsDiff >= 0
            ? "+" + String(row.goalsDiff)
            : String(row.goalsDiff ?? 0),
        pts: row.points ?? 0
      };
    });
  }

  const standingsBase = API_BASE.endsWith("/matches")
    ? API_BASE.replace(/\/matches$/, "")
    : API_BASE;
  const url =
    standingsBase +
    "/competitions/" +
    encodeURIComponent(cleanCode) +
    "/standings";
  const res = await fetch(url, {
    headers: { "X-Auth-Token": token, Accept: "application/json" }
  });
  if (!res.ok) throw new Error("Standings HTTP " + res.status);
  const json = await res.json();
  const totalBlock =
    (json.standings || []).find(function (s) {
      return s.type === "TOTAL";
    }) || (json.standings && json.standings[0]);
  const table = (totalBlock && totalBlock.table) || [];
  return table.slice(0, 10).map(function (row) {
    return {
      pos: row.position,
      team: (row.team && (row.team.shortName || row.team.name)) || "Team",
      crest: (row.team && row.team.crest) || "",
      played: row.playedGames ?? 0,
      gd:
        row.goalDifference >= 0
          ? "+" + String(row.goalDifference)
          : String(row.goalDifference ?? 0),
      pts: row.points ?? 0
    };
  });
}

async function fetchScorersFromProvider(code, token) {
  const cleanCode = String(code || "PL").toUpperCase();
  if (isApiSportsProvider()) {
    const leagueMap = { PL: 39, PD: 140, SA: 135, BL1: 78, FL1: 61 };
    const leagueId = leagueMap[cleanCode] || 39;
    const season =
      new Date().getMonth() >= 6
        ? new Date().getFullYear()
        : new Date().getFullYear() - 1;
    const url =
      API_BASE +
      "/players/topscorers?league=" +
      encodeURIComponent(String(leagueId)) +
      "&season=" +
      encodeURIComponent(String(season));
    const res = await fetch(url, {
      headers: { "x-apisports-key": token, Accept: "application/json" }
    });
    if (!res.ok) throw new Error("Scorers HTTP " + res.status);
    const json = await res.json();
    const list = Array.isArray(json.response) ? json.response : [];
    return list.slice(0, 8).map(function (entry) {
      const p = entry.player || {};
      const st = (entry.statistics && entry.statistics[0]) || {};
      return {
        id: String(p.id || p.name),
        name: p.name || "Player",
        photoUrl: p.photo || "",
        team: (st.team && st.team.name) || "Club",
        pos: (st.games && st.games.position) || "FWD",
        goals: (st.goals && st.goals.total) ?? 0,
        assists: (st.goals && st.goals.assists) ?? 0,
        apps: (st.games && st.games.appearences) ?? 0,
        rating:
          st.games && st.games.rating
            ? Number(st.games.rating).toFixed(1)
            : "-"
      };
    });
  }

  const base = API_BASE.endsWith("/matches")
    ? API_BASE.replace(/\/matches$/, "")
    : API_BASE;
  const url =
    base + "/competitions/" + encodeURIComponent(cleanCode) + "/scorers";
  const res = await fetch(url, {
    headers: { "X-Auth-Token": token, Accept: "application/json" }
  });
  if (!res.ok) throw new Error("Scorers HTTP " + res.status);
  const json = await res.json();
  const scorers = Array.isArray(json.scorers) ? json.scorers : [];
  return scorers.slice(0, 8).map(function (row) {
    const p = row.player || {};
    const t = row.team || {};
    return {
      id: String(p.id || p.name),
      name: p.name || "Player",
      photoUrl: "",
      team: t.shortName || t.name || "Club",
      pos: p.section || "FWD",
      goals: row.goals ?? 0,
      assists: row.assists ?? 0,
      apps: row.playedMatches ?? 0,
      rating: "-"
    };
  });
}

app.use(cors());
app.use(express.static(path.join(__dirname)));

app.get("/api/health", function (req, res) {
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

app.get("/api/standings", async function (req, res) {
  const code = String(req.query.code || "PL").toUpperCase();
  const now = Date.now();
  const cached = standingsCache.get(code);

  if (cached && now - cached.updatedAt < STANDINGS_TTL_MS) {
    return res.json({ ok: true, code: code, cached: true, table: cached.table });
  }

  if (!API_KEY) {
    return res.json({ ok: false, code: code, table: [], requiresToken: true });
  }

  try {
    const table = await fetchStandingsFromProvider(code, API_KEY);
    standingsCache.set(code, { updatedAt: now, table: table });
    return res.json({ ok: true, code: code, cached: false, table: table });
  } catch (err) {
    return res.json({
      ok: false,
      code: code,
      error: err.message,
      table: cached ? cached.table : []
    });
  }
});

app.get("/api/scorers", async function (req, res) {
  const code = String(req.query.code || "PL").toUpperCase();
  const now = Date.now();
  const cached = scorersCache.get(code);

  if (cached && now - cached.updatedAt < SCORERS_TTL_MS) {
    return res.json({
      ok: true,
      code: code,
      cached: true,
      scorers: cached.scorers
    });
  }

  if (!API_KEY) {
    return res.json({
      ok: false,
      code: code,
      scorers: [],
      requiresToken: true
    });
  }

  try {
    const scorers = await fetchScorersFromProvider(code, API_KEY);
    scorersCache.set(code, { updatedAt: now, scorers: scorers });
    return res.json({
      ok: true,
      code: code,
      cached: false,
      scorers: scorers
    });
  } catch (err) {
    return res.json({
      ok: false,
      code: code,
      error: err.message,
      scorers: cached ? cached.scorers : []
    });
  }
});

app.get("/api/matches/live", async function (req, res) {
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
      isSample: true,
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
          ? result.providerName + "-live"
          : hasMatches
            ? result.providerName + "-window"
            : "empty-live",
      provider: result.providerName,
      isSample: !hasMatches,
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
      isSample: true,
      cached: false,
      error: err.message,
      liveCount: 1,
      todayCount: 1,
      count: SAMPLE_MATCHES.length,
      matches: SAMPLE_MATCHES
    });
  }
});

app.use(function (req, res) {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, function () {
  console.log("Divya Sport backend running on http://localhost:" + PORT);
});
