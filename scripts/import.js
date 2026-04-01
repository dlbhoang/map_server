/**
 * Import OSM PBF → SQLite
 * Chạy: node scripts/import.js
 * Yêu cầu: brew install osmium-tool
 */
import Database from 'better-sqlite3'
import { execSync, spawn } from 'child_process'
import { existsSync } from 'fs'
import { resolve } from 'path'

const PBF     = resolve('./data/vietnam-latest.osm.pbf')
const DB_PATH = resolve('./data/geocoding.db')

if (!existsSync(PBF)) {
  console.error('Chua co file PBF. Chay: node scripts/download.js')
  process.exit(1)
}

try { execSync('osmium --version', { stdio: 'ignore' }) }
catch {
  console.error('Thieu osmium-tool. Chay: brew install osmium-tool')
  process.exit(1)
}

console.log('Mo SQLite:', DB_PATH)
const db = new Database(DB_PATH)
db.pragma('journal_mode = WAL')
db.pragma('synchronous = NORMAL')
db.pragma('cache_size = -65536')
db.pragma('temp_store = MEMORY')

db.exec(`
  DROP TABLE IF EXISTS places;
  DROP TABLE IF EXISTS roads;
  DROP TABLE IF EXISTS admin_areas;
  DROP TABLE IF EXISTS places_fts;

  CREATE TABLE places (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    osm_id      INTEGER,
    name        TEXT,
    name_vi     TEXT,
    place       TEXT,
    amenity     TEXT,
    shop        TEXT,
    tourism     TEXT,
    highway     TEXT,
    admin_level INTEGER,
    lon         REAL NOT NULL,
    lat         REAL NOT NULL
  );

  CREATE TABLE roads (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    osm_id        INTEGER,
    name          TEXT,
    highway       TEXT,
    oneway        TEXT,
    junction      TEXT,
    access        TEXT,
    motor_vehicle TEXT,
    bicycle       TEXT,
    foot          TEXT,
    lon_min       REAL, lat_min REAL,
    lon_max       REAL, lat_max REAL,
    coords        TEXT NOT NULL
  );
`)

const insertPlace = db.prepare(`
  INSERT INTO places (osm_id,name,name_vi,place,amenity,shop,tourism,highway,admin_level,lon,lat)
  VALUES (?,?,?,?,?,?,?,?,?,?,?)
`)
const insertRoad = db.prepare(`
  INSERT INTO roads (
    osm_id, name, highway, oneway, junction, access, motor_vehicle, bicycle, foot,
    lon_min, lat_min, lon_max, lat_max, coords
  )
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
`)

let placeCount = 0, roadCount = 0
const ROUTABLE_HIGHWAYS = new Set([
  'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link',
  'secondary', 'secondary_link', 'tertiary', 'tertiary_link', 'residential',
  'unclassified', 'living_street', 'service', 'road', 'track', 'footway', 'path',
  'cycleway', 'pedestrian', 'steps'
])

const insertBatch = db.transaction((batch) => {
  for (const feat of batch) {
    const p = feat.properties || {}
    const g = feat.geometry
    const name = p.name || p['name:vi'] || null
    const nameVi = p['name:vi'] || null
    if (!name && !p.amenity && !p.shop && !p.tourism) continue

    if (g.type === 'Point') {
      const [lon, lat] = g.coordinates
      insertPlace.run(
        p['@id'] ? parseInt(p['@id'].replace(/\D/g,'')) : null,
        name, nameVi,
        p.place||null, p.amenity||null, p.shop||null,
        p.tourism||null, p.highway||null,
        p.admin_level ? parseInt(p.admin_level) : null,
        lon, lat
      )
      placeCount++
    }

    if (g.type === 'LineString' && p.highway && ROUTABLE_HIGHWAYS.has(p.highway)) {
      const coords = g.coordinates
      const lons = coords.map(c=>c[0])
      const lats = coords.map(c=>c[1])
      insertRoad.run(
        p['@id'] ? parseInt(p['@id'].replace(/\D/g,'')) : null,
        name, p.highway,
        p.oneway || null,
        p.junction || null,
        p.access || null,
        p.motor_vehicle || null,
        p.bicycle || null,
        p.foot || null,
        Math.min(...lons), Math.min(...lats),
        Math.max(...lons), Math.max(...lats),
        coords.map(c=>c[0]+','+c[1]).join('|')
      )
      roadCount++
    }
  }
})

console.log('Dang parse PBF... (5-15 phut)')

await new Promise((res, rej) => {
  const proc = spawn('osmium', [
    'export', PBF,
    '--output-format=geojsonseq',
    '--geometry-types=point,linestring',
    '--output=-', '--overwrite',
  ])

  let buf = '', batch = []
  const BATCH = 1000

  proc.stdout.on('data', chunk => {
    buf += chunk.toString()
    const lines = buf.split('\n')
    buf = lines.pop()
    for (const line of lines) {
      const t = line.trim().replace(/^\x1e/,'')
      if (!t) continue
      try { batch.push(JSON.parse(t)) } catch(_) {}
      if (batch.length >= BATCH) {
        insertBatch(batch)
        batch = []
        if ((placeCount+roadCount) % 100000 === 0)
          process.stdout.write(`\r  places: ${placeCount.toLocaleString()}, roads: ${roadCount.toLocaleString()}   `)
      }
    }
  })

  proc.on('close', code => {
    if (batch.length) insertBatch(batch)
    console.log(`\n  places: ${placeCount.toLocaleString()}, roads: ${roadCount.toLocaleString()}`)
    code === 0 ? res() : rej(new Error('osmium exit ' + code))
  })
  proc.stderr.on('data', d => process.stderr.write(d))
})

console.log('Tao indexes...')
db.exec(`
  CREATE INDEX idx_places_name ON places(name);
  CREATE INDEX idx_places_loc  ON places(lon, lat);
  CREATE INDEX idx_places_type ON places(place, amenity);
  CREATE INDEX idx_roads_name  ON roads(name);
  CREATE INDEX idx_roads_bbox  ON roads(lon_min, lat_min, lon_max, lat_max);

  CREATE VIRTUAL TABLE places_fts
    USING fts5(name, name_vi, content='places', content_rowid='id', tokenize='unicode61');

  INSERT INTO places_fts(rowid, name, name_vi)
    SELECT id, COALESCE(name,''), COALESCE(name_vi,'') FROM places WHERE name IS NOT NULL;
`)

console.log('\nHoan tat! DB:', DB_PATH)
console.log('  Places:', db.prepare('SELECT COUNT(*) AS n FROM places').get().n.toLocaleString())
console.log('  Roads: ', db.prepare('SELECT COUNT(*) AS n FROM roads').get().n.toLocaleString())
db.close()
