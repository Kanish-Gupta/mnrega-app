// server.js
const express = require("express");
const axios = require("axios");
const cron = require("node-cron");
const sqlite3 = require("sqlite3").verbose();
const path = require("path");
const cors = require("cors");

const app = express();
app.use(express.json());
app.use(cors());

// Serve frontend static files
app.use(express.static(path.join(__dirname, "public")));

const DB_PATH = path.join(__dirname, "data.db");
const db = new sqlite3.Database(DB_PATH);

// Config: set via environment variables or defaults
const PORT = process.env.PORT || 3000;
const DATA_GOV_API_KEY = process.env.DATA_GOV_API_KEY || ""; // optional
// For demonstration we use Uttar Pradesh (state_id as used by data.gov.in dataset). You can change.
const STATE_NAME = process.env.STATE_NAME || "Uttar Pradesh";

// Data.gov.in dataset endpoint (catalog link in assignment)
// NOTE: the actual endpoint path /api/resource/... may vary; the code tries a common pattern and falls back to mock.
// Replace RESOURCE_ID with the actual resource id if you have it (optional).
const DATA_GOV_RESOURCE_ID = process.env.DATA_GOV_RESOURCE_ID || ""; // optional: put resource id here

// Create tables
db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS cached_metrics (
      district TEXT PRIMARY KEY,
      raw_json TEXT,
      last_updated INTEGER
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS metadata (
      key TEXT PRIMARY KEY,
      value TEXT
    )
  `);
});

// Simple mock data (fallback) for demo (UP)
const MOCK_DATA = {
  Agra: {
    workDays: 45,
    timelyPay: 85,
    reach: 180000,
    history: [
      { date: "2024-06", workDays: 43 },
      { date: "2024-05", workDays: 40 },
      { date: "2024-04", workDays: 38 },
    ],
  },
  Lucknow: {
    workDays: 55,
    timelyPay: 92,
    reach: 250000,
    history: [
      { date: "2024-06", workDays: 53 },
      { date: "2024-05", workDays: 51 },
      { date: "2024-04", workDays: 49 },
    ],
  },
  Varanasi: {
    workDays: 35,
    timelyPay: 78,
    reach: 120000,
    history: [
      { date: "2024-06", workDays: 34 },
      { date: "2024-05", workDays: 32 },
      { date: "2024-04", workDays: 30 },
    ],
  },
  Gonda: {
    workDays: 62,
    timelyPay: 95,
    reach: 300000,
    history: [
      { date: "2024-06", workDays: 60 },
      { date: "2024-05", workDays: 58 },
      { date: "2024-04", workDays: 55 },
    ],
  },
  Meerut: {
    workDays: 48,
    timelyPay: 88,
    reach: 210000,
    history: [
      { date: "2024-06", workDays: 47 },
      { date: "2024-05", workDays: 45 },
      { date: "2024-04", workDays: 42 },
    ],
  },
};

// Utility: save whole-state snapshot
function saveSnapshotToDB(snapshotObj) {
  const now = Date.now();
  const stmt = db.prepare(
    "INSERT OR REPLACE INTO metadata(key, value) VALUES(?, ?)"
  );
  stmt.run("last_snapshot", JSON.stringify({ snapshotObj, ts: now }), (err) => {
    if (err) console.error("Failed to save metadata snapshot", err);
    stmt.finalize();
  });
  // Also save per-district rows for quick individual queries
  Object.entries(snapshotObj).forEach(([district, data]) => {
    db.run(
      "INSERT OR REPLACE INTO cached_metrics(district, raw_json, last_updated) VALUES(?, ?, ?)",
      [district, JSON.stringify(data), now],
      (err) => {
        if (err) console.error("Failed to upsert district", district, err);
      }
    );
  });
}

// Utility: get all cached entries
function getAllCached(cb) {
  db.all(
    "SELECT district, raw_json, last_updated FROM cached_metrics",
    (err, rows) => {
      if (err) {
        cb(err);
        return;
      }
      const out = {};
      rows.forEach((r) => {
        try {
          out[r.district] = JSON.parse(r.raw_json);
          out[r.district].last_updated = r.last_updated;
        } catch (e) {
          // skip
        }
      });
      cb(null, out);
    }
  );
}

// Function: fetch from data.gov.in (best-effort)
async function fetchFromDataGov() {
  // If user provided resource id, try to use it
  if (DATA_GOV_RESOURCE_ID) {
    // Data.gov.in typical pattern (this may need adjustment for exact resource)
    const url = `https://data.gov.in/api/datastore/resource.json?resource_id=${DATA_GOV_RESOURCE_ID}&api-key=${DATA_GOV_API_KEY}`;
    try {
      const resp = await axios.get(url, { timeout: 15000 });
      // Transform resp.data according to dataset structure. Here we try to parse to district keyed object.
      // This is best-effort: if the dataset has monthly rows with district and metric fields, map them.
      if (resp.data && resp.data.records) {
        const records = resp.data.records;
        // Attempt to create summary per district: latest record per district
        const byDistrict = {};
        records.forEach((rec) => {
          const district =
            rec.district || rec.name || rec.DISTRICT || "Unknown";
          // pick fields heuristically (these vary by dataset)
          const workDays =
            rec.avg_workdays ||
            rec.workdays ||
            parseFloat(rec["avg_workdays"]) ||
            parseFloat(rec["work_days"]) ||
            0;
          const timelyPay =
            rec.timely_pay_percent ||
            rec.timely ||
            parseFloat(rec["timely_pay_percent"]) ||
            parseFloat(rec["timely_pay"]) ||
            0;
          const reach =
            parseInt(
              rec.reach || rec.households || rec["jobcard_holders"] || 0,
              10
            ) || 0;
          const date = rec.month || rec.date || rec["report_month"] || null;

          if (!byDistrict[district]) {
            byDistrict[district] = {
              workDays: 0,
              timelyPay: 0,
              reach: 0,
              history: [],
            };
          }
          const item = {
            date: date || new Date().toISOString().slice(0, 7),
            workDays: workDays ? Number(workDays) : 0,
          };
          byDistrict[district].history.push(item);
          // keep last values as summary (simple heuristic)
          byDistrict[district].workDays = item.workDays;
          byDistrict[district].timelyPay = timelyPay
            ? Number(timelyPay)
            : byDistrict[district].timelyPay || 0;
          byDistrict[district].reach = reach || byDistrict[district].reach || 0;
        });
        return byDistrict;
      }
    } catch (e) {
      console.warn("Data.gov fetch failed:", e.message || e);
      throw e;
    }
  }

  // If we reach here or resource id not set, throw to trigger fallback in caller.
  throw new Error("No resource id provided or dataset fetch failed");
}

// Public API: get snapshot of all districts (cached)
app.get("/api/districts", (req, res) => {
  getAllCached((err, data) => {
    if (err) return res.status(500).json({ error: "db_error" });
    if (Object.keys(data).length === 0) {
      // return mock fallback
      return res.json({ source: "mock", state: STATE_NAME, data: MOCK_DATA });
    }
    res.json({ source: "cache", state: STATE_NAME, data });
  });
});

// Get single district
app.get("/api/districts/:district", (req, res) => {
  const district = req.params.district;
  db.get(
    "SELECT raw_json, last_updated FROM cached_metrics WHERE district = ?",
    [district],
    (err, row) => {
      if (err) return res.status(500).json({ error: "db_error" });
      if (!row) {
        // fallback to mock
        if (MOCK_DATA[district]) {
          return res.json({
            source: "mock",
            district,
            data: MOCK_DATA[district],
          });
        }
        return res.status(404).json({ error: "not_found" });
      }
      try {
        const data = JSON.parse(row.raw_json);
        res.json({
          source: "cache",
          district,
          data,
          last_updated: row.last_updated,
        });
      } catch (e) {
        res.status(500).json({ error: "parse_error" });
      }
    }
  );
});

// Manual refresh endpoint (protected by a simple env token optionally)
app.post("/api/refresh", async (req, res) => {
  const token = req.headers["x-refresh-token"] || req.body.token || "";
  const REFRESH_TOKEN = process.env.REFRESH_TOKEN || ""; // optional secret
  if (REFRESH_TOKEN && token !== REFRESH_TOKEN) {
    return res.status(403).json({ error: "forbidden" });
  }
  try {
    const snapshot = await fetchAndCache();
    return res.json({
      ok: true,
      snapshotPreviewSize: Object.keys(snapshot).length,
    });
  } catch (e) {
    console.error("Manual refresh failed:", e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// fetchAndCache: tries data.gov then falls back to mock
async function fetchAndCache() {
  try {
    console.log("Trying upstream data.gov fetch...");
    const upstream = await fetchFromDataGov();
    if (!upstream || Object.keys(upstream).length === 0)
      throw new Error("upstream empty");
    saveSnapshotToDB(upstream);
    console.log(
      "Saved upstream snapshot to DB (size):",
      Object.keys(upstream).length
    );
    return upstream;
  } catch (e) {
    console.warn(
      "Upstream fetch failed, will use fallback/mock and keep existing cache if present."
    );
    // Try to use existing cache; if empty, fallback to MOCK_DATA
    return new Promise((resolve, reject) => {
      getAllCached((err, cur) => {
        if (err) return reject(err);
        if (Object.keys(cur).length > 0) return resolve(cur);
        // nothing cached -> use mock
        saveSnapshotToDB(MOCK_DATA);
        console.log("Injected MOCK_DATA into cache.");
        return resolve(MOCK_DATA);
      });
    });
  }
}

// Schedule periodic refresh (every 6 hours)
cron.schedule(
  "0 */6 * * *",
  async () => {
    console.log("Cron: periodic fetch triggered at", new Date().toISOString());
    try {
      await fetchAndCache();
    } catch (e) {
      console.error("Cron fetch error", e.message || e);
    }
  },
  {
    scheduled: true,
    timezone: "Asia/Kolkata",
  }
);

// Kick off an initial fetch on startup (non-blocking)
fetchAndCache().catch((e) =>
  console.error("Initial fetch failed", e.message || e)
);

// SPA fallback - serve index.html for any other route (nice for hosting)
// Fallback route for SPA
app.use((req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// Start server
app.listen(PORT, () => {
  console.log(`Server started on port ${PORT}. Visit http://localhost:${PORT}`);
});
