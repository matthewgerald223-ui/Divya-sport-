require("dotenv").config();
const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

const APISPORTS_KEY = (
  process.env.API_FOOTBALL_KEY ||
  process.env.APISPORTS_KEY ||
  process.env.API_SPORTS_KEY ||
  process.env.FOOTBALL_API_KEY ||
  ""
).trim();

const APISPORTS_BASE = (
  process.env.APISPORTS_BASE ||
  process.env.FOOTBALL_API_BASE ||
  "https://v3.football.api-sports.io"
)
  .trim()
  .replace(/\/+$/, "");

const FOOTBALL_DATA_TOKEN = (process.env.FOOTBALL_DATA_TOKEN || "").trim();
const FOOTBALL_DATA_BASE = (
  process.env.FOOTBALL_DATA_BASE || "https://api.football-data.org/v4"
)
  .trim()
  .replace(/\/+$/, "");

const THESPORTSDB_KEY = (process.env.THESPORTSDB_KEY || "123").trim();
const THESPORTSDB_V2_KEY = (process.env.THESPORTSDB_V2_KEY || "").trim();
const THESPORTSDB_V1_BASE = (
  process.env.THESPORTSDB_V1_BASE ||
  `https://www.thesportsdb.com/api/v1/json/${THESPORTSDB_KEY}`
)
  .trim()
  .replace(/\/+$/, "");
const THESPORTSDB_V2_BASE = (
  process.env.THESPORTSDB_V2_BASE || "https://www.thesportsdb.com/api/v2/json"
)
  .trim()
  .replace(/\/+$/, "");

const CACHE_TTL_MS =
  Math.max(15, Number(process.env.CACHE_SECONDS || process.env.LIVE_POLL_SECONDS || 25)) * 1000;
const STANDINGS_TTL_MS = 30 * 60 * 1000;
const SCORERS_TTL_MS = 30 * 60 * 1000;
const TEAMS_TTL_MS = 60 * 60 * 1000;
const MATCH_DETAIL_TTL_MS = 30 * 1000;
const PLAYER_PHOTO_TTL_MS = 24 * 60 * 60 * 1000;

const LEAGUE_TO_APISPORTS_ID = {
  PL: 39,
  PD: 140,
  SA: 135,
  BL1: 78,
  FL1: 61,
  CL: 2,
  EL: 3,
  ELC: 40,
  PPL: 94,
  BSA: 71
};

const LEAGUE_CANONICAL_NAMES = {
  "Primera Division": "La Liga",
  "Primeira Liga": "Liga Portugal",
  Championship: "EFL Championship",
  "UEFA Champions League": "Champions League",
  "Campeonato Brasileiro Serie A": "Brasileirao"
};

let matchesCache = { updatedAt: 0, data: null };
let inflightMatchesPromise = null;
const lastKnownMatchStates = new Map();
const standingsCache = new Map();
const scorersCache = new Map();
const teamsCache = new Map();
const matchDetailCache = new Map();
const playerPhotoCache = new Map();
const sseClients = new Set();

function hasConfiguredProvider() {
  return Boolean(APISPORTS_KEY || FOOTBALL_DATA_TOKEN || THESPORTSDB_KEY || THESPORTSDB_V2_KEY);
}

function getConfiguredProviders() {
  const providers = [];
  if (APISPORTS_KEY) providers.push("api-sports");
  if (FOOTBALL_DATA_TOKEN) providers.push("football-data.org");
  if (THESPORTSDB_KEY || THESPORTSDB_V2_KEY) providers.push("thesportsdb");
  return providers;
}

function toIsoDate(dateObj) {
  return dateObj.toISOString().slice(0, 10);
}

function dateOffsetIso(daysOffset = 0) {
  return toIsoDate(new Date(Date.now() + daysOffset * 86400000));
}

function getCurrentSeasonYear() {
  const now = new Date();
  return now.getMonth() >= 6 ? now.getFullYear() : now.getFullYear() - 1;
}

function canonicalCompetitionName(rawName) {
  const clean = String(rawName || "Football").trim();
  return LEAGUE_CANONICAL_NAMES[clean] || clean;
}

function canonicalTeamKey(name) {
  const s = String(name || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\b(fc|cf|sc|afc|ssc|rc|cd|ud|as|ac|inter|club|atletico)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const aliases = {
    "man city": "manchester city",
    "manchester city": "manchester city",
    "man utd": "manchester united",
    "man united": "manchester united",
    "manchester united": "manchester united",
    spurs: "tottenham hotspur",
    tottenham: "tottenham hotspur",
    "tottenham hotspur": "tottenham hotspur",
    "atletico madrid": "atletico madrid",
    "atletico de madrid": "atletico madrid",
    "athletic bilbao": "athletic club",
    "athletic club": "athletic club",
    "real betis": "real betis",
    betis: "real betis",
    "inter milan": "internazionale",
    internazionale: "internazionale",
    "ac milan": "milan",
    milan: "milan",
    psg: "paris saint germain",
    "paris sg": "paris saint germain",
    "paris saint germain": "paris saint germain",
    "bayern munich": "bayern munchen",
    "bayern munchen": "bayern munchen",
    "borussia dortmund": "borussia dortmund",
    dortmund: "borussia dortmund",
    "brighton hove albion": "brighton",
    brighton: "brighton",
    "wolverhampton wanderers": "wolves",
    wolves: "wolves",
    "newcastle united": "newcastle",
    newcastle: "newcastle",
    "west ham united": "west ham",
    "west ham": "west ham"
  };

  return aliases[s] || s;
}

function formatStatusLabel(status) {
  switch (String(status || "").toUpperCase()) {
    case "FINISHED":
    case "FT":
    case "AET":
    case "PEN":
    case "AWD":
    case "WO":
    case "FULL TIME":
    case "FULL-TIME":
      return "FT";
    case "PAUSED":
    case "HT":
    case "HALF TIME":
    case "HALF-TIME":
      return "HT";
    case "IN_PLAY":
    case "LIVE":
    case "1H":
    case "2H":
    case "ET":
    case "BT":
    case "P":
      return "LIVE";
    case "TIMED":
    case "SCHEDULED":
    case "NS":
      return "UPCOMING";
    case "POSTPONED":
    case "PST":
      return "POSTPONED";
    case "CANCELLED":
    case "CANC":
    case "SUSP":
    case "ABD":
      return "CANCELLED";
    default:
      return status || "SCHEDULED";
  }
}

function statusPriority(statusLabel) {
  if (statusLabel === "FT") return 4;
  if (statusLabel === "LIVE" || statusLabel === "HT") return 3;
  if (statusLabel === "UPCOMING") return 1;
  return 0;
}

function finalizeMatchStatusAndClock(match) {
  const m = { ...match };
  const rawUpper = String(m.rawStatus || "").toUpperCase();

  if (
    m.status === "FT" ||
    ["FT", "AET", "PEN", "AWD", "WO", "FINISHED", "FULL TIME", "FULL-TIME"].includes(rawUpper)
  ) {
    m.status = "FT";
    m.minute = "FT";
    m.clockLabel = "FT";
    return m;
  }

  if (m.status === "HT" || ["HT", "PAUSED", "HALF TIME", "HALF-TIME"].includes(rawUpper)) {
    m.status = "HT";
    m.minute = "HT";
    m.clockLabel = "HT";
    return m;
  }

  if (m.status === "LIVE") {
    const cleanClock = String(m.clockLabel || m.minute || "").trim();
    if (!cleanClock || /^live\s*•\s*1h$/i.test(cleanClock)) {
      m.clockLabel = rawUpper === "2H" ? "LIVE • 2H" : "LIVE";
      m.minute = m.clockLabel;
    }
    return m;
  }

  if (m.status === "UPCOMING") {
    m.minute = "";
    m.clockLabel = "";
  }

  return m;
}

function resolveFootballDataScore(match, side) {
  const score = match.score || {};
  const current = score.current && score.current[side];
  const regular = score.regularTime && score.regularTime[side];
  const full = score.fullTime && score.fullTime[side];
  const half = score.halfTime && score.halfTime[side];

  if (match.status === "FINISHED") return full ?? regular ?? half ?? 0;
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
    return "LIVE";
  }
  return "";
}

function mapFootballDataMatch(match, todayIso) {
  const isLiveOrFinished = ["IN_PLAY", "PAUSED", "FINISHED"].includes(match.status);
  const homeScore = isLiveOrFinished ? resolveFootballDataScore(match, "home") : null;
  const awayScore = isLiveOrFinished ? resolveFootballDataScore(match, "away") : null;
  const kickoff = match.utcDate || null;
  const matchDay = kickoff ? String(kickoff).slice(0, 10) : todayIso;
  const isToday = matchDay === todayIso;
  const clockLabel = buildFootballDataClock(match);

  const goals = Array.isArray(match.goals)
    ? match.goals.map(function (g) {
        return {
          minute: g.minute != null ? String(g.minute) + "'" : "",
          team: (g.team && (g.team.shortName || g.team.name)) || "",
          type: "Goal",
          detail: (g.scorer && g.scorer.name) || "Goal",
          assist: (g.assist && g.assist.name) || ""
        };
      })
    : [];

  return finalizeMatchStatusAndClock({
    id: "fd-" + String(match.id),
    providerId: String(match.id),
    source: "football-data.org",
    competition: canonicalCompetitionName(match.competition && match.competition.name),
    competitionCode: (match.competition && match.competition.code) || "",
    status: formatStatusLabel(match.status),
    rawStatus: match.status || "SCHEDULED",
    minute: clockLabel,
    clockLabel: clockLabel,
    kickoff: kickoff,
    matchDay: matchDay,
    isToday: isToday,
    isSample: false,
    homeTeam: (match.homeTeam && (match.homeTeam.shortName || match.homeTeam.name)) || "Home Team",
    awayTeam: (match.awayTeam && (match.awayTeam.shortName || match.awayTeam.name)) || "Away Team",
    homeTeamId: (match.homeTeam && match.homeTeam.id) || null,
    awayTeamId: (match.awayTeam && match.awayTeam.id) || null,
    homeCrest: (match.homeTeam && match.homeTeam.crest) || "",
    awayCrest: (match.awayTeam && match.awayTeam.crest) || "",
    homeScore: homeScore,
    awayScore: awayScore,
    events: goals
  });
}

function mapApiSportsFixture(item, todayIso) {
  const fixture = item.fixture || {};
  const league = item.league || {};
  const teams = item.teams || {};
  const goals = item.goals || {};
  const st = fixture.status || {};
  const shortStatus = st.short || "NS";

  const isFinished = ["FT", "AET", "PEN", "AWD", "WO"].includes(shortStatus);
  const isLive = !isFinished && ["1H", "2H", "HT", "ET", "BT", "P", "LIVE"].includes(shortStatus);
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
    clockLabel = elapsed ? String(elapsed) + "' • 1H" : "LIVE";
  } else if (shortStatus === "2H") {
    clockLabel = elapsed ? String(elapsed) + "' • 2H" : "LIVE";
  } else if (shortStatus === "ET" || shortStatus === "BT") {
    clockLabel = elapsed ? String(elapsed) + "' • ET" : "ET";
  } else if (shortStatus === "P") {
    clockLabel = "PEN";
  } else if (isLive) {
    clockLabel = elapsed ? String(elapsed) + "'" : "LIVE";
  }

  const rawEvents = Array.isArray(item.events) ? item.events : [];
  const events = rawEvents.map(function (ev) {
    const min = ev.time && ev.time.elapsed != null ? String(ev.time.elapsed) + "'" : "";
    const extra = ev.time && ev.time.extra ? "+" + String(ev.time.extra) : "";
    return {
      minute: min + extra,
      team: (ev.team && ev.team.name) || "",
      type: ev.type || "Event",
      detail: (ev.player && ev.player.name) || ev.detail || "",
      assist: (ev.assist && ev.assist.name) || ""
    };
  });

  return finalizeMatchStatusAndClock({
    id:
      "as-" +
      String(
        fixture.id ??
          ((teams.home && teams.home.name) || "home") +
            "-" +
            ((teams.away && teams.away.name) || "away")
      ),
    providerId: fixture.id != null ? String(fixture.id) : "",
    source: "api-sports",
    competition: canonicalCompetitionName(league.name),
    competitionCode: league.country ? String(league.country).slice(0, 3).toUpperCase() : "FB",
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
    homeTeamId: (teams.home && teams.home.id) || null,
    awayTeamId: (teams.away && teams.away.id) || null,
    homeCrest: (teams.home && teams.home.logo) || "",
    awayCrest: (teams.away && teams.away.logo) || "",
    homeScore: showScore ? (goals.home ?? 0) : null,
    awayScore: showScore ? (goals.away ?? 0) : null,
    events: events
  });
}

function mapTheSportsDbEvent(ev, todayIso) {
  const rawSt = String(ev.strStatus || "").trim();
  const prog = String(ev.strProgress || "").trim();
  const status = formatStatusLabel(
    /ht|halftime|half time/i.test(rawSt) || /ht|halftime|half time/i.test(prog)
      ? "HT"
      : prog || rawSt || "SCHEDULED"
  );
  const isLiveOrFinished = status === "LIVE" || status === "HT" || status === "FT";
  const hRaw = ev.intHomeScore;
  const aRaw = ev.intAwayScore;
  const hasNums =
    hRaw !== null && hRaw !== undefined && hRaw !== "" &&
    aRaw !== null && aRaw !== undefined && aRaw !== "";
  const kickoff =
    ev.strTimestamp ||
    (ev.dateEvent ? `${ev.dateEvent}T${ev.strTime || "00:00:00"}Z` : null);
  const matchDay = kickoff ? String(kickoff).slice(0, 10) : todayIso;
  const clockLabel =
    status === "FT"
      ? "FT"
      : status === "HT"
      ? "HT"
      : status === "LIVE"
      ? prog || "LIVE"
      : "";

  return finalizeMatchStatusAndClock({
    id: "tsdb-" + String(ev.idEvent),
    providerId: ev.idEvent != null ? String(ev.idEvent) : "",
    source: "thesportsdb",
    competition: canonicalCompetitionName(ev.strLeague || "Soccer"),
    competitionCode: ev.strCountry ? String(ev.strCountry).slice(0, 3).toUpperCase() : "SD",
    status: status,
    rawStatus: ev.strStatus || status,
    minute: clockLabel,
    clockLabel: clockLabel,
    kickoff: kickoff,
    matchDay: matchDay,
    isToday: matchDay === todayIso,
    isSample: false,
    homeTeam: ev.strHomeTeam || "Home Team",
    awayTeam: ev.strAwayTeam || "Away Team",
    homeTeamId: ev.idHomeTeam || null,
    awayTeamId: ev.idAwayTeam || null,
    homeCrest: ev.strHomeTeamBadge || "",
    awayCrest: ev.strAwayTeamBadge || "",
    homeScore: isLiveOrFinished && hasNums ? Number(hRaw) : null,
    awayScore: isLiveOrFinished && hasNums ? Number(aRaw) : null,
    events: []
  });
}

function getApiSportsBase() {
  return APISPORTS_BASE.includes("api-sports.io")
    ? APISPORTS_BASE
    : "https://v3.football.api-sports.io";
}

function getFootballDataBase() {
  const base = FOOTBALL_DATA_BASE.includes("football-data.org")
    ? FOOTBALL_DATA_BASE
    : "https://api.football-data.org/v4";
  return base.endsWith("/matches") ? base.replace(/\/matches$/, "") : base;
}

async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json", ...headers },
      signal: ctrl.signal
    });
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error("HTTP " + response.status + ": " + errorText.slice(0, 120));
    }
    return response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function apiSportsGet(endpointPath) {
  return fetchJsonWithTimeout(getApiSportsBase() + endpointPath, {
    "x-apisports-key": APISPORTS_KEY
  });
}

async function footballDataGet(endpointPath) {
  return fetchJsonWithTimeout(getFootballDataBase() + endpointPath, {
    "X-Auth-Token": FOOTBALL_DATA_TOKEN
  });
}

async function fetchApiSportsMatches(yesterdayIso, dateToIso, todayIso) {
  if (!APISPORTS_KEY) return [];
  const list = [];

  try {
    const liveJson = await apiSportsGet("/fixtures?live=all");
    for (const item of liveJson.response || []) {
      list.push(mapApiSportsFixture(item, todayIso));
    }
  } catch (err) {
    console.error("API-Sports live=all error:", err.message);
  }

  try {
    const rangeJson = await apiSportsGet(
      "/fixtures?from=" + encodeURIComponent(yesterdayIso) + "&to=" + encodeURIComponent(dateToIso)
    );
    for (const item of rangeJson.response || []) {
      list.push(mapApiSportsFixture(item, todayIso));
    }
  } catch (err) {
    console.error("API-Sports range error:", err.message);
  }

  return list;
}

async function fetchFootballDataMatches(yesterdayIso, dateToIso, todayIso) {
  if (!FOOTBALL_DATA_TOKEN) return [];
  const rangedPath =
    "/matches?dateFrom=" + encodeURIComponent(yesterdayIso) + "&dateTo=" + encodeURIComponent(dateToIso);
  let json;
  try {
    json = await footballDataGet(rangedPath);
  } catch (err) {
    if (/HTTP (400|403|422)/.test(err.message)) {
      json = await footballDataGet("/matches");
    } else {
      throw err;
    }
  }
  const rawMatches = Array.isArray(json.matches) ? json.matches : [];
  return rawMatches.map(function (m) {
    return mapFootballDataMatch(m, todayIso);
  });
}

async function fetchTheSportsDbMatches(todayIso) {
  const list = [];
  if (THESPORTSDB_V2_KEY) {
    try {
      const v2 = await fetchJsonWithTimeout(`${THESPORTSDB_V2_BASE}/livescore/soccer`, {
        "X-API-KEY": THESPORTSDB_V2_KEY
      });
      for (const ev of v2?.livescore || v2?.events || []) {
        list.push(mapTheSportsDbEvent(ev, todayIso));
      }
    } catch (err) {
      console.error("TheSportsDB v2 livescore error:", err.message);
    }
  }

  const dates = [dateOffsetIso(-1), dateOffsetIso(0), dateOffsetIso(1)];
  const dayCalls = await Promise.allSettled(
    dates.map((d) =>
      fetchJsonWithTimeout(`${THESPORTSDB_V1_BASE}/eventsday.php?d=${encodeURIComponent(d)}&s=Soccer`)
    )
  );
  for (const call of dayCalls) {
    if (call.status === "fulfilled") {
      for (const ev of call.value?.events || []) {
        list.push(mapTheSportsDbEvent(ev, todayIso));
      }
    }
  }
  return list;
}

function matchDedupeKey(m) {
  const dayKey = m.matchDay || "";
  const hKey = canonicalTeamKey(m.homeTeam);
  const aKey = canonicalTeamKey(m.awayTeam);
  return hKey && aKey ? dayKey + "|" + hKey + "|" + aKey : "";
}

function preferMatchCandidate(existing, incoming) {
  if (!existing) return incoming;
  const exPrio = statusPriority(existing.status);
  const inPrio = statusPriority(incoming.status);
  if (inPrio > exPrio) {
    return {
      ...incoming,
      homeCrest: incoming.homeCrest || existing.homeCrest,
      awayCrest: incoming.awayCrest || existing.awayCrest,
      events: incoming.events && incoming.events.length ? incoming.events : existing.events
    };
  }
  if (inPrio === exPrio) {
    const exHasScores = existing.homeScore !== null && existing.awayScore !== null;
    const inHasScores = incoming.homeScore !== null && incoming.awayScore !== null;
    if (inHasScores && !exHasScores) {
      return {
        ...incoming,
        homeCrest: incoming.homeCrest || existing.homeCrest,
        awayCrest: incoming.awayCrest || existing.awayCrest,
        events: incoming.events && incoming.events.length ? incoming.events : existing.events
      };
    }
    return {
      ...existing,
      homeCrest: existing.homeCrest || incoming.homeCrest,
      awayCrest: existing.awayCrest || incoming.awayCrest,
      clockLabel: incoming.clockLabel || existing.clockLabel,
      minute: incoming.minute || existing.minute,
      events: existing.events && existing.events.length ? existing.events : incoming.events
    };
  }
  return {
    ...existing,
    homeCrest: existing.homeCrest || incoming.homeCrest,
    awayCrest: existing.awayCrest || incoming.awayCrest,
    events: existing.events && existing.events.length ? existing.events : incoming.events
  };
}

function applyMonotonicGuard(match) {
  const normalized = finalizeMatchStatusAndClock(match);
  const key = matchDedupeKey(normalized) || normalized.id;
  const prev = lastKnownMatchStates.get(key);
  if (!prev) {
    lastKnownMatchStates.set(key, normalized);
    return normalized;
  }

  const prevPrio = statusPriority(prev.status);
  const curPrio = statusPriority(normalized.status);
  let guarded = { ...normalized };

  if (
    curPrio < prevPrio &&
    prev.matchDay === guarded.matchDay &&
    !(prev.status !== "FT" && guarded.status === "FT")
  ) {
    guarded = {
      ...guarded,
      status: prev.status,
      rawStatus: prev.rawStatus,
      minute: prev.minute,
      clockLabel: prev.clockLabel,
      homeScore: prev.homeScore,
      awayScore: prev.awayScore,
      events: guarded.events && guarded.events.length ? guarded.events : prev.events
    };
  } else if (
    (guarded.status === "LIVE" || guarded.status === "HT" || guarded.status === "FT") &&
    (guarded.homeScore === null || guarded.awayScore === null) &&
    prev.homeScore !== null &&
    prev.awayScore !== null
  ) {
    guarded = {
      ...guarded,
      homeScore: prev.homeScore,
      awayScore: prev.awayScore
    };
  }

  guarded = finalizeMatchStatusAndClock(guarded);
  lastKnownMatchStates.set(key, guarded);
  return guarded;
}

function mergeMatches(...lists) {
  const byKey = new Map();
  const unkeyed = [];

  for (const arr of lists) {
    if (!Array.isArray(arr)) continue;
    for (const m of arr) {
      const key = matchDedupeKey(m);
      if (!key) {
        unkeyed.push(m);
        continue;
      }
      byKey.set(key, preferMatchCandidate(byKey.get(key), m));
    }
  }

  return [...byKey.values(), ...unkeyed].map(applyMonotonicGuard);
}

function broadcastSse(eventName, payload) {
  const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(msg);
    } catch (_) {
      sseClients.delete(client);
    }
  }
}

async function fetchCombinedMatches() {
  const nowDate = new Date();
  const todayIso = toIsoDate(nowDate);
  const yesterdayIso = toIsoDate(new Date(nowDate.getTime() - 24 * 60 * 60 * 1000));
  const dateToIso = toIsoDate(new Date(nowDate.getTime() + 2 * 24 * 60 * 60 * 1000));

  const [asRes, fdRes, tsRes] = await Promise.allSettled([
    fetchApiSportsMatches(yesterdayIso, dateToIso, todayIso),
    fetchFootballDataMatches(yesterdayIso, dateToIso, todayIso),
    fetchTheSportsDbMatches(todayIso)
  ]);

  const apiSportsList = asRes.status === "fulfilled" ? asRes.value : [];
  const footballDataList = fdRes.status === "fulfilled" ? fdRes.value : [];
  const tsdbList = tsRes.status === "fulfilled" ? tsRes.value : [];

  const combined = mergeMatches(apiSportsList, footballDataList, tsdbList);
  const liveMatches = combined.filter(function (m) {
    return m.status === "LIVE" || m.status === "HT";
  });
  const todayMatches = combined.filter(function (m) {
    return m.isToday;
  });

  return {
    providers: getConfiguredProviders(),
    todayIso: todayIso,
    liveCount: liveMatches.length,
    todayCount: todayMatches.length,
    totalCount: combined.length,
    matches: combined
  };
}

async function refreshMatchesCache(force = false) {
  const now = Date.now();
  if (!force && matchesCache.data && now - matchesCache.updatedAt < CACHE_TTL_MS) {
    return { ...matchesCache.data, cached: true };
  }
  if (inflightMatchesPromise) {
    return inflightMatchesPromise;
  }

  inflightMatchesPromise = (async () => {
    try {
      const result = await fetchCombinedMatches();
      const hasMatches = result.matches.length > 0;
      const providerLabel = result.providers.join(" + ") || "combined";
      const payload = {
        mode: result.liveCount > 0 ? providerLabel + "-live" : hasMatches ? providerLabel + "-window" : "no-matches",
        provider: providerLabel,
        providers: result.providers,
        requiresToken: !hasConfiguredProvider() && !hasMatches,
        isSample: false,
        cached: false,
        updatedAt: Date.now(),
        today: result.todayIso,
        liveCount: result.liveCount,
        todayCount: result.todayCount,
        count: result.matches.length,
        matches: result.matches
      };
      matchesCache = { updatedAt: Date.now(), data: payload };
      broadcastSse("matches", payload);
      return payload;
    } catch (err) {
      console.error("Error fetching matches:", err.message);
      if (matchesCache.data) {
        return { ...matchesCache.data, cached: true, staleWarning: err.message };
      }
      return {
        mode: "error",
        provider: getConfiguredProviders().join(" + ") || "none",
        requiresToken: false,
        isSample: false,
        cached: false,
        error: err.message,
        liveCount: 0,
        todayCount: 0,
        count: 0,
        matches: []
      };
    } finally {
      inflightMatchesPromise = null;
    }
  })();

  return inflightMatchesPromise;
}

async function fetchStandingsCombined(code) {
  const cleanCode = String(code || "PL").toUpperCase();

  if (APISPORTS_KEY) {
    try {
      const leagueId = LEAGUE_TO_APISPORTS_ID[cleanCode] || 39;
      const season = getCurrentSeasonYear();
      const json = await apiSportsGet(
        "/standings?league=" +
          encodeURIComponent(String(leagueId)) +
          "&season=" +
          encodeURIComponent(String(season))
      );
      const table =
        (json.response &&
          json.response[0] &&
          json.response[0].league &&
          json.response[0].league.standings &&
          json.response[0].league.standings[0]) ||
        [];
      if (table.length) {
        return table.slice(0, 20).map(function (row) {
          return {
            pos: row.rank,
            team: (row.team && row.team.name) || "Team",
            teamId: (row.team && row.team.id) || null,
            crest: (row.team && row.team.logo) || "",
            played: (row.all && row.all.played) ?? 0,
            win: (row.all && row.all.win) ?? 0,
            draw: (row.all && row.all.draw) ?? 0,
            loss: (row.all && row.all.lose) ?? 0,
            form: row.form || "",
            gd: row.goalsDiff >= 0 ? "+" + String(row.goalsDiff) : String(row.goalsDiff ?? 0),
            pts: row.points ?? 0
          };
        });
      }
    } catch (_) {}
  }

  if (FOOTBALL_DATA_TOKEN) {
    const json = await footballDataGet(
      "/competitions/" + encodeURIComponent(cleanCode) + "/standings"
    );
    const totalBlock =
      (json.standings || []).find(function (s) {
        return s.type === "TOTAL";
      }) || (json.standings && json.standings[0]);
    const table = (totalBlock && totalBlock.table) || [];
    return table.slice(0, 20).map(function (row) {
      return {
        pos: row.position,
        team: (row.team && (row.team.shortName || row.team.name)) || "Team",
        teamId: (row.team && row.team.id) || null,
        crest: (row.team && row.team.crest) || "",
        played: row.playedGames ?? 0,
        win: row.won ?? 0,
        draw: row.draw ?? 0,
        loss: row.lost ?? 0,
        form: row.form || "",
        gd:
          row.goalDifference >= 0
            ? "+" + String(row.goalDifference)
            : String(row.goalDifference ?? 0),
        pts: row.points ?? 0
      };
    });
  }

  return [];
}

async function fetchScorersCombined(code) {
  const cleanCode = String(code || "PL").toUpperCase();

  if (APISPORTS_KEY) {
    try {
      const leagueId = LEAGUE_TO_APISPORTS_ID[cleanCode] || 39;
      const season = getCurrentSeasonYear();
      const json = await apiSportsGet(
        "/players/topscorers?league=" +
          encodeURIComponent(String(leagueId)) +
          "&season=" +
          encodeURIComponent(String(season))
      );
      const list = Array.isArray(json.response) ? json.response : [];
      if (list.length) {
        return list.slice(0, 15).map(function (entry) {
          const p = entry.player || {};
          const st = (entry.statistics && entry.statistics[0]) || {};
          return {
            id: String(p.id || p.name),
            name: p.name || "Player",
            nationality: p.nationality || "",
            age: p.age ?? null,
            photoUrl: p.photo || (p.id ? `https://media.api-sports.io/football/players/${p.id}.png` : ""),
            team: (st.team && st.team.name) || "Club",
            teamCrest: (st.team && st.team.logo) || "",
            pos: (st.games && st.games.position) || "FWD",
            goals: (st.goals && st.goals.total) ?? 0,
            assists: (st.goals && st.goals.assists) ?? 0,
            apps: (st.games && st.games.appearences) ?? 0,
            rating: st.games && st.games.rating ? Number(st.games.rating).toFixed(1) : "-"
          };
        });
      }
    } catch (_) {}
  }

  if (FOOTBALL_DATA_TOKEN) {
    const json = await footballDataGet(
      "/competitions/" + encodeURIComponent(cleanCode) + "/scorers"
    );
    const scorers = Array.isArray(json.scorers) ? json.scorers : [];
    return scorers.slice(0, 15).map(function (row) {
      const p = row.player || {};
      const t = row.team || {};
      return {
        id: String(p.id || p.name),
        name: p.name || "Player",
        nationality: p.nationality || "",
        age: null,
        photoUrl: "",
        team: t.shortName || t.name || "Club",
        teamCrest: t.crest || "",
        pos: p.section || "FWD",
        goals: row.goals ?? 0,
        assists: row.assists ?? 0,
        apps: row.playedMatches ?? 0,
        rating: "-"
      };
    });
  }

  return [];
}

async function fetchTeamsCombined(code) {
  const cleanCode = String(code || "PL").toUpperCase();

  if (APISPORTS_KEY) {
    try {
      const leagueId = LEAGUE_TO_APISPORTS_ID[cleanCode] || 39;
      const season = getCurrentSeasonYear();
      const json = await apiSportsGet(
        "/teams?league=" +
          encodeURIComponent(String(leagueId)) +
          "&season=" +
          encodeURIComponent(String(season))
      );
      const list = Array.isArray(json.response) ? json.response : [];
      if (list.length) {
        return list.map(function (entry) {
          const tm = entry.team || {};
          const vn = entry.venue || {};
          return {
            id: String(tm.id || tm.name),
            name: tm.name || "Club",
            code: tm.code || "",
            country: tm.country || "",
            founded: tm.founded ?? null,
            crest: tm.logo || "",
            venue: vn.name || "",
            city: vn.city || "",
            leagueCode: cleanCode
          };
        });
      }
    } catch (_) {}
  }

  if (FOOTBALL_DATA_TOKEN) {
    const json = await footballDataGet(
      "/competitions/" + encodeURIComponent(cleanCode) + "/teams"
    );
    const teams = Array.isArray(json.teams) ? json.teams : [];
    return teams.map(function (tm) {
      return {
        id: String(tm.id || tm.name),
        name: tm.shortName || tm.name || "Club",
        code: tm.tla || "",
        country: (tm.area && tm.area.name) || "",
        founded: tm.founded ?? null,
        crest: tm.crest || "",
        venue: tm.venue || "",
        city: "",
        leagueCode: cleanCode
      };
    });
  }

  return [];
}

async function fetchMatchDetailBundle(matchId) {
  const cleanId = String(matchId || "").trim();
  const cachedMatch =
    matchesCache.data && Array.isArray(matchesCache.data.matches)
      ? matchesCache.data.matches.find(function (m) {
          return String(m.id) === cleanId;
        })
      : null;

  const detail = {
    id: cleanId,
    events: cachedMatch && Array.isArray(cachedMatch.events) ? cachedMatch.events : [],
    statistics: [],
    lineups: [],
    h2h: []
  };

  if (cleanId.startsWith("as-") && APISPORTS_KEY) {
    const fixtureId = cleanId.replace(/^as-/, "").split("-")[0];
    if (/^\d+$/.test(fixtureId)) {
      const [evRes, stRes, luRes] = await Promise.allSettled([
        apiSportsGet("/fixtures/events?fixture=" + encodeURIComponent(fixtureId)),
        apiSportsGet("/fixtures/statistics?fixture=" + encodeURIComponent(fixtureId)),
        apiSportsGet("/fixtures/lineups?fixture=" + encodeURIComponent(fixtureId))
      ]);

      if (evRes.status === "fulfilled" && Array.isArray(evRes.value.response)) {
        detail.events = evRes.value.response.map(function (ev) {
          const min = ev.time && ev.time.elapsed != null ? String(ev.time.elapsed) + "'" : "";
          const extra = ev.time && ev.time.extra ? "+" + String(ev.time.extra) : "";
          return {
            minute: min + extra,
            team: (ev.team && ev.team.name) || "",
            type: ev.type || "Event",
            detail: ev.detail || (ev.player && ev.player.name) || "",
            player: (ev.player && ev.player.name) || "",
            assist: (ev.assist && ev.assist.name) || ""
          };
        });
      }

      if (stRes.status === "fulfilled" && Array.isArray(stRes.value.response)) {
        detail.statistics = stRes.value.response.map(function (teamBlock) {
          const statsMap = {};
          (teamBlock.statistics || []).forEach(function (s) {
            if (s && s.type) statsMap[s.type] = s.value ?? 0;
          });
          return {
            team: (teamBlock.team && teamBlock.team.name) || "Team",
            crest: (teamBlock.team && teamBlock.team.logo) || "",
            stats: statsMap
          };
        });
      }

      if (luRes.status === "fulfilled" && Array.isArray(luRes.value.response)) {
        detail.lineups = luRes.value.response.map(function (lu) {
          return {
            team: (lu.team && lu.team.name) || "Team",
            formation: lu.formation || "",
            coach: (lu.coach && lu.coach.name) || "",
            startXI: (lu.startXI || [])
              .map(function (x) {
                return x.player ? (x.player.number ? x.player.number + ". " : "") + x.player.name : "";
              })
              .filter(Boolean),
            substitutes: (lu.substitutes || [])
              .slice(0, 7)
              .map(function (x) {
                return x.player ? x.player.name : "";
              })
              .filter(Boolean)
          };
        });
      }

      const hId = cachedMatch && cachedMatch.homeTeamId;
      const aId = cachedMatch && cachedMatch.awayTeamId;
      if (hId && aId) {
        try {
          const h2hJson = await apiSportsGet(
            "/fixtures/headtohead?h2h=" + encodeURIComponent(String(hId) + "-" + String(aId)) + "&last=5"
          );
          detail.h2h = (h2hJson.response || []).map(function (item) {
            return {
              date: (item.fixture && item.fixture.date && String(item.fixture.date).slice(0, 10)) || "",
              competition: canonicalCompetitionName(item.league && item.league.name),
              homeTeam: (item.teams && item.teams.home && item.teams.home.name) || "Home",
              awayTeam: (item.teams && item.teams.away && item.teams.away.name) || "Away",
              homeScore: (item.goals && item.goals.home) ?? 0,
              awayScore: (item.goals && item.goals.away) ?? 0
            };
          });
        } catch (_) {}
      }
    }
  } else if (cleanId.startsWith("fd-") && FOOTBALL_DATA_TOKEN) {
    const fdMatchId = cleanId.replace(/^fd-/, "");
    if (/^\d+$/.test(fdMatchId)) {
      const [mRes, h2hRes] = await Promise.allSettled([
        footballDataGet("/matches/" + encodeURIComponent(fdMatchId)),
        footballDataGet("/matches/" + encodeURIComponent(fdMatchId) + "/head2head?limit=5")
      ]);

      if (mRes.status === "fulfilled" && mRes.value) {
        const mv = mRes.value;
        if (Array.isArray(mv.goals) && mv.goals.length) {
          detail.events = mv.goals.map(function (g) {
            return {
              minute: g.minute != null ? String(g.minute) + "'" : "",
              team: (g.team && (g.team.shortName || g.team.name)) || "",
              type: "Goal",
              detail: (g.scorer && g.scorer.name) || "Goal",
              player: (g.scorer && g.scorer.name) || "",
              assist: (g.assist && g.assist.name) || ""
            };
          });
        }
        const sides = [mv.homeTeam, mv.awayTeam].filter(Boolean);
        detail.lineups = sides
          .filter(function (sideObj) {
            return Array.isArray(sideObj.lineup) && sideObj.lineup.length;
          })
          .map(function (sideObj) {
            return {
              team: sideObj.shortName || sideObj.name || "Team",
              formation: sideObj.formation || "",
              coach: (sideObj.coach && sideObj.coach.name) || "",
              startXI: sideObj.lineup
                .map(function (p) {
                  return p.name || "";
                })
                .filter(Boolean),
              substitutes: (sideObj.bench || [])
                .slice(0, 7)
                .map(function (p) {
                  return p.name || "";
                })
                .filter(Boolean)
            };
          });
      }

      if (h2hRes.status === "fulfilled" && h2hRes.value && Array.isArray(h2hRes.value.matches)) {
        detail.h2h = h2hRes.value.matches.map(function (item) {
          const ft = (item.score && item.score.fullTime) || {};
          return {
            date: item.utcDate ? String(item.utcDate).slice(0, 10) : "",
            competition: canonicalCompetitionName(item.competition && item.competition.name),
            homeTeam: (item.homeTeam && (item.homeTeam.shortName || item.homeTeam.name)) || "Home",
            awayTeam: (item.awayTeam && (item.awayTeam.shortName || item.awayTeam.name)) || "Away",
            homeScore: ft.home ?? 0,
            awayScore: ft.away ?? 0
          };
        });
      }
    }
  } else if (cleanId.startsWith("tsdb-")) {
    const evId = cleanId.replace(/^tsdb-/, "");
    if (/^\d+$/.test(evId)) {
      try {
        const tsJson = await fetchJsonWithTimeout(
          `${THESPORTSDB_V1_BASE}/lookupevent.php?id=${encodeURIComponent(evId)}`
        );
        const ev = Array.isArray(tsJson?.events) ? tsJson.events[0] : null;
        if (ev) {
          const goalsList = [];
          if (ev.strHomeGoalDetails) {
            ev.strHomeGoalDetails.split(";").forEach((g) => {
              const t = g.trim();
              if (t) goalsList.push({ minute: "", team: ev.strHomeTeam || "Home", type: "Goal", detail: t, assist: "" });
            });
          }
          if (ev.strAwayGoalDetails) {
            ev.strAwayGoalDetails.split(";").forEach((g) => {
              const t = g.trim();
              if (t) goalsList.push({ minute: "", team: ev.strAwayTeam || "Away", type: "Goal", detail: t, assist: "" });
            });
          }
          if (goalsList.length) detail.events = goalsList;
        }
      } catch (_) {}
    }
  }

  return detail;
}

app.use(cors());
app.use(express.static(path.join(__dirname)));

app.get("/api/health", function (req, res) {
  const providers = getConfiguredProviders();

  res.json({
    ok: true,
    service: "M SCORE",
    provider: providers.length ? providers.join(" + ") : "unconfigured",
    providers: providers,
    pollSeconds: Math.round(CACHE_TTL_MS / 1000),
    hasApiSportsKey: Boolean(APISPORTS_KEY),
    hasFootballDataToken: Boolean(FOOTBALL_DATA_TOKEN),
    hasTheSportsDb: Boolean(THESPORTSDB_KEY || THESPORTSDB_V2_KEY),
    hasToken: providers.length > 0,
    cacheAgeSeconds: matchesCache.updatedAt
      ? Math.floor((Date.now() - matchesCache.updatedAt) / 1000)
      : null
  });
});

app.get("/api/stream", async function (req, res) {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  sseClients.add(res);
  const keepAlive = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch (_) {
      clearInterval(keepAlive);
      sseClients.delete(res);
    }
  }, 20000);

  try {
    const initial = await refreshMatchesCache(false);
    res.write(`event: matches\ndata: ${JSON.stringify(initial)}\n\n`);
  } catch (_) {}

  req.on("close", () => {
    clearInterval(keepAlive);
    sseClients.delete(res);
  });
});

app.get("/api/player-photo", async function (req, res) {
  const name = String(req.query.name || "").trim();
  const team = String(req.query.team || "").trim();
  if (!name) {
    return res.json({ ok: false, photoUrl: "", error: "Missing player name" });
  }

  const cacheKey = `${name.toLowerCase()}|${team.toLowerCase()}`;
  const cached = playerPhotoCache.get(cacheKey);
  if (cached && Date.now() - cached.updatedAt < PLAYER_PHOTO_TTL_MS) {
    return res.json({ ok: Boolean(cached.data.photoUrl), cached: true, ...cached.data });
  }

  let photoUrl = "";
  let source = "";

  if (APISPORTS_KEY) {
    try {
      const q = encodeURIComponent(name);
      const data = await apiSportsGet(`/players?search=${q}`);
      const first = Array.isArray(data?.response) ? data.response[0] : null;
      if (first?.player?.photo) {
        photoUrl = first.player.photo;
        source = "api-sports";
      } else if (first?.player?.id) {
        photoUrl = `https://media.api-sports.io/football/players/${first.player.id}.png`;
        source = "api-sports";
      }
    } catch (err) {
      console.error("API-Sports player photo error:", err.message);
    }
  }

  if (!photoUrl) {
    try {
      const q = encodeURIComponent(name.replace(/\s+/g, "_"));
      const tsdb = await fetchJsonWithTimeout(`${THESPORTSDB_V1_BASE}/searchplayers.php?p=${q}`);
      const player = Array.isArray(tsdb?.player)
        ? tsdb.player.find((p) => !p.strSport || p.strSport.toLowerCase() === "soccer") || tsdb.player[0]
        : null;
      const thumb = player?.strCutout || player?.strThumb || "";
      if (thumb) {
        photoUrl = thumb;
        source = "thesportsdb";
      }
    } catch (err) {
      console.error("TheSportsDB player photo error:", err.message);
    }
  }

  const payload = { name, photoUrl, source };
  playerPhotoCache.set(cacheKey, { updatedAt: Date.now(), data: payload });
  return res.json({ ok: Boolean(photoUrl), cached: false, ...payload });
});

app.get("/api/match/:id", async function (req, res) {
  const cleanId = String(req.params.id || "").trim();
  const now = Date.now();
  const cached = matchDetailCache.get(cleanId);
  if (cached && now - cached.updatedAt < MATCH_DETAIL_TTL_MS) {
    return res.json({ ok: true, cached: true, detail: cached.detail });
  }
  try {
    const detail = await fetchMatchDetailBundle(cleanId);
    matchDetailCache.set(cleanId, { updatedAt: now, detail: detail });
    return res.json({ ok: true, cached: false, detail: detail });
  } catch (err) {
    return res.json({
      ok: false,
      error: err.message,
      detail: cached ? cached.detail : { id: cleanId, events: [], statistics: [], lineups: [], h2h: [] }
    });
  }
});

app.get("/api/standings", async function (req, res) {
  const code = String(req.query.code || "PL").toUpperCase();
  const now = Date.now();
  const cached = standingsCache.get(code);
  if (cached && now - cached.updatedAt < STANDINGS_TTL_MS) {
    return res.json({ ok: true, code: code, cached: true, table: cached.table });
  }
  if (!hasConfiguredProvider()) {
    return res.json({
      ok: false,
      code: code,
      table: [],
      requiresToken: true,
      message: "Set API_FOOTBALL_KEY or FOOTBALL_DATA_TOKEN to load live standings."
    });
  }
  try {
    const table = await fetchStandingsCombined(code);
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
    return res.json({ ok: true, code: code, cached: true, scorers: cached.scorers });
  }
  if (!hasConfiguredProvider()) {
    return res.json({
      ok: false,
      code: code,
      scorers: [],
      requiresToken: true,
      message: "Set API_FOOTBALL_KEY or FOOTBALL_DATA_TOKEN to load player statistics."
    });
  }
  try {
    const scorers = await fetchScorersCombined(code);
    scorersCache.set(code, { updatedAt: now, scorers: scorers });
    return res.json({ ok: true, code: code, cached: false, scorers: scorers });
  } catch (err) {
    return res.json({
      ok: false,
      code: code,
      error: err.message,
      scorers: cached ? cached.scorers : []
    });
  }
});

app.get("/api/teams", async function (req, res) {
  const code = String(req.query.code || "PL").toUpperCase();
  const now = Date.now();
  const cached = teamsCache.get(code);
  if (cached && now - cached.updatedAt < TEAMS_TTL_MS) {
    return res.json({ ok: true, code: code, cached: true, teams: cached.teams });
  }
  if (!hasConfiguredProvider()) {
    return res.json({
      ok: false,
      code: code,
      teams: [],
      requiresToken: true,
      message: "Set API_FOOTBALL_KEY or FOOTBALL_DATA_TOKEN to load club profiles."
    });
  }
  try {
    const teams = await fetchTeamsCombined(code);
    teamsCache.set(code, { updatedAt: now, teams: teams });
    return res.json({ ok: true, code: code, cached: false, teams: teams });
  } catch (err) {
    return res.json({
      ok: false,
      code: code,
      error: err.message,
      teams: cached ? cached.teams : []
    });
  }
});

app.get("/api/matches/live", async function (req, res) {
  const force = req.query.force === "1";
  const payload = await refreshMatchesCache(force);
  return res.json(payload);
});

app.use(function (req, res) {
  res.sendFile(path.join(__dirname, "index.html"));
});

setInterval(() => {
  if (hasConfiguredProvider() || sseClients.size > 0) {
    refreshMatchesCache(true).catch(() => {});
  }
}, CACHE_TTL_MS);

app.listen(PORT, function () {
  console.log("M SCORE backend running on http://localhost:" + PORT);
});
