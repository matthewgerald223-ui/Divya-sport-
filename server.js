const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const FOOTBALL_DATA_TOKEN =
  process.env.FOOTBALL_DATA_TOKEN || process.env.FOOTBALL_API_KEY || "";
const CACHE_TTL_MS = Number(process.env.CACHE_SECONDS || 60) * 1000;
const API_URL = "https://api.football-data.org/v4/matches";

let matchesCache = {
  updatedAt: 0,
  data: null
};

const SAMPLE_MATCHES = [
  {
    id: "sample-mci-ars",
    competition: "Premier League",
    status: "LIVE",
    rawStatus: "IN_PLAY",
    minute: "67'",
    kickoff: null,
    homeTeam: "Manchester City",
    awayTeam: "Arsenal",
    homeScore: 2,
    awayScore: 1,
    events: [
      "19' E. Haaland (Manchester City) — Normal Goal",
      "41' B. Saka (Arsenal) — Normal Goal",
      "58' P. Foden (Manchester City) — Normal Goal"
    ]
  }
];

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
      return status || "SCHEDULED";
  }
}

function mapMatch(match) {
  const isLiveOrFinished = ["IN_PLAY", "PAUSED", "FINISHED"].includes(
    match.status
  );
  const homeScore = isLiveOrFinished
    ? (match.score?.fullTime?.home ?? match.score?.halfTime?.home ?? 0)
    : null;
  const awayScore = isLiveOrFinished
    ? (match.score?.fullTime?.away ?? match.score?.halfTime?.away ?? 0)
    : null;

  return {
    id: match.id,
    competition: match.competition?.name || "Football",
    competitionCode: match.competition?.code || "",
    status: formatStatusLabel(match.status),
    rawStatus: match.status || "SCHEDULED",
    minute:
      match.status === "IN_PLAY" && match.minute ? `${match.minute}'` : "",
    kickoff: match.utcDate || null,
    homeTeam: match.homeTeam?.shortName || match.homeTeam?.name || "Home Team",
    awayTeam: match.awayTeam?.shortName || match.awayTeam?.name || "Away Team",
    homeScore,
    awayScore,
    events: []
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
    return res.json({
      ...matchesCache.data,
      cached: true
    });
  }

  if (!FOOTBALL_DATA_TOKEN) {
    return res.json({
      mode: "sample-fallback",
      provider: "sample-fallback",
      cached: false,
      count: SAMPLE_MATCHES.length,
      matches: SAMPLE_MATCHES
    });
  }

  try {
    const response = await fetch(API_URL, {
      method: "GET",
      headers: {
        "X-Auth-Token": FOOTBALL_DATA_TOKEN,
        Accept: "application/json"
      }
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `football-data.org HTTP ${response.status}: ${errorText.slice(0, 140)}`
      );
    }

    const json = await response.json();
    const rawMatches = Array.isArray(json.matches) ? json.matches : [];

    const liveMatches = rawMatches.filter((m) =>
      ["IN_PLAY", "PAUSED"].includes(m.status)
    );
    const activeList = liveMatches.length > 0 ? liveMatches : rawMatches;
    const mappedMatches = activeList.map(mapMatch);

    const payload = {
      mode:
        liveMatches.length > 0
          ? "football-data-live"
          : rawMatches.length > 0
            ? "football-data-today"
            : "sample-fallback",
      provider: "football-data.org",
      cached: false,
      liveCount: liveMatches.length,
      count: mappedMatches.length > 0 ? mappedMatches.length : SAMPLE_MATCHES.length,
      matches: mappedMatches.length > 0 ? mappedMatches : SAMPLE_MATCHES
    };

    matchesCache = {
      updatedAt: now,
      data: payload
    };

    return res.json(payload);
  } catch (err) {
    console.error("Error fetching from football-data.org:", err.message);

    if (matchesCache.data) {
      return res.json({
        ...matchesCache.data,
        cached: true,
        staleWarning: err.message
      });
    }

    return res.json({
      mode: "sample-fallback",
      provider: "football-data.org",
      cached: false,
      error: err.message,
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
