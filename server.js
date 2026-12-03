require("dotenv").config();
const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

const GOAL_API_KEY = (
  process.env.GOAL_API_KEY ||
  process.env.GOALAPI_KEY ||
  ""
).trim();

const GOAL_API_BASE = (
  process.env.GOAL_API_BASE || "https://api.goal-api.com/v1"
)
  .trim()
  .replace(/\/+$/, "");

const GOAL_WS_URL = (
  process.env.GOAL_WS_URL || "wss://api.goal-api.com/ws"
).trim();

const THESPORTSDB_KEY = (process.env.THESPORTSDB_KEY || "123").trim();
const THESPORTSDB_V1_BASE = (
  process.env.THESPORTSDB_V1_BASE ||
  `https://www.thesportsdb.com/api/v1/json/${THESPORTSDB_KEY}`
)
  .trim()
  .replace(/\/+$/, "");

const POLL_SECONDS = Math.max(
  10,
  Number(process.env.POLL_INTERVAL_SECONDS || process.env.CACHE_SECONDS || 40)
);
const CACHE_TTL_MS = POLL_SECONDS * 1000;
const PLAYER_PHOTO_TTL_MS = 24 * 60 * 60 * 1000;

const LEAGUE_CANONICAL_NAMES = {
  "Primera Division": "La Liga",
  "Primeira Liga": "Liga Portugal",
  Championship: "EFL Championship",
  "UEFA Champions League": "Champions League",
  "Campeonato Brasileiro Serie A": "Brasileirao"
};

const matchesByKey = new Map();
const lastKnownMatchStates = new Map();
const playerPhotoCache = new Map();
const sseClients = new Set();

let matchesCache = { updatedAt: 0, data: null };
let inflightRefreshPromise = null;
let wsClient = null;
let wsConnected = false;
let wsReconnectTimer = null;
let wsPingTimer = null;
let lastWsError = null;
let lastWsUpdateAt = null;

function getConfiguredProviders() {
  const providers = [];
  if (GOAL_API_KEY) providers.push("goal-api");
  if (THESPORTSDB_KEY) providers.push("thesportsdb");
  return providers;
}

function toIsoDate(dateObj) {
  return dateObj.toISOString().slice(0, 10);
}

function dateOffsetIso(daysOffset = 0) {
  return toIsoDate(new Date(Date.now() + daysOffset * 86400000));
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
    case "ENDED":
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
    ["FT", "AET", "PEN", "AWD", "WO", "FINISHED", "FULL TIME", "FULL-TIME", "ENDED"].includes(rawUpper)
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

function matchDedupeKey(m) {
  const dayKey = m.matchDay || "";
  const hKey = canonicalTeamKey(m.homeTeam);
  const aKey = canonicalTeamKey(m.awayTeam);
  return hKey && aKey ? dayKey + "|" + hKey + "|" + aKey : m.id;
}

function applyMonotonicGuard(match) {
  const normalized = finalizeMatchStatusAndClock(match);
  const key = matchDedupeKey(normalized);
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

  guarded.homeCrest = guarded.homeCrest || prev.homeCrest || "";
  guarded.awayCrest = guarded.awayCrest || prev.awayCrest || "";
  guarded.events = guarded.events && guarded.events.length ? guarded.events : prev.events || [];

  guarded = finalizeMatchStatusAndClock(guarded);
  lastKnownMatchStates.set(key, guarded);
  return guarded;
}

function extractArray(payload, keys = ["data", "fixtures", "matches", "events"]) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  for (const k of keys) {
    if (Array.isArray(payload[k])) return payload[k];
  }
  if (payload.data && typeof payload.data === "object") {
    for (const k of keys) {
      if (Array.isArray(payload.data[k])) return payload.data[k];
    }
  }
  return [];
}

function mapGoalMatch(item, todayIso) {
  const homeObj = item.homeTeam || item.home || {};
  const awayObj = item.awayTeam || item.away || {};
  const leagueObj = item.league || item.competition || {};

  const period = String(item.matchPeriod || item.period || "").toUpperCase();
  const rawSt = String(
    item.status || item.matchStatus || item.state || period || "SCHEDULED"
  ).toUpperCase();

  const isFinished =
    ["FT", "AET", "PEN", "AWD", "WO", "FINISHED", "FULL TIME", "FULL-TIME", "ENDED"].includes(rawSt) ||
    ["FT", "FINISHED", "ENDED"].includes(period);
  const isHalfTime =
    !isFinished && (["HT", "PAUSED", "HALF TIME", "HALF-TIME"].includes(rawSt) || period === "HT");
  const isLive =
    !isFinished &&
    !isHalfTime &&
    ["LIVE", "IN_PLAY", "1H", "2H", "ET", "BT", "P"].includes(rawSt);

  const status = isFinished ? "FT" : isHalfTime ? "HT" : isLive ? "LIVE" : formatStatusLabel(rawSt);
  const showScore = status === "LIVE" || status === "HT" || status === "FT";

  const elapsedNum =
    item.matchMinute ?? item.matchElapsed ?? item.minute ?? item.elapsed ?? null;
  const extraStr = item.matchExtra ? "+" + String(item.matchExtra) : "";

  let clockLabel = "";
  if (status === "FT") {
    clockLabel = "FT";
  } else if (status === "HT") {
    clockLabel = "HT";
  } else if (status === "LIVE") {
    if (elapsedNum !== null && elapsedNum !== undefined && String(elapsedNum).trim() !== "") {
      const halfTag = period === "1H" || period === "2H" ? " • " + period : "";
      clockLabel = String(elapsedNum).replace(/'$/, "") + "'" + extraStr + halfTag;
    } else if (period === "1H" || period === "2H") {
      clockLabel = "LIVE • " + period;
    } else {
      clockLabel = "LIVE";
    }
  }

  const kickoff = item.kickoff || item.kickoffUtc || item.startTime || item.utcDate || item.date || null;
  const matchDay = kickoff ? String(kickoff).slice(0, 10) : todayIso;

  const hScoreRaw =
    item.homeScore ??
    item.goalsHome ??
    (item.score && (item.score.home ?? item.score.fullTime?.home ?? item.score.current?.home)) ??
    homeObj.score;
  const aScoreRaw =
    item.awayScore ??
    item.goalsAway ??
    (item.score && (item.score.away ?? item.score.fullTime?.away ?? item.score.current?.away)) ??
    awayObj.score;

  const rawEvents = Array.isArray(item.events) ? item.events : Array.isArray(item.goals) ? item.goals : [];
  const events = rawEvents.map(function (ev) {
    const min = ev.minute != null ? String(ev.minute) + "'" : ev.time ? String(ev.time) : "";
    return {
      minute: min,
      team: (ev.team && (ev.team.name || ev.team)) || ev.teamName || "",
      type: ev.type || "Goal",
      detail: ev.detail || ev.playerName || (ev.player && ev.player.name) || "Event",
      assist: ev.assistName || (ev.assist && ev.assist.name) || ""
    };
  });

  return finalizeMatchStatusAndClock({
    id:
      "ga-" +
      String(
        item.id ||
          item.matchId ||
          item.fixtureId ||
          `${homeObj.name || "home"}-${awayObj.name || "away"}`
      ),
    providerId: String(item.id || item.matchId || item.fixtureId || ""),
    source: "goal-api",
    competition: canonicalCompetitionName(
      leagueObj.name || item.leagueName || item.competitionName || "Football"
    ),
    competitionCode: String(leagueObj.code || leagueObj.countryCode || "GA")
      .slice(0, 3)
      .toUpperCase(),
    status: status,
    rawStatus: rawSt,
    minute: clockLabel,
    clockLabel: clockLabel,
    kickoff: kickoff,
    matchDay: matchDay,
    isToday: matchDay === todayIso,
    isSample: false,
    homeTeam: homeObj.name || homeObj.shortName || item.homeTeamName || "Home Team",
    awayTeam: awayObj.name || awayObj.shortName || item.awayTeamName || "Away Team",
    homeTeamId: homeObj.id || item.homeTeamId || null,
    awayTeamId: awayObj.id || item.awayTeamId || null,
    homeCrest: homeObj.logo || homeObj.crest || homeObj.badge || "",
    awayCrest: awayObj.logo || awayObj.crest || awayObj.badge || "",
    homeScore: showScore ? (hScoreRaw ?? 0) : null,
    awayScore: showScore ? (aScoreRaw ?? 0) : null,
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
    hRaw !== null &&
    hRaw !== undefined &&
    hRaw !== "" &&
    aRaw !== null &&
    aRaw !== undefined &&
    aRaw !== "";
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

function getMatchesSnapshot(cachedFlag = true) {
  const todayIso = toIsoDate(new Date());
  const list = [...matchesByKey.values()];
  const liveMatches = list.filter((m) => m.status === "LIVE" || m.status === "HT");
  const todayMatches = list.filter((m) => m.isToday);
  const providers = getConfiguredProviders();
  const providerLabel = providers.join(" + ") || "goal-api + thesportsdb";

  return {
    mode:
      liveMatches.length > 0
        ? providerLabel + "-live"
        : list.length > 0
        ? providerLabel + "-window"
        : "no-matches",
    provider: providerLabel,
    providers: providers,
    pollSeconds: POLL_SECONDS,
    wsConnected: wsConnected,
    lastWsUpdateAt: lastWsUpdateAt,
    requiresToken: !GOAL_API_KEY && list.length === 0,
    isSample: false,
    cached: cachedFlag,
    updatedAt: matchesCache.updatedAt || lastWsUpdateAt || Date.now(),
    today: todayIso,
    liveCount: liveMatches.length,
    todayCount: todayMatches.length,
    count: list.length,
    matches: list
  };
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

function upsertMatches(mappedItems) {
  let touched = 0;
  for (const item of mappedItems) {
    if (!item) continue;
    const guarded = applyMonotonicGuard(item);
    const key = matchDedupeKey(guarded);
    matchesByKey.set(key, guarded);
    touched += 1;
  }
  return touched;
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

async function goalApiGet(endpointPath) {
  return fetchJsonWithTimeout(GOAL_API_BASE + endpointPath, {
    Authorization: "Bearer " + GOAL_API_KEY
  });
}

async function pollAllLeaguesMatches(todayIso) {
  const collected = [];

  if (GOAL_API_KEY) {
    const [liveRes, todayRes] = await Promise.allSettled([
      goalApiGet("/fixtures/live"),
      goalApiGet(`/fixtures?date=${encodeURIComponent(todayIso)}`)
    ]);

    if (liveRes.status === "fulfilled") {
      for (const item of extractArray(liveRes.value, ["data", "fixtures", "matches"])) {
        collected.push(mapGoalMatch(item, todayIso));
      }
    } else {
      console.error("GOAL API /fixtures/live error:", liveRes.reason?.message || liveRes.reason);
    }

    if (todayRes.status === "fulfilled") {
      for (const item of extractArray(todayRes.value, ["data", "fixtures", "matches"])) {
        collected.push(mapGoalMatch(item, todayIso));
      }
    } else {
      console.error("GOAL API /fixtures date error:", todayRes.reason?.message || todayRes.reason);
    }
  }

  try {
    const tsdbJson = await fetchJsonWithTimeout(
      `${THESPORTSDB_V1_BASE}/eventsday.php?d=${encodeURIComponent(dateOffsetIso(0))}&s=Soccer`
    );
    for (const ev of tsdbJson?.events || []) {
      collected.push(mapTheSportsDbEvent(ev, todayIso));
    }
  } catch (err) {
    console.error("TheSportsDB day events error:", err.message);
  }

  return collected;
}

async function runRefreshCycle(force = false) {
  const now = Date.now();
  if (!force && matchesCache.data && now - matchesCache.updatedAt < CACHE_TTL_MS) {
    return { ...matchesCache.data, cached: true };
  }
  if (inflightRefreshPromise) {
    return inflightRefreshPromise;
  }

  inflightRefreshPromise = (async () => {
    try {
      const todayIso = toIsoDate(new Date());
      const items = await pollAllLeaguesMatches(todayIso);
      upsertMatches(items);

      const snapshot = getMatchesSnapshot(false);
      matchesCache = { updatedAt: Date.now(), data: snapshot };
      broadcastSse("matches", snapshot);
      return snapshot;
    } catch (err) {
      console.error("Refresh cycle error:", err.message);
      if (matchesCache.data) {
        return { ...matchesCache.data, cached: true, staleWarning: err.message };
      }
      return { ...getMatchesSnapshot(false), error: err.message };
    } finally {
      inflightRefreshPromise = null;
    }
  })();

  return inflightRefreshPromise;
}

function handleGoalWsMessage(rawData) {
  let msg;
  try {
    const text = typeof rawData === "string" ? rawData : rawData.toString();
    msg = JSON.parse(text);
  } catch (_) {
    return;
  }

  if (!msg || typeof msg !== "object") return;

  if (msg.type === "authenticated" || msg.event === "authenticated") {
    if (wsClient && wsClient.readyState === 1) {
      wsClient.send(JSON.stringify({ type: "subscribe", channel: "live" }));
    }
    return;
  }

  const todayIso = toIsoDate(new Date());
  const candidates = [];

  if (Array.isArray(msg.matches)) candidates.push(...msg.matches);
  else if (Array.isArray(msg.fixtures)) candidates.push(...msg.fixtures);
  else if (Array.isArray(msg.data)) candidates.push(...msg.data);
  else if (msg.data && typeof msg.data === "object") {
    if (Array.isArray(msg.data.matches)) candidates.push(...msg.data.matches);
    else if (Array.isArray(msg.data.fixtures)) candidates.push(...msg.data.fixtures);
    else if (msg.data.homeTeam || msg.data.home || msg.data.matchId || msg.data.id) {
      candidates.push(msg.data);
    }
  } else if (msg.match && typeof msg.match === "object") {
    candidates.push(msg.match);
  } else if (msg.homeTeam || msg.home || msg.matchId) {
    candidates.push(msg);
  }

  if (candidates.length > 0) {
    const mapped = candidates.map((item) => mapGoalMatch(item, todayIso));
    const touched = upsertMatches(mapped);
    if (touched > 0) {
      lastWsUpdateAt = Date.now();
      const snapshot = getMatchesSnapshot(true);
      matchesCache = { updatedAt: Date.now(), data: snapshot };
      broadcastSse("matches", snapshot);
    }
  }
}

async function requestGoalWsToken() {
  const response = await fetch(`${GOAL_API_BASE}/ws/token`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${GOAL_API_KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json"
    }
  });
  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`WS token HTTP ${response.status}: ${errText.slice(0, 120)}`);
  }
  const json = await response.json();
  const token =
    json.wsToken ||
    json.token ||
    (json.data && (json.data.wsToken || json.data.token)) ||
    "";
  if (!token) {
    throw new Error("WS token missing from response");
  }
  return token;
}

function scheduleGoalWsReconnect(delayMs = 5000) {
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  if (!GOAL_API_KEY) return;
  wsReconnectTimer = setTimeout(() => {
    connectGoalWebSocket().catch(() => {});
  }, delayMs);
}

async function connectGoalWebSocket() {
  if (!GOAL_API_KEY || typeof WebSocket !== "function") return;
  if (wsClient && (wsClient.readyState === 0 || wsClient.readyState === 1)) {
    return;
  }

  try {
    const token = await requestGoalWsToken();
    const sep = GOAL_WS_URL.includes("?") ? "&" : "?";
    const socket = new WebSocket(`${GOAL_WS_URL}${sep}wsToken=${encodeURIComponent(token)}`);
    wsClient = socket;

    socket.addEventListener("open", () => {
      wsConnected = true;
      lastWsError = null;
      socket.send(JSON.stringify({ type: "auth", token }));
      socket.send(JSON.stringify({ type: "subscribe", channel: "live" }));

      if (wsPingTimer) clearInterval(wsPingTimer);
      wsPingTimer = setInterval(() => {
        if (socket.readyState === 1) {
          socket.send(JSON.stringify({ type: "ping" }));
        }
      }, 25000);
    });

    socket.addEventListener("message", (event) => {
      handleGoalWsMessage(event.data);
    });

    socket.addEventListener("close", () => {
      wsConnected = false;
      if (wsPingTimer) clearInterval(wsPingTimer);
      scheduleGoalWsReconnect(5000);
    });

    socket.addEventListener("error", (err) => {
      wsConnected = false;
      lastWsError = err?.message || "WebSocket error";
    });
  } catch (err) {
    wsConnected = false;
    lastWsError = err.message;
    scheduleGoalWsReconnect(10000);
  }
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
    pollSeconds: POLL_SECONDS,
    wsConnected: wsConnected,
    lastWsError: lastWsError,
    lastWsUpdateAt: lastWsUpdateAt,
    hasGoalApiKey: Boolean(GOAL_API_KEY),
    hasTheSportsDb: Boolean(THESPORTSDB_KEY),
    hasToken: Boolean(GOAL_API_KEY),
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
    const initial = await runRefreshCycle(false);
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

  const payload = { name, photoUrl, source };
  playerPhotoCache.set(cacheKey, { updatedAt: Date.now(), data: payload });
  return res.json({ ok: Boolean(photoUrl), cached: false, ...payload });
});

app.get("/api/matches/live", async function (req, res) {
  const force = req.query.force === "1";
  if (!wsConnected && GOAL_API_KEY) {
    connectGoalWebSocket().catch(() => {});
  }
  const payload = await runRefreshCycle(force);
  return res.json(payload);
});

app.use(function (req, res) {
  res.sendFile(path.join(__dirname, "index.html"));
});

setInterval(() => {
  if (GOAL_API_KEY || sseClients.size > 0) {
    runRefreshCycle(true).catch(() => {});
  }
}, CACHE_TTL_MS);

app.listen(PORT, function () {
  console.log("M SCORE backend running on http://localhost:" + PORT);
  if (GOAL_API_KEY) {
    connectGoalWebSocket().catch(() => {});
    runRefreshCycle(true).catch(() => {});
  }
});
