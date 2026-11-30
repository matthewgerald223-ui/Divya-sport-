const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const FOOTBALL_DATA_TOKEN =
  process.env.FOOTBALL_DATA_TOKEN || process.env.FOOTBALL_API_KEY || "";
const CACHE_TTL_MS = Number(process.env.CACHE_SECONDS || 60) * 1000;
const BASE_API_URL = "https://api.football-data.org/v4/matches";

let matchesCache = {
  updatedAt: 0,
  data: null
};

function pickFirst(...values) {
  for (const val of values) {
    if (val !== undefined && val !== null && val !== "") {
      return val;
    }
  }
  return null;
}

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
      return "LIVE";
    case "PAUSED":
      return "HT";
    case "FINISHED":
      return "FT";
    case "TIMED":
    case "SCHEDULED":
      return "UPCOMING";
    case "POSTPONED":
      return "POSTPONED";
    case "CANCELLED":
      return "CANCELLED";
    default:
      return pickFirst(status, "SCHEDULED");
  }
}

function mapMatch(match, todayIso) {
  const isLiveOrFinished = ["IN_PLAY", "PAUSED", "FINISHED"].includes(
    match.status
  );
  const homeScore = isLiveOrFinished
    ? pickFirst(
        match.score && match.score.fullTime && match.score.fullTime.home,
        match.score && match.score.halfTime && match.score.halfTime.home,
        0
      )
    : null;
  const awayScore = isLiveOrFinished
    ? pickFirst(
        match.score && match.score.fullTime && match.score.fullTime.away,
        match.score && match.score.halfTime && match.score.halfTime.away,
        0
      )
    : null;

  const kickoff = pickFirst(match.utcDate, null);
  const matchDay = kickoff ? String(kickoff).slice(0, 10) : todayIso;
  const isToday = matchDay === todayIso;

  return {
    id: match.id,
    competition: pickFirst(
      match.competition && match.competition.name,
      "Football"
    ),
    competitionCode: pickFirst(
      match.competition && match.competition.code,
      ""
    ),
    status: formatStatusLabel(match.status),
    rawStatus: pickFirst(match.status, "SCHEDULED"),
    minute:
      match.status === "IN_PLAY" && match.minute ? `${match.minute}'` : "",
    kickoff,
    matchDay,
    isToday,
    homeTeam: pickFirst(
      match.homeTeam && match.homeTeam.shortName,
      match.homeTeam && match.homeTeam.name,
      "Home Team"
    ),
    awayTeam: pickFirst(
      match.awayTeam && match.awayTeam.shortName,
      match.awayTeam && match.awayTeam.name,
      "Away Team"
    ),
    homeScore,
    awayScore,
    events: []
  };
}

async function fetchMatchesFromProvider(token) {
  const nowDate = new Date();
  const todayIso = toIsoDate(nowDate);
  const endDate = new Date(nowDate.getTime() + 3 * 24 * 60 * 60 * 1000);
  const dateToIso = toIsoDate(endDate);

  const rangedUrl = `${BASE_API_URL}?dateFrom=${todayIso}&dateTo=${dateToIso}`;

  let response = await fetch(rangedUrl, {
    method: "GET",
    headers: {
      "X-Auth-Token": token,
      Accept: "application/json"
    }
  });

  if (!response.ok && [400, 403, 422].includes(response.status)) {
    response = await fetch(BASE_API_URL, {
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
      `football-data.org HTTP ${response.status}: ${errorText.slice(0, 140)}`
    );
  }

  const json = await response.json();
  const rawMatches = Array.isArray(json.matches) ? json.matches : [];
  const mappedMatches = rawMatches.map((m) => mapMatch(m, todayIso));

  const liveMatches = mappedMatches.filter((m) =>
    ["IN_PLAY", "PAUSED"].includes(m.rawStatus)
  );
  const todayMatches = mappedMatches.filter((m) => m.isToday);

  return {
    todayIso,
    liveCount: liveMatches.length,
    todayCount: todayMatches.length,
    totalCount: mappedMatches.length,
    matches: mappedMatches
  };
}

app.use(express.static(path.join(__dirname)));

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    service: "Divya Sport",
    provider: FOOTBALL_DATA_TOKEN ? "football-data.org" : "sample-fallback",
    hasToken: Boolean(FOOTBALL_DATA_TOKEN),
    cacheAgeSeconds: matchesCache.updatedAt
      ? Math.floor((Date.now() - matchesCache.updatedAt) / 1000)
      : null
  });
});

app.get("/api/matches/live", async (req, res) => {
  const now = Date.now();

  if (matchesCache.data && now - matchesCache.updatedAt < CACHE_TTL_MS) {
    return res.json(
      Object.assign({}, matchesCache.data, { cached: true })
    );
  }

  if (!FOOTBALL_DATA_TOKEN) {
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
    const result = await fetchMatchesFromProvider(FOOTBALL_DATA_TOKEN);
    const hasMatches = result.matches.length > 0;

    const payload = {
      mode:
        result.liveCount > 0
          ? "football-data-live"
          : hasMatches
            ? "football-data-window"
            : "sample-fallback",
      provider: "football-data.org",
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
    console.error("Error fetching from football-data.org:", err.message);

    if (matchesCache.data) {
      return res.json(
        Object.assign({}, matchesCache.data, {
          cached: true,
          staleWarning: err.message
        })
      );
    }

    return res.json({
      mode: "sample-fallback",
      provider: "football-data.org",
      cached: false,
      error: err.message,
      liveCount: 1,
      todayCount: 1,
      count: SAMPLE_MATCHES.length,
      matches: SAMPLE_MATCHES
    });
  }
});

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, () => {
  console.log(`Divya Sport backend running on http://localhost:${PORT}`);
});
