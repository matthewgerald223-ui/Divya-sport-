require("dotenv").config();
const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

const APISPORTS_KEY = (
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

const CACHE_TTL_MS =
  Number(process.env.CACHE_SECONDS || process.env.LIVE_POLL_SECONDS || 45) *
  1000;
const STANDINGS_TTL_MS = 15 * 60 * 1000;
const SCORERS_TTL_MS = 15 * 60 * 1000;
const MATCH_DETAIL_TTL_MS = 60 * 1000;

const LEAGUE_TO_APISPORTS_ID = {
  PL: 39,
  PD: 140,
  SA: 135,
  BL1: 78,
  FL1: 61,
  CL: 2
};

const LEAGUE_CANONICAL_NAMES = {
  "Primera Division": "La Liga",
  "Primeira Liga": "Liga Portugal",
  Championship: "EFL Championship",
  "UEFA Champions League": "Champions League",
  "Campeonato Brasileiro Serie A": "Brasileirao"
};

let matchesCache = {
  updatedAt: 0,
  data: null
};

const standingsCache = new Map();
const scorersCache = new Map();
const matchDetailCache = new Map();

const SAMPLE_MATCHES = [
  {
    id: "sample-mci-ars",
    source: "sample",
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
    homeTeamId: null,
    awayTeamId: null,
    homeCrest: "",
    awayCrest: "",
    homeScore: 2,
    awayScore: 1,
    events: [
      { minute: "18'", team: "Manchester City", type: "Goal", detail: "Erling Haaland", assist: "Kevin De Bruyne" },
      { minute: "41'", team: "Arsenal", type: "Goal", detail: "Bukayo Saka", assist: "Martin Odegaard" },
      { minute: "58'", team: "Manchester City", type: "Goal", detail: "Phil Foden", assist: "Rodri" }
    ]
  }
];

function toIsoDate(dateObj) {
  return dateObj.toISOString().slice(0, 10);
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
    "spurs": "tottenham hotspur",
    "tottenham": "tottenham hotspur",
    "tottenham hotspur": "tottenham hotspur",
    "atletico madrid": "atletico madrid",
    "atletico de madrid": "atletico madrid",
    "athletic bilbao": "athletic club",
    "athletic club": "athletic club",
    "real betis": "real betis",
    "betis": "real betis",
    "inter milan": "internazionale",
    "internazionale": "internazionale",
    "ac milan": "milan",
    "milan": "milan",
    "psg": "paris saint germain",
    "paris sg": "paris saint germain",
    "paris saint germain": "paris saint germain",
    "bayern munich": "bayern munchen",
    "bayern munchen": "bayern munchen",
    "borussia dortmund": "borussia dortmund",
    "dortmund": "borussia dortmund",
    "brighton hove albion": "brighton",
    "brighton": "brighton",
    "wolverhampton wanderers": "wolves",
    "wolves": "wolves",
    "newcastle united": "newcastle",
    "newcastle": "newcastle",
    "west ham united": "west ham",
    "west ham": "west ham"
  };

  return aliases[s] || s;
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

  return {
    id: "fd-" + String(match.id),
    providerId: String(match.id),
    source: "football-data.org",
    competition: canonicalCompetitionName(
      match.competition && match.competition.name
    ),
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
    homeTeamId: (match.homeTeam && match.homeTeam.id) || null,
    awayTeamId: (match.awayTeam && match.awayTeam.id) || null,
    homeCrest: (match.homeTeam && match.homeTeam.crest) || "",
    awayCrest: (match.awayTeam && match.awayTeam.crest) || "",
    homeScore: homeScore,
    awayScore: awayScore,
    events: goals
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

  return {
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
    homeTeamId: (teams.home && teams.home.id) || null,
    awayTeamId: (teams.away && teams.away.id) || null,
    homeCrest: (teams.home && teams.home.logo) || "",
    awayCrest: (teams.away && teams.away.logo) || "",
    homeScore: showScore ? (goals.home ?? 0) : null,
    awayScore: showScore ? (goals.away ?? 0) : null,
    events: events
  };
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

async function apiSportsGet(endpointPath) {
  const url = getApiSportsBase() + endpointPath;
  const response = await fetch(url, {
    method: "GET",
    headers: {
      "x-apisports-key": APISPORTS_KEY,
      Accept: "application/json"
    }
  });
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      "API-Sports HTTP " + response.status + ": " + errorText.slice(0, 120)
    );
  }
  return response.json();
}

async function footballDataGet(endpointPath) {
  const url = getFootballDataBase() + endpointPath;
  const response = await fetch(url, {
    method: "GET",
    headers: {
      "X-Auth-Token": FOOTBALL_DATA_TOKEN,
      Accept: "application/json"
    }
  });
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      "football-data.org HTTP " +
        response.status +
        ": " +
        errorText.slice(0, 120)
    );
  }
  return response.json();
}

async function fetchApiSportsMatches(yesterdayIso, dateToIso, todayIso) {
  const json = await apiSportsGet(
    "/fixtures?from=" +
      encodeURIComponent(yesterdayIso) +
      "&to=" +
      encodeURIComponent(dateToIso)
  );
  const rawItems = Array.isArray(json.response) ? json.response : [];
  return rawItems.map(function (item) {
    return mapApiSportsFixture(item, todayIso);
  });
}

async function fetchFootballDataMatches(yesterdayIso, dateToIso, todayIso) {
  const rangedPath =
    "/matches?dateFrom=" +
    encodeURIComponent(yesterdayIso) +
    "&dateTo=" +
    encodeURIComponent(dateToIso);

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

function mergeMatches(primaryList, secondaryList) {
  const seen = new Set();
  const merged = [];

  function addItem(m) {
    const dayKey = m.matchDay || "";
    const hKey = canonicalTeamKey(m.homeTeam);
    const aKey = canonicalTeamKey(m.awayTeam);
    const key = dayKey + "|" + hKey + "|" + aKey;
    if (hKey && aKey && seen.has(key)) return;
    if (hKey && aKey) seen.add(key);
    merged.push(m);
  }

  // Prefer API-Sports first because its fixture IDs unlock events, lineups, stats, and H2H
  primaryList.forEach(addItem);
  secondaryList.forEach(addItem);
  return merged;
}

async function fetchCombinedMatches() {
  const nowDate = new Date();
  const todayIso = toIsoDate(nowDate);
  const yesterdayIso = toIsoDate(
    new Date(nowDate.getTime() - 24 * 60 * 60 * 1000)
  );
  const dateToIso = toIsoDate(
    new Date(nowDate.getTime() + 3 * 24 * 60 * 60 * 1000)
  );

  const tasks = [];
  const activeProviders = [];

  if (APISPORTS_KEY) {
    activeProviders.push("api-sports");
    tasks.push(
      fetchApiSportsMatches(yesterdayIso, dateToIso, todayIso).catch(function (
        err
      ) {
        console.error("API-Sports matches error:", err.message);
        return [];
      })
    );
  }

  if (FOOTBALL_DATA_TOKEN) {
    activeProviders.push("football-data.org");
    tasks.push(
      fetchFootballDataMatches(yesterdayIso, dateToIso, todayIso).catch(
        function (err) {
          console.error("football-data.org matches error:", err.message);
          return [];
        }
      )
    );
  }

  const results = await Promise.all(tasks);
  const apiSportsList = APISPORTS_KEY ? results[0] || [] : [];
  const footballDataList = FOOTBALL_DATA_TOKEN
    ? results[APISPORTS_KEY ? 1 : 0] || []
    : [];

  const combined = mergeMatches(apiSportsList, footballDataList);
  const liveMatches = combined.filter(function (m) {
    return m.status === "LIVE" || m.status === "HT";
  });
  const todayMatches = combined.filter(function (m) {
    return m.isToday;
  });

  return {
    providers: activeProviders,
    todayIso: todayIso,
    liveCount: liveMatches.length,
    todayCount: todayMatches.length,
    totalCount: combined.length,
    matches: combined
  };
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
    } catch (_) {}
  }

  if (FOOTBALL_DATA_TOKEN) {
    const json = await footballDataGet(
      "/competitions/" + encodeURIComponent(cleanCode) + "/scorers"
    );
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
            startXI: (lu.startXI || []).map(function (x) {
              return x.player ? (x.player.number ? x.player.number + ". " : "") + x.player.name : "";
            }).filter(Boolean),
            substitutes: (lu.substitutes || []).slice(0, 7).map(function (x) {
              return x.player ? x.player.name : "";
            }).filter(Boolean)
          };
        });
      }

      const hId = cachedMatch && cachedMatch.homeTeamId;
      const aId = cachedMatch && cachedMatch.awayTeamId;
      if (hId && aId) {
        try {
          const h2hJson = await apiSportsGet(
            "/fixtures/headtohead?h2h=" +
              encodeURIComponent(String(hId) + "-" + String(aId)) +
              "&last=5"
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
              startXI: sideObj.lineup.map(function (p) {
                return p.name || "";
              }).filter(Boolean),
              substitutes: (sideObj.bench || []).slice(0, 7).map(function (p) {
                return p.name || "";
              }).filter(Boolean)
            };
          });
      }

      if (
        h2hRes.status === "fulfilled" &&
        h2hRes.value &&
        Array.isArray(h2hRes.value.matches)
      ) {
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
  }

  return detail;
}

app.use(cors());
app.use(express.static(path.join(__dirname)));

app.get("/api/health", function (req, res) {
  const providers = [];
  if (APISPORTS_KEY) providers.push("api-sports");
  if (FOOTBALL_DATA_TOKEN) providers.push("football-data.org");

  res.json({
    ok: true,
    service: "Divya Sport",
    provider: providers.length ? providers.join(" + ") : "sample-fallback",
    providers: providers,
    hasApiSportsKey: Boolean(APISPORTS_KEY),
    hasFootballDataToken: Boolean(FOOTBALL_DATA_TOKEN),
    hasToken: providers.length > 0,
    cacheAgeSeconds: matchesCache.updatedAt
      ? Math.floor((Date.now() - matchesCache.updatedAt) / 1000)
      : null
  });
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

  if (!APISPORTS_KEY && !FOOTBALL_DATA_TOKEN) {
    return res.json({ ok: false, code: code, table: [], requiresToken: true });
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
    return res.json({
      ok: true,
      code: code,
      cached: true,
      scorers: cached.scorers
    });
  }

  if (!APISPORTS_KEY && !FOOTBALL_DATA_TOKEN) {
    return res.json({
      ok: false,
      code: code,
      scorers: [],
      requiresToken: true
    });
  }

  try {
    const scorers = await fetchScorersCombined(code);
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

  if (!APISPORTS_KEY && !FOOTBALL_DATA_TOKEN) {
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
    const result = await fetchCombinedMatches();
    const hasMatches = result.matches.length > 0;
    const providerLabel = result.providers.join(" + ") || "combined";

    const payload = {
      mode:
        result.liveCount > 0
          ? providerLabel + "-live"
          : hasMatches
            ? providerLabel + "-window"
            : "empty-live",
      provider: providerLabel,
      providers: result.providers,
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
