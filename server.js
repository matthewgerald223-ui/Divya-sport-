require("dotenv").config();
const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.FOOTBALL_API_KEY || "";
const API_BASE = process.env.FOOTBALL_API_BASE || "https://v3.football.api-sports.io";
const LIVE_POLL_MS = (Number(process.env.LIVE_POLL_SECONDS) || 25) * 1000;

// Fallback sample matches so you can test before adding a key or between live windows
const SAMPLE_LIVE_MATCHES = [
  {
    fixtureId: 900101,
    league: "Premier League",
    status: "2H",
    elapsed: 67,
    home: { id: 50, name: "Manchester City", goals: 2 },
    away: { id: 42, name: "Arsenal", goals: 1 },
    lineupsAvailable: true,
    lineups: {
      homeFormation: "4-3-3",
      awayFormation: "4-3-3",
      homeXI: [
        "Ederson",
        "Walker",
        "Dias",
        "Gvardiol",
        "Rodri",
        "Silva",
        "De Bruyne",
        "Foden",
        "Doku",
        "Haaland"
      ],
      awayXI: [
        "Raya",
        "White",
        "Saliba",
        "Gabriel",
        "Timber",
        "Rice",
        "Odegaard",
        "Partey",
        "Saka",
        "Martinelli",
        "Havertz"
      ]
    },
    events: [
      { minute: 19, team: "Manchester City", type: "Goal", detail: "Normal Goal", player: "E. Haaland" },
      { minute: 41, team: "Arsenal", type: "Goal", detail: "Normal Goal", player: "B. Saka" },
      { minute: 58, team: "Manchester City", type: "Goal", detail: "Normal Goal", player: "P. Foden" }
    ]
  }
];

const state = {
  liveMatches: SAMPLE_LIVE_MATCHES,
  lastUpdated: null,
  sourceMode: API_KEY ? "live-api" : "sample-fallback",
  lastError: null,
  lineupsCache: new Map(), // fixtureId -> { data, fetchedAt }
  eventsCache: new Map()   // fixtureId -> { data, fetchedAt }
};

function formatLiveFixture(item) {
  return {
    fixtureId: item.fixture?.id,
    league: item.league?.name || "Football",
    country: item.league?.country || "",
    status: item.fixture?.status?.short || "NS",
    elapsed: item.fixture?.status?.elapsed ?? null,
    home: {
      id: item.teams?.home?.id,
      name: item.teams?.home?.name,
      goals: item.goals?.home ?? 0
    },
    away: {
      id: item.teams?.away?.id,
      name: item.teams?.away?.name,
      goals: item.goals?.away ?? 0
    },
    events: Array.isArray(item.events)
      ? item.events.map((ev) => ({
          minute: ev.time?.elapsed ?? null,
          team: ev.team?.name || "",
          type: ev.type || "",
          detail: ev.detail || "",
          player: ev.player?.name || ""
        }))
      : []
  };
}

async function fetchFromApiSports(pathWithQuery) {
  const res = await fetch(`${API_BASE}${pathWithQuery}`, {
    headers: {
      "x-apisports-key": API_KEY
    }
  });

  if (!res.ok) {
    throw new Error(`API-Football responded with status ${res.status}`);
  }

  const json = await res.json();
  if (json.errors && Object.keys(json.errors).length > 0) {
    throw new Error(`API error: ${JSON.stringify(json.errors)}`);
  }

  return json.response || [];
}

async function pollLiveMatches() {
  if (!API_KEY) {
    state.sourceMode = "sample-fallback";
    state.lastUpdated = new Date().toISOString();
    return;
  }

  try {
    const rawMatches = await fetchFromApiSports("/fixtures?live=all");
    state.liveMatches = rawMatches.map(formatLiveFixture);
    state.lastUpdated = new Date().toISOString();
    state.sourceMode = "live-api";
    state.lastError = null;
    console.log(`[Divya Sport] Polled ${state.liveMatches.length} live matches at ${state.lastUpdated}`);
  } catch (err) {
    state.lastError = err.message;
    console.error("[Divya Sport] Live poll error:", err.message);
  }
}

// Serve the Divya Sport web UI
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// Health & status check
app.get("/api/health", (req, res) => {
  res.json({
    app: "Divya Sport",
    status: "ok",
    mode: state.sourceMode,
    liveCount: state.liveMatches.length,
    lastUpdated: state.lastUpdated,
    lastError: state.lastError
  });
});

// Cached live matches endpoint for the app
app.get("/api/matches/live", (req, res) => {
  res.json({
    app: "Divya Sport",
    mode: state.sourceMode,
    lastUpdated: state.lastUpdated,
    count: state.liveMatches.length,
    matches: state.liveMatches
  });
});

// Cached starting lineups endpoint (caches for 5 minutes once loaded)
app.get("/api/matches/:fixtureId/lineups", async (req, res) => {
  const { fixtureId } = req.params;
  const cached = state.lineupsCache.get(fixtureId);
  const fiveMinutes = 5 * 60 * 1000;

  if (cached && Date.now() - cached.fetchedAt < fiveMinutes) {
    return res.json({ fixtureId, cached: true, lineups: cached.data });
  }

  if (!API_KEY) {
    const sample = SAMPLE_LIVE_MATCHES.find((m) => String(m.fixtureId) === String(fixtureId));
    return res.json({
      fixtureId,
      mode: "sample-fallback",
      lineups: sample ? sample.lineups : null
    });
  }

  try {
    const rawLineups = await fetchFromApiSports(`/fixtures/lineups?fixture=${fixtureId}`);
    state.lineupsCache.set(fixtureId, { data: rawLineups, fetchedAt: Date.now() });
    res.json({ fixtureId, cached: false, lineups: rawLineups });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Cached match events endpoint (goals, cards, substitutions)
app.get("/api/matches/:fixtureId/events", async (req, res) => {
  const { fixtureId } = req.params;
  const cached = state.eventsCache.get(fixtureId);
  const twentySeconds = 20 * 1000;

  if (cached && Date.now() - cached.fetchedAt < twentySeconds) {
    return res.json({ fixtureId, cached: true, events: cached.data });
  }

  if (!API_KEY) {
    const sample = SAMPLE_LIVE_MATCHES.find((m) => String(m.fixtureId) === String(fixtureId));
    return res.json({
      fixtureId,
      mode: "sample-fallback",
      events: sample ? sample.events : []
    });
  }

  try {
    const rawEvents = await fetchFromApiSports(`/fixtures/events?fixture=${fixtureId}`);
    state.eventsCache.set(fixtureId, { data: rawEvents, fetchedAt: Date.now() });
    res.json({ fixtureId, cached: false, events: rawEvents });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.listen(PORT, async () => {
  console.log(`Divya Sport backend running on http://localhost:${PORT}`);
  await pollLiveMatches();
  setInterval(pollLiveMatches, LIVE_POLL_MS);
});
