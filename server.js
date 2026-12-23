require("dotenv").config();
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.join(__dirname, "data");
const STORE_FILE = path.join(DATA_DIR, "mscore-store.json");

// Live TV is intentionally null until an authorized broadcast provider is configured.
const LIVE_TV_CONFIG = {
  provider: process.env.LIVE_TV_PROVIDER || null,
  streamUrl: process.env.LIVE_TV_STREAM_URL || null,
  channels: []
};

const FOOTBALL_DATA_KEY = (
  process.env.FOOTBALL_DATA_KEY ||
  process.env.FOOTBALLDATA_KEY ||
  process.env.FOOTBALL_DATA_API_TOKEN ||
  ""
).trim();

const FOOTBALL_DATA_BASE = (
  process.env.FOOTBALL_DATA_BASE || "https://api.football-data.org/v4"
)
  .trim()
  .replace(/\/+$/, "");

const GOAL_API_KEY = (
  process.env.GOAL_API_KEY ||
  process.env.GOALAPI_KEY ||
  process.env.GOAL_API_TOKEN ||
  ""
).trim();

const GOAL_API_URL_ENV = (process.env.GOAL_API_URL || "").trim();

const GOAL_API_BASE = (
  process.env.GOAL_API_BASE ||
  GOAL_API_URL_ENV ||
  "https://api.goal-api.com/v1"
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
  30,
  Number(process.env.POLL_INTERVAL_SECONDS || process.env.CACHE_SECONDS || 60)
);
const CACHE_TTL_MS = POLL_SECONDS * 1000;
const EXTRA_ENDPOINT_TTL_MS = 15 * 60 * 1000;
const LEAGUES_TTL_MS = 24 * 60 * 60 * 1000;
const PLAYER_PHOTO_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;

// Default league metadata (expanded dynamically from live feeds in /api/leagues)
const LEAGUE_CODE_MAP = {
  PL: { name: "Premier League", country: "England", badge: "PL", tsdbId: "4328", code: "PL" },
  PD: { name: "La Liga", country: "Spain", badge: "LL", tsdbId: "4335", code: "PD" },
  SA: { name: "Serie A", country: "Italy", badge: "SA", tsdbId: "4332", code: "SA" },
  BL1: { name: "Bundesliga", country: "Germany", badge: "BL", tsdbId: "4331", code: "BL1" },
  FL1: { name: "Ligue 1", country: "France", badge: "L1", tsdbId: "4334", code: "FL1" },
  CL: { name: "Champions League", country: "Europe", badge: "CL", tsdbId: "4480", code: "CL" },
  ELC: { name: "EFL Championship", country: "England", badge: "ELC", tsdbId: "4330", code: "ELC" },
  PPL: { name: "Liga Portugal", country: "Portugal", badge: "PPL", tsdbId: "4344", code: "PPL" },
  DED: { name: "Eredivisie", country: "Netherlands", badge: "DED", tsdbId: "4337", code: "DED" },
  BSA: { name: "Brasileirao", country: "Brazil", badge: "BSA", tsdbId: "4351", code: "BSA" },
  EC: { name: "European Championship", country: "Europe", badge: "EC", tsdbId: "", code: "EC" },
  WC: { name: "World Cup", country: "World", badge: "WC", tsdbId: "", code: "WC" }
};

const LEAGUE_CANONICAL_NAMES = {
  "Primera Division": "La Liga",
  "Primeira Liga": "Liga Portugal",
  Championship: "EFL Championship",
  "UEFA Champions League": "Champions League",
  "Campeonato Brasileiro Serie A": "Brasileirao"
};

const matchesByKey = new Map();
const lastKnownMatchStates = new Map();
const discoveredLeaguesByCode = new Map();
const playerPhotoCache = new Map();
const playerProfileCache = new Map();
const standingsCache = new Map();
const scorersCache = new Map();
const teamsCache = new Map();
const matchDetailCache = new Map();
const sseClients = new Set();
const rateLimitBuckets = new Map();

let leaguesCache = { updatedAt: 0, data: null };
let matchesCache = { updatedAt: 0, data: null };
let inflightRefreshPromise = null;
let tsdbBackoffUntil = 0;
let fdBackoffUntil = 0;
let wsClient = null;
let wsConnected = false;
let wsReconnectTimer = null;
let wsPingTimer = null;
let lastWsError = null;
let lastWsUpdateAt = null;

function hasGoalApiConfigured() {
  return Boolean(GOAL_API_KEY || GOAL_API_URL_ENV);
}

function ensureStore() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(STORE_FILE)) {
    const initial = {
      users: [],
      sessions: {},
      rooms: {
        global: [
          {
            id: "msg-seed-1",
            room: "global",
            authorId: "system",
            author: "MScore_Bot",
            text: "Welcome to M SCORE Fan Community. Keep matchday debates respectful—no spam or links.",
            createdAt: new Date().toISOString()
          }
        ],
        "club-arsenal": [],
        "club-mancity": [],
        "club-realmadrid": [],
        "match-live": []
      },
      reports: [],
      blocks: {}
    };
    fs.writeFileSync(STORE_FILE, JSON.stringify(initial, null, 2), "utf8");
  }
}

function readStore() {
  ensureStore();
  try {
    const raw = fs.readFileSync(STORE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return {
      users: Array.isArray(parsed.users) ? parsed.users : [],
      sessions: parsed.sessions && typeof parsed.sessions === "object" ? parsed.sessions : {},
      rooms: parsed.rooms && typeof parsed.rooms === "object" ? parsed.rooms : {},
      reports: Array.isArray(parsed.reports) ? parsed.reports : [],
      blocks: parsed.blocks && typeof parsed.blocks === "object" ? parsed.blocks : {}
    };
  } catch (_) {
    return { users: [], sessions: {}, rooms: {}, reports: [], blocks: {} };
  }
}

function writeStore(nextStore) {
  ensureStore();
  const tmpFile = STORE_FILE + ".tmp";
  fs.writeFileSync(tmpFile, JSON.stringify(nextStore, null, 2), "utf8");
  fs.renameSync(tmpFile, STORE_FILE);
}

ensureStore();

function getClientIp(req) {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fwd || req.socket?.remoteAddress || "unknown";
}

function createRateLimiter(bucketName, maxRequests, windowMs) {
  return function rateLimitMiddleware(req, res, next) {
    const key = `${bucketName}:${getClientIp(req)}`;
    const now = Date.now();
    const entry = rateLimitBuckets.get(key);
    if (!entry || now > entry.resetAt) {
      rateLimitBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    entry.count += 1;
    if (entry.count > maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        ok: false,
        error: "Rate limit exceeded. Please slow down and try again shortly.",
        retryAfterSeconds: retryAfterSec
      });
    }
    return next();
  };
}

function hashPassword(password, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(":")) return false;
  const [salt, originalHex] = storedHash.split(":");
  const candidateBuf = crypto.scryptSync(String(password), salt, 64);
  const originalBuf = Buffer.from(originalHex, "hex");
  if (candidateBuf.length !== originalBuf.length) return false;
  return crypto.timingSafeEqual(candidateBuf, originalBuf);
}

function sanitizeUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName || user.username,
    avatarUrl: user.avatarUrl || "",
    favClubs: Array.isArray(user.favClubs) ? user.favClubs : [],
    favCompetitions: Array.isArray(user.favCompetitions) ? user.favCompetitions : [],
    savedMatches: Array.isArray(user.savedMatches) ? user.savedMatches : [],
    preferences: {
      theme: user.preferences?.theme || "dark",
      language: user.preferences?.language || "en",
      privateProfile: Boolean(user.preferences?.privateProfile),
      alerts: {
        goals: user.preferences?.alerts?.goals !== false,
        kickoff: user.preferences?.alerts?.kickoff !== false,
        halftime: user.preferences?.alerts?.halftime !== false,
        fulltime: user.preferences?.alerts?.fulltime !== false,
        redCards: user.preferences?.alerts?.redCards !== false,
        favClubs: user.preferences?.alerts?.favClubs !== false,
        community: user.preferences?.alerts?.community !== false
      }
    },
    createdAt: user.createdAt
  };
}

function getAuthenticatedUser(req) {
  const authHeader = String(req.headers.authorization || "");
  const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const token = bearerToken || String(req.headers["x-session-token"] || "").trim();
  if (!token) return null;

  const store = readStore();
  const sess = store.sessions[token];
  if (!sess) return null;
  if (Date.now() - Number(sess.createdAt || 0) > SESSION_TTL_MS) {
    delete store.sessions[token];
    writeStore(store);
    return null;
  }
  const user = store.users.find((u) => u.id === sess.userId);
  return user ? { token, user, store } : null;
}

function containsExternalLink(text) {
  return /(https?:\/\/|www\.)\S+/i.test(String(text || ""));
}

function getConfiguredProviders() {
  const providers = [];
  if (FOOTBALL_DATA_KEY) providers.push("football-data");
  if (hasGoalApiConfigured()) providers.push("goal-api");
  if (THESPORTSDB_KEY) providers.push("thesportsdb");
  return providers;
}

function sourceTrustScore(source) {
  if (source === "football-data") return 3;
  if (source === "goal-api") return 2;
  if (source === "thesportsdb") return 1;
  return 0;
}

function toIsoDate(dateObj) {
  return dateObj.toISOString().slice(0, 10);
}

function dateOffsetIso(daysOffset = 0) {
  return toIsoDate(new Date(Date.now() + daysOffset * 86400000));
}

function isWithinMatchWindow(matchDay) {
  if (!matchDay || !/^\d{4}-\d{2}-\d{2}$/.test(matchDay)) return false;
  return matchDay >= dateOffsetIso(-2) && matchDay <= dateOffsetIso(2);
}

function canonicalCompetitionName(rawName) {
  const clean = String(rawName || "Football").trim();
  return LEAGUE_CANONICAL_NAMES[clean] || clean;
}

function registerDiscoveredLeague(code, name, country = "", emblem = "", tsdbId = "") {
  const cleanCode = String(code || "").trim().toUpperCase();
  const cleanName = canonicalCompetitionName(name || cleanCode);
  if (!cleanCode && !cleanName) return;
  const key = cleanCode || cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 16);
  const existing = discoveredLeaguesByCode.get(key) || LEAGUE_CODE_MAP[key] || {};
  discoveredLeaguesByCode.set(key, {
    code: key,
    name: cleanName || existing.name || key,
    country: country || existing.country || "",
    badge: existing.badge || key.slice(0, 3),
    emblem: emblem || existing.emblem || "",
    tsdbId: tsdbId || existing.tsdbId || ""
  });
}

function getLeagueInfo(code) {
  const upper = String(code || "PL").trim().toUpperCase();
  return (
    discoveredLeaguesByCode.get(upper) ||
    LEAGUE_CODE_MAP[upper] || {
      code: upper,
      name: upper,
      country: "",
      badge: upper.slice(0, 3),
      emblem: "",
      tsdbId: ""
    }
  );
}

function canonicalTeamKey(name) {
  const s = String(name || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(
      /\b(fc|cf|sc|afc|ssc|rc|cd|ud|as|ac|inter|club|atletico|sporting|clube|de|da|do|b|ii|u23|u21|u19)\b/g,
      " "
    )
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
    "west ham": "west ham",
    braga: "sporting braga",
    "sporting braga": "sporting braga",
    "academico vise": "academico viseu",
    "academico viseu": "academico viseu"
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

function isGoalEvent(ev) {
  const type = String(ev?.type || "").toUpperCase();
  const detail = String(ev?.detail || "").toLowerCase();
  return type === "GOAL" || type.includes("GOAL") || detail.includes("own goal");
}

function isOwnGoalEvent(ev) {
  const type = String(ev?.type || "").toUpperCase();
  const detail = String(ev?.detail || "").toLowerCase();
  return type === "OWN_GOAL" || detail.includes("own goal");
}

function resolveEventSide(ev, match) {
  const side = String(ev?.side || ev?.teamSide || "").toLowerCase();
  if (side === "home" || side === "h") return "home";
  if (side === "away" || side === "a") return "away";

  const evTeamId = String(ev?.teamId ?? ev?.team_id ?? "").trim();
  const homeId = String(match.homeTeamId ?? "").trim();
  const awayId = String(match.awayTeamId ?? "").trim();
  if (evTeamId && homeId && evTeamId === homeId) return "home";
  if (evTeamId && awayId && evTeamId === awayId) return "away";

  const evTeam = canonicalTeamKey(ev?.team || "");
  const homeKey = canonicalTeamKey(match.homeTeam);
  const awayKey = canonicalTeamKey(match.awayTeam);
  if (!evTeam) return null;

  if (evTeam === homeKey || (homeKey && evTeam.includes(homeKey))) return "home";
  if (evTeam === awayKey || (awayKey && evTeam.includes(awayKey))) return "away";
  return null;
}

function hasNumericScore(val) {
  return val !== null && val !== undefined && val !== "" && !Number.isNaN(Number(val));
}

function hydrateScoresFromEvents(match) {
  const hasHome = hasNumericScore(match.homeScore);
  const hasAway = hasNumericScore(match.awayScore);

  if (hasHome && hasAway) {
    return {
      ...match,
      homeScore: Number(match.homeScore),
      awayScore: Number(match.awayScore),
      scoreDerivedFromEvents: false,
      scoreMissingFromFeed: false
    };
  }

  const events = Array.isArray(match.events) ? match.events : [];
  let homeGoals = 0;
  let awayGoals = 0;
  let counted = 0;
  let unlabeledGoals = 0;

  for (const ev of events) {
    if (!isGoalEvent(ev)) continue;
    const side = resolveEventSide(ev, match);
    if (!side) {
      unlabeledGoals += 1;
      continue;
    }
    const ownGoal = isOwnGoalEvent(ev);
    if (ownGoal) {
      if (side === "home") awayGoals += 1;
      else homeGoals += 1;
    } else if (side === "home") {
      homeGoals += 1;
    } else {
      awayGoals += 1;
    }
    counted += 1;
  }

  const isActiveOrDone =
    match.status === "LIVE" || match.status === "HT" || match.status === "FT";

  if (counted > 0) {
    return {
      ...match,
      homeScore: hasHome ? Number(match.homeScore) : homeGoals,
      awayScore: hasAway ? Number(match.awayScore) : awayGoals,
      goalEventsCount: counted + unlabeledGoals,
      scoreDerivedFromEvents: true,
      scoreMissingFromFeed: unlabeledGoals > 0
    };
  }

  return {
    ...match,
    homeScore: hasHome ? Number(match.homeScore) : null,
    awayScore: hasAway ? Number(match.awayScore) : null,
    goalEventsCount: unlabeledGoals,
    scoreDerivedFromEvents: false,
    scoreMissingFromFeed: isActiveOrDone && (!hasHome || !hasAway)
  };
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

  const prevTrust = sourceTrustScore(prev.source);
  const curTrust = sourceTrustScore(normalized.source);
  const prevPrio = statusPriority(prev.status);
  const curPrio = statusPriority(normalized.status);
  let guarded = { ...normalized };

  if (
    guarded.status === "FT" &&
    hasNumericScore(guarded.homeScore) &&
    hasNumericScore(guarded.awayScore) &&
    (prev.status !== "FT" || !hasNumericScore(prev.homeScore) || !hasNumericScore(prev.awayScore))
  ) {
    guarded.events = guarded.events && guarded.events.length ? guarded.events : prev.events || [];
    guarded = hydrateScoresFromEvents(finalizeMatchStatusAndClock(guarded));
    lastKnownMatchStates.set(key, guarded);
    return guarded;
  }

  const higherTrustOverride = curTrust > prevTrust && normalized.status !== "CANCELLED";

  if (
    !higherTrustOverride &&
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
    (!hasNumericScore(guarded.homeScore) || !hasNumericScore(guarded.awayScore)) &&
    hasNumericScore(prev.homeScore) &&
    hasNumericScore(prev.awayScore) &&
    prev.matchDay === guarded.matchDay
  ) {
    guarded = {
      ...guarded,
      homeScore: prev.homeScore,
      awayScore: prev.awayScore
    };
  }

  guarded.homeCrest = guarded.homeCrest || prev.homeCrest || "";
  guarded.awayCrest = guarded.awayCrest || prev.awayCrest || "";
  guarded.venue = guarded.venue || prev.venue || "";
  guarded.events = guarded.events && guarded.events.length ? guarded.events : prev.events || [];

  guarded = hydrateScoresFromEvents(finalizeMatchStatusAndClock(guarded));
  lastKnownMatchStates.set(key, guarded);
  return guarded;
}

function extractArray(payload, keys = ["data", "fixtures", "matches", "events", "standings", "table", "scorers", "players", "teams"]) {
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

function mapFootballDataMatch(item, todayIso) {
  const homeObj = item.homeTeam || {};
  const awayObj = item.awayTeam || {};
  const compObj = item.competition || {};
  const rawSt = String(item.status || "SCHEDULED").toUpperCase();
  const status = formatStatusLabel(rawSt);
  const showScore = status === "LIVE" || status === "HT" || status === "FT";
  const kickoff = item.utcDate || null;
  const matchDay = kickoff ? String(kickoff).slice(0, 10) : todayIso;
  const clockLabel = status === "FT" ? "FT" : status === "HT" ? "HT" : status === "LIVE" ? "LIVE" : "";
  const ftScore = item.score?.fullTime || {};

  const compCode = String(compObj.code || "FD").trim().toUpperCase();
  const compName = canonicalCompetitionName(compObj.name || "Football");
  registerDiscoveredLeague(compCode, compName, item.area?.name || "", compObj.emblem || "");

  const events = [];
  if (Array.isArray(item.goals)) {
    for (const g of item.goals) {
      events.push({
        minute: g.minute != null ? `${g.minute}'` : "",
        team: g.team?.name || "",
        teamId: g.team?.id ?? null,
        type: "Goal",
        detail: g.scorer?.name || "Goal",
        assist: g.assist?.name || ""
      });
    }
  }
  if (Array.isArray(item.bookings)) {
    for (const b of item.bookings) {
      events.push({
        minute: b.minute != null ? `${b.minute}'` : "",
        team: b.team?.name || "",
        teamId: b.team?.id ?? null,
        type: b.card || "Card",
        detail: b.player?.name || "Booking",
        assist: ""
      });
    }
  }
  if (Array.isArray(item.substitutions)) {
    for (const s of item.substitutions) {
      events.push({
        minute: s.minute != null ? `${s.minute}'` : "",
        team: s.team?.name || "",
        teamId: s.team?.id ?? null,
        type: "Substitution",
        detail: `${s.playerIn?.name || "In"} for ${s.playerOut?.name || "Out"}`,
        assist: ""
      });
    }
  }

  const hNum = hasNumericScore(ftScore.home) ? Number(ftScore.home) : null;
  const aNum = hasNumericScore(ftScore.away) ? Number(ftScore.away) : null;

  return hydrateScoresFromEvents(
    finalizeMatchStatusAndClock({
      id: "fd-" + String(item.id || `${homeObj.name || "home"}-${awayObj.name || "away"}`),
      providerId: String(item.id || ""),
      source: "football-data",
      competition: compName,
      competitionCode: compCode.slice(0, 6),
      venue: item.venue || "",
      status,
      rawStatus: rawSt,
      minute: clockLabel,
      clockLabel,
      kickoff,
      matchDay,
      isToday: matchDay === todayIso,
      isSample: false,
      homeTeam: homeObj.name || homeObj.shortName || "Home Team",
      awayTeam: awayObj.name || awayObj.shortName || "Away Team",
      homeTeamId: homeObj.id || null,
      awayTeamId: awayObj.id || null,
      homeCrest: homeObj.crest || "",
      awayCrest: awayObj.crest || "",
      homeScore: showScore ? hNum : null,
      awayScore: showScore ? aNum : null,
      events
    })
  );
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
  const events = rawEvents.map((ev) => {
    const min = ev.minute != null ? String(ev.minute) + "'" : ev.time ? String(ev.time) : "";
    return {
      minute: min,
      team: (ev.team && (ev.team.name || ev.team)) || ev.teamName || "",
      teamId: (ev.team && ev.team.id) ?? ev.teamId ?? ev.team_id ?? null,
      side: ev.side || ev.teamSide || "",
      type: ev.type || "Goal",
      detail: ev.detail || ev.playerName || (ev.player && ev.player.name) || "Event",
      assist: ev.assistName || (ev.assist && ev.assist.name) || ""
    };
  });

  const hNum = hasNumericScore(hScoreRaw) ? Number(hScoreRaw) : null;
  const aNum = hasNumericScore(aScoreRaw) ? Number(aScoreRaw) : null;

  const compName = canonicalCompetitionName(
    leagueObj.name || item.leagueName || item.competitionName || "Football"
  );
  const compCode = String(leagueObj.code || leagueObj.countryCode || "GA")
    .trim()
    .toUpperCase();
  registerDiscoveredLeague(compCode, compName, leagueObj.country || "", leagueObj.logo || "");

  return hydrateScoresFromEvents(
    finalizeMatchStatusAndClock({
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
      competition: compName,
      competitionCode: compCode.slice(0, 6),
      venue: item.venue || item.stadium || "",
      status,
      rawStatus: rawSt,
      minute: clockLabel,
      clockLabel,
      kickoff,
      matchDay,
      isToday: matchDay === todayIso,
      isSample: false,
      homeTeam: homeObj.name || homeObj.shortName || item.homeTeamName || "Home Team",
      awayTeam: awayObj.name || awayObj.shortName || item.awayTeamName || "Away Team",
      homeTeamId: homeObj.id || item.homeTeamId || null,
      awayTeamId: awayObj.id || item.awayTeamId || null,
      homeCrest: homeObj.logo || homeObj.crest || homeObj.badge || "",
      awayCrest: awayObj.logo || awayObj.crest || awayObj.badge || "",
      homeScore: showScore ? hNum : null,
      awayScore: showScore ? aNum : null,
      events
    })
  );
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
  const hasNums = hasNumericScore(hRaw) && hasNumericScore(aRaw);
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

  const compName = canonicalCompetitionName(ev.strLeague || "Soccer");
  const compCode = ev.idLeague
    ? String(ev.idLeague)
    : ev.strCountry
    ? String(ev.strCountry).slice(0, 3).toUpperCase()
    : "SD";
  registerDiscoveredLeague(compCode, compName, ev.strCountry || "", "", String(ev.idLeague || ""));

  return hydrateScoresFromEvents(
    finalizeMatchStatusAndClock({
      id: "tsdb-" + String(ev.idEvent),
      providerId: ev.idEvent != null ? String(ev.idEvent) : "",
      source: "thesportsdb",
      competition: compName,
      competitionCode: compCode.slice(0, 6),
      venue: ev.strVenue || "",
      status,
      rawStatus: ev.strStatus || status,
      minute: clockLabel,
      clockLabel,
      kickoff,
      matchDay,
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
    })
  );
}

function getMatchesSnapshot(cachedFlag = true) {
  const todayIso = toIsoDate(new Date());
  const list = [...matchesByKey.values()].filter((m) => isWithinMatchWindow(m.matchDay));
  const liveMatches = list.filter((m) => m.status === "LIVE" || m.status === "HT");
  const todayMatches = list.filter((m) => m.isToday);
  const providers = getConfiguredProviders();
  const providerLabel = providers.join(" + ") || "football-data + thesportsdb";

  return {
    mode:
      liveMatches.length > 0
        ? providerLabel + "-live"
        : list.length > 0
        ? providerLabel + "-window"
        : "no-matches",
    provider: providerLabel,
    providers,
    pollSeconds: POLL_SECONDS,
    wsConnected,
    lastWsUpdateAt,
    requiresToken: !FOOTBALL_DATA_KEY && !hasGoalApiConfigured() && list.length === 0,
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
    if (!item || !isWithinMatchWindow(item.matchDay)) continue;

    const hydrated = hydrateScoresFromEvents(item);
    const guarded = applyMonotonicGuard(hydrated);
    const key = matchDedupeKey(guarded);
    const existing = matchesByKey.get(key);

    if (
      existing &&
      sourceTrustScore(existing.source) > sourceTrustScore(guarded.source) &&
      existing.matchDay === guarded.matchDay
    ) {
      const existingHasScore = hasNumericScore(existing.homeScore) && hasNumericScore(existing.awayScore);
      const guardedHasScore = hasNumericScore(guarded.homeScore) && hasNumericScore(guarded.awayScore);
      matchesByKey.set(key, {
        ...existing,
        homeScore: existingHasScore ? existing.homeScore : guarded.homeScore,
        awayScore: existingHasScore ? existing.awayScore : guarded.awayScore,
        status: existing.status === "FT" || guarded.status !== "FT" ? existing.status : guarded.status,
        homeCrest: existing.homeCrest || guarded.homeCrest || "",
        awayCrest: existing.awayCrest || guarded.awayCrest || "",
        venue: existing.venue || guarded.venue || "",
        events: existing.events?.length ? existing.events : guarded.events || []
      });
      continue;
    }

    matchesByKey.set(key, guarded);
    touched += 1;
  }
  return touched;
}

async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = 15000) {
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
      const err = new Error("HTTP " + response.status + ": " + errorText.slice(0, 140));
      err.status = response.status;
      throw err;
    }
    return response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function footballDataGet(endpointPath) {
  if (!FOOTBALL_DATA_KEY) {
    throw new Error("FOOTBALL_DATA_KEY not configured");
  }
  if (Date.now() < fdBackoffUntil) {
    const err = new Error("Football-Data rate-limited; backing off briefly");
    err.status = 429;
    throw err;
  }
  try {
    return await fetchJsonWithTimeout(FOOTBALL_DATA_BASE + endpointPath, {
      "X-Auth-Token": FOOTBALL_DATA_KEY
    });
  } catch (err) {
    if (err.status === 429 || /HTTP 429/.test(String(err.message))) {
      fdBackoffUntil = Date.now() + 65 * 1000;
    }
    throw err;
  }
}

async function fetchTsdbJson(urlPath) {
  if (Date.now() < tsdbBackoffUntil) {
    const err = new Error("TheSportsDB rate-limited; backing off temporarily");
    err.status = 429;
    throw err;
  }
  try {
    return await fetchJsonWithTimeout(`${THESPORTSDB_V1_BASE}${urlPath}`);
  } catch (err) {
    if (err.status === 429 || /HTTP 429/.test(String(err.message))) {
      tsdbBackoffUntil = Date.now() + 5 * 60 * 1000;
    }
    throw err;
  }
}

async function goalApiGet(endpointPath) {
  const headers = {};
  if (GOAL_API_KEY) {
    headers.Authorization = "Bearer " + GOAL_API_KEY;
  }
  return fetchJsonWithTimeout(GOAL_API_BASE + endpointPath, headers);
}

function normalizeStandingsRows(rawRows) {
  const rows = Array.isArray(rawRows) ? rawRows : [];
  return rows.map((r, idx) => {
    const teamObj = r.team || r.club || {};
    const played = Number(r.played ?? r.playedGames ?? r.gamesPlayed ?? r.mp ?? r.intPlayed ?? 0);
    const won = Number(r.won ?? r.win ?? r.wins ?? r.intWin ?? 0);
    const draw = Number(r.draw ?? r.draws ?? r.intDraw ?? 0);
    const lost = Number(r.lost ?? r.loss ?? r.losses ?? r.intLoss ?? 0);
    const gf = Number(r.goalsFor ?? r.gf ?? r.for ?? r.intGoalsFor ?? 0);
    const ga = Number(r.goalsAgainst ?? r.ga ?? r.against ?? r.intGoalsAgainst ?? 0);
    const gdRaw = r.gd ?? r.goalDifference ?? r.diff ?? (gf - ga);
    const gdNum = Number(gdRaw);
    const pts = Number(r.pts ?? r.points ?? r.total ?? r.intPoints ?? 0);
    return {
      pos: Number(r.pos ?? r.position ?? r.rank ?? r.intRank ?? idx + 1),
      team: String(teamObj.name || teamObj.shortName || r.teamName || r.team || r.strTeam || "Club"),
      crest: String(teamObj.logo || teamObj.crest || teamObj.badge || r.crest || r.logo || r.strBadge || ""),
      played,
      won,
      draw,
      lost,
      gf,
      ga,
      gd: Number.isNaN(gdNum) ? String(gdRaw) : (gdNum > 0 ? `+${gdNum}` : String(gdNum)),
      pts
    };
  });
}

function normalizeFootballDataScorers(scorersList) {
  const list = Array.isArray(scorersList) ? scorersList : [];
  return list.slice(0, 15).map((entry, idx) => {
    const p = entry.player || {};
    const t = entry.team || {};
    const goals = Number(entry.goals ?? 0);
    const assists = Number(entry.assists ?? 0);
    const playedMatches = Number(entry.playedMatches ?? 0);
    const penalties = Number(entry.penalties ?? 0);
    return {
      id: String(p.id || `fd-pl-${idx + 1}`),
      name: String(p.name || "Player"),
      nationality: String(p.nationality || ""),
      dateOfBirth: String(p.dateOfBirth || ""),
      shirtNumber: p.shirtNumber ?? null,
      team: String(t.name || t.shortName || "Club"),
      teamCrest: String(t.crest || t.logo || ""),
      pos: String(p.section || p.position || "FWD").slice(0, 3).toUpperCase(),
      goals,
      assists,
      penalties,
      apps: playedMatches,
      minutes: null,
      yellowCards: null,
      redCards: null,
      rating: "-",
      photoUrl: ""
    };
  });
}

function normalizeTeamsRows(rawRows) {
  const rows = Array.isArray(rawRows) ? rawRows : [];
  return rows.map((t, idx) => {
    const teamObj = t.team || t;
    return {
      id: String(teamObj.id || t.id || t.idTeam || `tm-${idx + 1}`),
      name: String(teamObj.name || teamObj.shortName || t.name || t.strTeam || "Club"),
      crest: String(teamObj.logo || teamObj.crest || teamObj.badge || t.crest || t.logo || t.strBadge || ""),
      country: String(teamObj.country || t.country || t.strCountry || "-"),
      venue: String(teamObj.venue || t.venue || t.strStadium || "-"),
      founded: teamObj.founded || t.founded || t.intFormedYear || "-"
    };
  });
}

async function pollAllLeaguesMatches(todayIso) {
  const collected = [];

  if (FOOTBALL_DATA_KEY) {
    try {
      const fdMatches = await footballDataGet(
        `/matches?dateFrom=${encodeURIComponent(dateOffsetIso(-1))}&dateTo=${encodeURIComponent(dateOffsetIso(1))}`
      );
      for (const item of fdMatches?.matches || []) {
        const mapped = mapFootballDataMatch(item, todayIso);
        if (isWithinMatchWindow(mapped.matchDay)) {
          collected.push(mapped);
        }
      }
    } catch (err) {
      console.error("Football-Data /matches error:", err.message);
    }
  }

  if (hasGoalApiConfigured()) {
    const [liveRes, todayRes] = await Promise.allSettled([
      goalApiGet("/fixtures/live"),
      goalApiGet(`/fixtures?date=${encodeURIComponent(todayIso)}`)
    ]);

    if (liveRes.status === "fulfilled") {
      for (const item of extractArray(liveRes.value, ["data", "fixtures", "matches"])) {
        const mapped = mapGoalMatch(item, todayIso);
        if (isWithinMatchWindow(mapped.matchDay)) {
          collected.push(mapped);
        }
      }
    } else {
      console.error("GOAL API /fixtures/live error:", liveRes.reason?.message || liveRes.reason);
    }

    if (todayRes.status === "fulfilled") {
      for (const item of extractArray(todayRes.value, ["data", "fixtures", "matches"])) {
        const mapped = mapGoalMatch(item, todayIso);
        if (isWithinMatchWindow(mapped.matchDay)) {
          collected.push(mapped);
        }
      }
    } else {
      console.error("GOAL API /fixtures date error:", todayRes.reason?.message || todayRes.reason);
    }
  }

  try {
    const tsdbJson = await fetchTsdbJson(
      `/eventsday.php?d=${encodeURIComponent(dateOffsetIso(0))}&s=Soccer`
    );
    for (const ev of tsdbJson?.events || []) {
      const mapped = mapTheSportsDbEvent(ev, todayIso);
      if (isWithinMatchWindow(mapped.matchDay)) {
        collected.push(mapped);
      }
    }
  } catch (err) {
    console.error("TheSportsDB day events error:", err.message);
  }

  collected.sort((a, b) => sourceTrustScore(a.source) - sourceTrustScore(b.source));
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

      for (const [k, v] of matchesByKey.entries()) {
        if (!isWithinMatchWindow(v?.matchDay)) matchesByKey.delete(k);
      }
      for (const [k, v] of lastKnownMatchStates.entries()) {
        if (!isWithinMatchWindow(v?.matchDay)) lastKnownMatchStates.delete(k);
      }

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
    const mapped = candidates
      .map((item) => mapGoalMatch(item, todayIso))
      .filter((m) => isWithinMatchWindow(m.matchDay));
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
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json"
  };
  if (GOAL_API_KEY) {
    headers.Authorization = `Bearer ${GOAL_API_KEY}`;
  }
  const response = await fetch(`${GOAL_API_BASE}/ws/token`, {
    method: "POST",
    headers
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
  if (!hasGoalApiConfigured()) return;
  wsReconnectTimer = setTimeout(() => {
    connectGoalWebSocket().catch(() => {});
  }, delayMs);
}

async function connectGoalWebSocket() {
  if (!hasGoalApiConfigured() || typeof WebSocket !== "function") return;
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
app.use(express.json({ limit: "64kb" }));
app.use(express.static(path.join(__dirname)));

app.get("/api/health", function (req, res) {
  const providers = getConfiguredProviders();
  res.json({
    ok: true,
    service: "M SCORE",
    provider: providers.length ? providers.join(" + ") : "unconfigured",
    providers,
    pollSeconds: POLL_SECONDS,
    wsConnected,
    lastWsError,
    lastWsUpdateAt,
    liveTvConfigured: Boolean(LIVE_TV_CONFIG.provider && LIVE_TV_CONFIG.streamUrl),
    hasFootballDataKey: Boolean(FOOTBALL_DATA_KEY),
    hasGoalApiKey: Boolean(GOAL_API_KEY),
    hasGoalApiUrl: Boolean(GOAL_API_URL_ENV),
    hasTheSportsDb: Boolean(THESPORTSDB_KEY),
    hasToken: Boolean(FOOTBALL_DATA_KEY || hasGoalApiConfigured()),
    cacheAgeSeconds: matchesCache.updatedAt
      ? Math.floor((Date.now() - matchesCache.updatedAt) / 1000)
      : null
  });
});

app.get("/api/live-tv", function (req, res) {
  return res.json({
    ok: true,
    provider: LIVE_TV_CONFIG.provider,
    streamUrl: LIVE_TV_CONFIG.streamUrl,
    channels: LIVE_TV_CONFIG.channels,
    message: "Live TV is currently null / not connected. No unauthorized streams are served."
  });
});

app.get("/api/leagues", async function (req, res) {
  if (leaguesCache.data && Date.now() - leaguesCache.updatedAt < LEAGUES_TTL_MS) {
    return res.json({ ok: true, cached: true, leagues: leaguesCache.data });
  }

  for (const lg of Object.values(LEAGUE_CODE_MAP)) {
    registerDiscoveredLeague(lg.code, lg.name, lg.country, lg.emblem || "", lg.tsdbId || "");
  }

  if (FOOTBALL_DATA_KEY) {
    try {
      const compData = await footballDataGet("/competitions");
      const list = Array.isArray(compData?.competitions) ? compData.competitions : [];
      for (const c of list) {
        registerDiscoveredLeague(
          c.code,
          c.name,
          c.area?.name || "",
          c.emblem || ""
        );
      }
    } catch (err) {
      console.error("Football-Data /competitions error:", err.message);
    }
  }

  for (const lg of discoveredLeaguesByCode.values()) {
    if (!lg.emblem && lg.tsdbId) {
      try {
        const tsdbData = await fetchTsdbJson(`/lookupleague.php?id=${encodeURIComponent(lg.tsdbId)}`);
        const leagueObj = tsdbData?.leagues?.[0];
        if (leagueObj?.strBadge) lg.emblem = leagueObj.strBadge;
      } catch (_) {}
    }
  }

  const allLeagues = [...discoveredLeaguesByCode.values()];
  leaguesCache = { updatedAt: Date.now(), data: allLeagues };
  return res.json({ ok: true, cached: false, leagues: allLeagues });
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

app.get("/api/player-photo", createRateLimiter("player-photo", 60, 60000), async function (req, res) {
  const name = String(req.query.name || "").trim();
  const team = String(req.query.team || "").trim();
  if (!name || name.length > 80) {
    return res.json({ ok: false, photoUrl: "", error: "Invalid or missing player name" });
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
    const tsdb = await fetchTsdbJson(`/searchplayers.php?p=${q}`);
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

app.get("/api/player-profile", createRateLimiter("player-profile", 45, 60000), async function (req, res) {
  const name = String(req.query.name || "").trim();
  if (!name || name.length > 80) {
    return res.status(400).json({ ok: false, error: "Player name is required" });
  }
  const cacheKey = name.toLowerCase();
  const cached = playerProfileCache.get(cacheKey);
  if (cached && Date.now() - cached.updatedAt < PLAYER_PHOTO_TTL_MS) {
    return res.json({ ok: true, cached: true, profile: cached.data });
  }

  let tsdbPlayer = null;
  try {
    const q = encodeURIComponent(name.replace(/\s+/g, "_"));
    const tsdb = await fetchTsdbJson(`/searchplayers.php?p=${q}`);
    tsdbPlayer = Array.isArray(tsdb?.player)
      ? tsdb.player.find((p) => !p.strSport || p.strSport.toLowerCase() === "soccer") || tsdb.player[0] || null
      : null;
  } catch (_) {}

  const profile = {
    name: tsdbPlayer?.strPlayer || name,
    photoUrl: tsdbPlayer?.strCutout || tsdbPlayer?.strThumb || "",
    team: tsdbPlayer?.strTeam || "",
    nationality: tsdbPlayer?.strNationality || "",
    position: tsdbPlayer?.strPosition || "",
    shirtNumber: tsdbPlayer?.strNumber || null,
    dateBorn: tsdbPlayer?.dateBorn || "",
    birthLocation: tsdbPlayer?.strBirthLocation || "",
    height: tsdbPlayer?.strHeight || "",
    description: tsdbPlayer?.strDescriptionEN || ""
  };

  playerProfileCache.set(cacheKey, { updatedAt: Date.now(), data: profile });
  return res.json({ ok: true, cached: false, profile });
});

app.get("/api/standings", async function (req, res) {
  const code = String(req.query.code || "PL").trim().toUpperCase();
  const season = String(req.query.season || "").trim();
  const cacheKey = season ? `${code}:${season}` : code;
  const leagueInfo = getLeagueInfo(code);
  const cached = standingsCache.get(cacheKey);
  if (cached && Date.now() - cached.updatedAt < EXTRA_ENDPOINT_TTL_MS) {
    return res.json({ ok: true, code, season: season || "current", league: leagueInfo.name, cached: true, table: cached.table });
  }

  let rows = [];

  if (FOOTBALL_DATA_KEY) {
    try {
      const q = season && /^\d{4}$/.test(season) ? `?season=${encodeURIComponent(season)}` : "";
      const data = await footballDataGet(`/competitions/${encodeURIComponent(code)}/standings${q}`);
      const totalTable =
        (data?.standings || []).find((s) => String(s.type).toUpperCase() === "TOTAL")?.table ||
        data?.standings?.[0]?.table ||
        [];
      rows = normalizeStandingsRows(totalTable);
    } catch (err) {
      console.error(`Football-Data /standings (${code}) error:`, err.message);
    }
  }

  if (!rows.length && leagueInfo.tsdbId) {
    try {
      const q = season ? `&s=${encodeURIComponent(season)}` : "";
      const data = await fetchTsdbJson(`/lookuptable.php?l=${encodeURIComponent(leagueInfo.tsdbId)}${q}`);
      rows = normalizeStandingsRows(data?.table || []);
    } catch (err) {
      console.error(`TheSportsDB /lookuptable (${code}) error:`, err.message);
    }
  }

  if (rows.length) {
    standingsCache.set(cacheKey, { updatedAt: Date.now(), table: rows });
    return res.json({ ok: true, code, season: season || "current", league: leagueInfo.name, cached: false, table: rows });
  }

  if (cached?.table?.length) {
    return res.json({ ok: true, code, season: season || "current", league: leagueInfo.name, cached: true, stale: true, table: cached.table });
  }

  return res.json({
    ok: false,
    code,
    season: season || "current",
    league: leagueInfo.name,
    requiresToken: !FOOTBALL_DATA_KEY,
    table: [],
    message: `Standings unavailable for ${leagueInfo.name} right now.`
  });
});

app.get("/api/scorers", async function (req, res) {
  const code = String(req.query.code || "PL").trim().toUpperCase();
  const season = String(req.query.season || "").trim();
  const cacheKey = season ? `${code}:${season}` : code;
  const leagueInfo = getLeagueInfo(code);
  const cached = scorersCache.get(cacheKey);
  if (cached && Date.now() - cached.updatedAt < EXTRA_ENDPOINT_TTL_MS) {
    return res.json({ ok: true, code, season: season || "current", league: leagueInfo.name, cached: true, scorers: cached.scorers });
  }

  let rows = [];
  let lastErr = "";

  if (FOOTBALL_DATA_KEY) {
    try {
      const q = season && /^\d{4}$/.test(season) ? `&season=${encodeURIComponent(season)}` : "";
      const data = await footballDataGet(`/competitions/${encodeURIComponent(code)}/scorers?limit=15${q}`);
      rows = normalizeFootballDataScorers(data?.scorers || []);
    } catch (err) {
      lastErr = err.message;
      console.error(`Football-Data /scorers (${code}) error:`, err.message);
    }
  }

  if (rows.length) {
    scorersCache.set(cacheKey, { updatedAt: Date.now(), scorers: rows });
    return res.json({ ok: true, code, season: season || "current", league: leagueInfo.name, cached: false, scorers: rows });
  }

  if (cached?.scorers?.length) {
    return res.json({ ok: true, code, season: season || "current", league: leagueInfo.name, cached: true, stale: true, scorers: cached.scorers });
  }

  return res.json({
    ok: false,
    code,
    season: season || "current",
    league: leagueInfo.name,
    requiresToken: !FOOTBALL_DATA_KEY,
    scorers: [],
    message: !FOOTBALL_DATA_KEY
      ? `Add FOOTBALL_DATA_KEY on Render to load player statistics for ${leagueInfo.name}.`
      : lastErr || `Player statistics unavailable for ${leagueInfo.name} right now.`
  });
});

app.get("/api/teams", async function (req, res) {
  const code = String(req.query.code || "PL").trim().toUpperCase();
  const leagueInfo = getLeagueInfo(code);
  const cached = teamsCache.get(code);
  if (cached && Date.now() - cached.updatedAt < EXTRA_ENDPOINT_TTL_MS) {
    return res.json({ ok: true, code, league: leagueInfo.name, cached: true, teams: cached.teams });
  }

  let rows = [];

  if (FOOTBALL_DATA_KEY) {
    try {
      const data = await footballDataGet(`/competitions/${encodeURIComponent(code)}/teams`);
      rows = normalizeTeamsRows(data?.teams || []);
    } catch (err) {
      console.error(`Football-Data /teams (${code}) error:`, err.message);
    }
  }

  if (!rows.length) {
    try {
      const data = await fetchTsdbJson(`/search_all_teams.php?l=${encodeURIComponent(leagueInfo.name)}`);
      rows = normalizeTeamsRows(data?.teams || []);
    } catch (err) {
      console.error(`TheSportsDB /search_all_teams (${code}) error:`, err.message);
    }
  }

  if (rows.length) {
    teamsCache.set(code, { updatedAt: Date.now(), teams: rows });
    return res.json({ ok: true, code, league: leagueInfo.name, cached: false, teams: rows });
  }

  if (cached?.teams?.length) {
    return res.json({ ok: true, code, league: leagueInfo.name, cached: true, stale: true, teams: cached.teams });
  }

  return res.json({
    ok: false,
    code,
    league: leagueInfo.name,
    requiresToken: !FOOTBALL_DATA_KEY,
    teams: [],
    message: `Club profiles unavailable for ${leagueInfo.name} right now.`
  });
});

app.get("/api/match/:id", async function (req, res) {
  const matchId = String(req.params.id || "").trim();
  const cached = matchDetailCache.get(matchId);
  if (cached && Date.now() - cached.updatedAt < CACHE_TTL_MS) {
    return res.json({ ok: true, cached: true, detail: cached.detail });
  }

  const found = [...matchesByKey.values()].find((m) => m.id === matchId);
  const detail = {
    id: matchId,
    venue: found?.venue || "",
    events: found?.events || [],
    statistics: [],
    lineups: [],
    h2h: []
  };

  if (FOOTBALL_DATA_KEY && found?.providerId && found.source === "football-data") {
    try {
      const h2hData = await footballDataGet(`/matches/${encodeURIComponent(found.providerId)}/head2head?limit=5`);
      if (Array.isArray(h2hData?.matches)) {
        detail.h2h = h2hData.matches.map((hm) => ({
          date: hm.utcDate ? String(hm.utcDate).slice(0, 10) : "",
          homeTeam: hm.homeTeam?.name || "Home",
          awayTeam: hm.awayTeam?.name || "Away",
          homeScore: hm.score?.fullTime?.home ?? "-",
          awayScore: hm.score?.fullTime?.away ?? "-",
          competition: canonicalCompetitionName(hm.competition?.name || "")
        }));
      }
    } catch (_) {}
  }

  if (hasGoalApiConfigured() && found?.providerId && found.source === "goal-api") {
    try {
      const raw = await goalApiGet(`/fixtures/${encodeURIComponent(found.providerId)}`);
      const obj = raw?.data || raw?.fixture || raw || {};
      if (obj.venue || obj.stadium) detail.venue = obj.venue || obj.stadium;
      if (Array.isArray(obj.events)) detail.events = obj.events;
      if (Array.isArray(obj.statistics)) detail.statistics = obj.statistics;
      if (Array.isArray(obj.lineups)) detail.lineups = obj.lineups;
      if (Array.isArray(obj.h2h)) detail.h2h = obj.h2h;
    } catch (_) {}
  }

  matchDetailCache.set(matchId, { updatedAt: Date.now(), detail });
  return res.json({ ok: true, cached: false, detail });
});

app.get("/api/matches/live", createRateLimiter("matches-live", 60, 60000), async function (req, res) {
  const force = req.query.force === "1";
  if (force && matchesCache.data && Date.now() - matchesCache.updatedAt < 15000) {
    return res.json({ ...matchesCache.data, cached: true, throttledForce: true });
  }
  if (!wsConnected && hasGoalApiConfigured()) {
    connectGoalWebSocket().catch(() => {});
  }
  const payload = await runRefreshCycle(force);
  return res.json(payload);
});

// --- Authentication, User Profile & Persistent State ---
app.post("/api/auth/register", createRateLimiter("auth", 20, 60000), function (req, res) {
  const usernameRaw = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(usernameRaw)) {
    return res.status(400).json({ ok: false, error: "Username must be 3-20 letters, numbers, or underscores." });
  }
  if (password.length < 6 || password.length > 100) {
    return res.status(400).json({ ok: false, error: "Password must be at least 6 characters." });
  }

  const store = readStore();
  const exists = store.users.some((u) => u.username.toLowerCase() === usernameRaw.toLowerCase());
  if (exists) {
    return res.status(409).json({ ok: false, error: "Username already taken." });
  }

  const user = {
    id: "usr-" + crypto.randomBytes(6).toString("hex"),
    username: usernameRaw,
    displayName: usernameRaw,
    avatarUrl: "",
    passwordHash: hashPassword(password),
    favClubs: [],
    favCompetitions: [],
    savedMatches: [],
    preferences: {
      theme: "dark",
      language: "en",
      privateProfile: false,
      alerts: {
        goals: true,
        kickoff: true,
        halftime: true,
        fulltime: true,
        redCards: true,
        favClubs: true,
        community: true
      }
    },
    createdAt: new Date().toISOString()
  };

  const token = crypto.randomBytes(24).toString("hex");
  store.users.push(user);
  store.sessions[token] = { userId: user.id, createdAt: Date.now() };
  writeStore(store);

  return res.status(201).json({ ok: true, token, user: sanitizeUser(user) });
});

app.post("/api/auth/login", createRateLimiter("auth", 30, 60000), function (req, res) {
  const usernameRaw = String(req.body?.username || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  if (!usernameRaw || !password) {
    return res.status(400).json({ ok: false, error: "Username and password are required." });
  }

  const store = readStore();
  const user = store.users.find((u) => u.username.toLowerCase() === usernameRaw);
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ ok: false, error: "Invalid username or password." });
  }

  const token = crypto.randomBytes(24).toString("hex");
  store.sessions[token] = { userId: user.id, createdAt: Date.now() };
  writeStore(store);

  return res.json({ ok: true, token, user: sanitizeUser(user) });
});

app.post("/api/auth/logout", function (req, res) {
  const auth = getAuthenticatedUser(req);
  if (auth) {
    delete auth.store.sessions[auth.token];
    writeStore(auth.store);
  }
  return res.json({ ok: true });
});

app.get("/api/profile", function (req, res) {
  const auth = getAuthenticatedUser(req);
  if (!auth) {
    return res.status(401).json({ ok: false, error: "Not authenticated" });
  }
  return res.json({ ok: true, user: sanitizeUser(auth.user) });
});

app.put("/api/profile", function (req, res) {
  const auth = getAuthenticatedUser(req);
  if (!auth) {
    return res.status(401).json({ ok: false, error: "Sign in to save profile settings to the server." });
  }
  const body = req.body || {};
  if (typeof body.displayName === "string") {
    auth.user.displayName = body.displayName.trim().slice(0, 32) || auth.user.username;
  }
  if (typeof body.avatarUrl === "string") {
    const cleanUrl = body.avatarUrl.trim();
    if (!cleanUrl || /^https:\/\//i.test(cleanUrl)) {
      auth.user.avatarUrl = cleanUrl.slice(0, 240);
    }
  }
  if (Array.isArray(body.favClubs)) {
    auth.user.favClubs = body.favClubs.map((x) => String(x).trim().slice(0, 40)).filter(Boolean).slice(0, 25);
  }
  if (Array.isArray(body.favCompetitions)) {
    auth.user.favCompetitions = body.favCompetitions.map((x) => String(x).trim().slice(0, 40)).filter(Boolean).slice(0, 15);
  }
  if (Array.isArray(body.savedMatches)) {
    auth.user.savedMatches = body.savedMatches.map((x) => String(x).trim().slice(0, 80)).filter(Boolean).slice(0, 100);
  }
  if (body.preferences && typeof body.preferences === "object") {
    if (body.preferences.theme === "dark" || body.preferences.theme === "light") {
      auth.user.preferences.theme = body.preferences.theme;
    }
    if (typeof body.preferences.language === "string") {
      auth.user.preferences.language = body.preferences.language.slice(0, 12);
    }
    if (typeof body.preferences.privateProfile === "boolean") {
      auth.user.preferences.privateProfile = body.preferences.privateProfile;
    }
    if (body.preferences.alerts && typeof body.preferences.alerts === "object") {
      for (const k of ["goals", "kickoff", "halftime", "fulltime", "redCards", "favClubs", "community"]) {
        if (typeof body.preferences.alerts[k] === "boolean") {
          auth.user.preferences.alerts[k] = body.preferences.alerts[k];
        }
      }
    }
  }

  writeStore(auth.store);
  return res.json({ ok: true, user: sanitizeUser(auth.user) });
});

// --- Fan Community Chat, Moderation, Reporting & Blocking ---
const ALLOWED_ROOMS = new Set(["global", "club-arsenal", "club-mancity", "club-realmadrid", "match-live"]);
function isAllowedRoom(room) {
  return ALLOWED_ROOMS.has(room) || /^match-[a-zA-Z0-9_-]{1,50}$/.test(room);
}

app.get("/api/community/messages", function (req, res) {
  const room = String(req.query.room || "global").trim();
  if (!isAllowedRoom(room)) {
    return res.status(400).json({ ok: false, error: "Invalid chat room." });
  }
  const auth = getAuthenticatedUser(req);
  const store = readStore();
  const blockedSet = new Set(auth ? (store.blocks[auth.user.id] || []) : []);
  const list = (store.rooms[room] || []).filter((m) => !blockedSet.has(m.author));
  return res.json({ ok: true, room, messages: list.slice(0, 50) });
});

app.post("/api/community/messages", createRateLimiter("chat-post", 25, 60000), function (req, res) {
  const auth = getAuthenticatedUser(req);
  if (!auth) {
    return res.status(401).json({ ok: false, error: "Please sign in or register to post in Fan Community." });
  }
  const room = String(req.body?.room || "global").trim();
  const text = String(req.body?.text || "").trim();
  if (!isAllowedRoom(room)) {
    return res.status(400).json({ ok: false, error: "Invalid chat room." });
  }
  if (!text || text.length > 240) {
    return res.status(400).json({ ok: false, error: "Message must be between 1 and 240 characters." });
  }
  if (containsExternalLink(text)) {
    return res.status(400).json({ ok: false, error: "External links are blocked in community chat." });
  }

  if (!Array.isArray(auth.store.rooms[room])) auth.store.rooms[room] = [];
  const lastMsg = auth.store.rooms[room][0];
  if (lastMsg && lastMsg.authorId === auth.user.id && lastMsg.text === text) {
    return res.status(429).json({ ok: false, error: "Duplicate message blocked by spam protection." });
  }

  const msg = {
    id: "msg-" + crypto.randomBytes(6).toString("hex"),
    room,
    authorId: auth.user.id,
    author: auth.user.username,
    avatarUrl: auth.user.avatarUrl || "",
    text,
    createdAt: new Date().toISOString()
  };

  auth.store.rooms[room].unshift(msg);
  auth.store.rooms[room] = auth.store.rooms[room].slice(0, 100);
  writeStore(auth.store);
  broadcastSse("chat", { room, message: msg });

  return res.status(201).json({ ok: true, message: msg });
});

app.post("/api/community/report", createRateLimiter("report", 15, 60000), function (req, res) {
  const auth = getAuthenticatedUser(req);
  if (!auth) {
    return res.status(401).json({ ok: false, error: "Sign in required to report content." });
  }
  const messageId = String(req.body?.messageId || "").trim().slice(0, 60);
  const reason = String(req.body?.reason || "Spam or abuse").trim().slice(0, 140);
  if (!messageId) {
    return res.status(400).json({ ok: false, error: "messageId is required." });
  }
  auth.store.reports.push({
    id: "rep-" + crypto.randomBytes(5).toString("hex"),
    reporterId: auth.user.id,
    messageId,
    reason,
    createdAt: new Date().toISOString()
  });
  writeStore(auth.store);
  return res.json({ ok: true, reported: true });
});

app.post("/api/community/block", function (req, res) {
  const auth = getAuthenticatedUser(req);
  if (!auth) {
    return res.status(401).json({ ok: false, error: "Sign in required to block users." });
  }
  const targetUsername = String(req.body?.username || "").trim().slice(0, 30);
  if (!targetUsername || targetUsername.toLowerCase() === auth.user.username.toLowerCase()) {
    return res.status(400).json({ ok: false, error: "Invalid user to block." });
  }
  const list = Array.isArray(auth.store.blocks[auth.user.id]) ? auth.store.blocks[auth.user.id] : [];
  if (!list.includes(targetUsername)) list.push(targetUsername);
  auth.store.blocks[auth.user.id] = list;
  writeStore(auth.store);
  return res.json({ ok: true, blocked: list });
});

app.use(function (req, res) {
  res.sendFile(path.join(__dirname, "index.html"));
});

setInterval(() => {
  runRefreshCycle(true).catch(() => {});
}, Math.max(CACHE_TTL_MS, 60000));

app.listen(PORT, function () {
  console.log("M SCORE backend running on http://localhost:" + PORT);
  if (hasGoalApiConfigured()) {
    connectGoalWebSocket().catch(() => {});
  }
  runRefreshCycle(true).catch(() => {});
});
