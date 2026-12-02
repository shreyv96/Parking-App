// Database setup (SQLite via Node's built-in node:sqlite — no native build needed).
const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PHOTO_DIR = path.join(DATA_DIR, 'photos');
fs.mkdirSync(PHOTO_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'parking.db'));

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'staff',      -- staff | supervisor | manager
  status        TEXT NOT NULL DEFAULT 'pending',    -- pending | approved | rejected | disabled
  created_at    TEXT NOT NULL,
  reviewed_by   TEXT,
  reviewed_at   TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS spots (
  id         INTEGER PRIMARY KEY,
  garage     TEXT NOT NULL,                         -- VIP | REGULAR
  label      TEXT NOT NULL,
  info       TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  active     INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS spots_unique_label ON spots(garage, label) WHERE active = 1;

CREATE TABLE IF NOT EXISTS parkings (
  id                  INTEGER PRIMARY KEY,
  spot_id             INTEGER NOT NULL REFERENCES spots(id),
  garage              TEXT NOT NULL,
  spot_label          TEXT NOT NULL,
  guest_name          TEXT NOT NULL,
  room_number         TEXT NOT NULL DEFAULT '',
  registration        TEXT NOT NULL,
  car_brand           TEXT NOT NULL DEFAULT '',
  departure_date      TEXT NOT NULL DEFAULT '',
  parked_by           TEXT NOT NULL DEFAULT '',
  charged             TEXT NOT NULL DEFAULT '',
  notes               TEXT NOT NULL DEFAULT '',
  photo               TEXT,
  parked_at           TEXT NOT NULL,
  created_by_name     TEXT NOT NULL DEFAULT '',
  updated_at          TEXT,
  updated_by_name     TEXT,
  checked_out_at      TEXT,
  checked_out_by_name TEXT
);
-- Only one car may occupy a spot at a time.
CREATE UNIQUE INDEX IF NOT EXISTS one_car_per_spot ON parkings(spot_id) WHERE checked_out_at IS NULL;
CREATE INDEX IF NOT EXISTS parkings_checked_out ON parkings(checked_out_at);
`);

// Seed the spots from the hotel's existing parking sheet the first time the app runs.
const spotCount = db.prepare('SELECT COUNT(*) AS n FROM spots').get().n;
if (spotCount === 0) {
  const seed = {
    REGULAR: [
      ['1'], ['3'], ['4'], ['5', 'Narrow lot'], ['6', 'Narrow lot'], ['7', 'Narrow lot'],
      ['8', 'Narrow lot'], ['14', 'Big lot'], ['312'], ['314'],
    ],
    VIP: [
      ['1'], ['2'], ['3'],
      ['4', 'Bakery key – reserved exclusively for the bakery, even if the key is available.'],
      ['5'], ['6'], ['7', 'Petter'], ['8', 'Petter'], ['9', 'Petter'], ['10'], ['11'],
      ['16'], ['18', 'General Manager'], ['HCP', 'Accessible spot'],
    ],
  };
  const insert = db.prepare('INSERT INTO spots (garage, label, info, sort_order) VALUES (?, ?, ?, ?)');
  for (const [garage, spots] of Object.entries(seed)) {
    spots.forEach(([label, info = ''], i) => insert.run(garage, label, info, (i + 1) * 10));
  }
}

module.exports = { db, PHOTO_DIR };
