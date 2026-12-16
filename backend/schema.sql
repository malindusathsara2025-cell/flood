CREATE TABLE IF NOT EXISTS readings (
  gauge TEXT NOT NULL,
  ts INTEGER NOT NULL,
  level REAL,
  rain REAL,
  PRIMARY KEY (gauge, ts)
);
CREATE TABLE IF NOT EXISTS status (
  gauge TEXT PRIMARY KEY,
  state INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  last_alert INTEGER NOT NULL DEFAULT 0,
  alerted_state INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS forecasts (
  day TEXT NOT NULL,
  district TEXT NOT NULL,
  issued INTEGER NOT NULL,
  rain_mm REAL,
  chance REAL,
  PRIMARY KEY (day, district, issued)
);
CREATE TABLE IF NOT EXISTS stations (
  gauge TEXT PRIMARY KEY,
  name TEXT, basin TEXT, lat REAL, lon REAL,
  alert REAL, minor REAL, major REAL, unit TEXT
);
