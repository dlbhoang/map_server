/**
 * build-graph.mjs
 * Chạy 1 lần để build routing graph từ bảng roads → lưu vào geocoding.db
 *
 * Usage: node build-graph.mjs
 *
 * Tạo 2 bảng mới:
 *   nodes  (id, lon, lat)
 *   edges  (id, from_node, to_node, highway, name, length_m, access tags, coords)
 */

import Database from 'better-sqlite3'
import { existsSync } from 'fs'
import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DB_PATH   = process.argv[2] || './data/geocoding.db'
const dbPath    = resolve(__dirname, DB_PATH)

if (!existsSync(dbPath)) {
  console.error('❌ Không tìm thấy:', dbPath)
  process.exit(1)
}

const db = new Database(dbPath)
db.pragma('journal_mode = WAL')
db.pragma('synchronous = NORMAL')
db.pragma('cache_size = -64000')

console.log('✓ Opened:', dbPath)

// ── Haversine (meters) ────────────────────────────────────
function dist(lat1, lon1, lat2, lon2) {
  const R = 6371000
  const dLat = (lat2 - lat1) * Math.PI / 180
  const dLon = (lon2 - lon1) * Math.PI / 180
  const a = Math.sin(dLat/2)**2
    + Math.cos(lat1*Math.PI/180) * Math.cos(lat2*Math.PI/180) * Math.sin(dLon/2)**2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a))
}

// ── Drop & recreate tables ────────────────────────────────
console.log('🗑  Xoá bảng cũ nếu có...')
db.exec(`
  DROP TABLE IF EXISTS edges;
  DROP TABLE IF EXISTS nodes;
`)

db.exec(`
  CREATE TABLE nodes (
    id   INTEGER PRIMARY KEY,
    lon  REAL NOT NULL,
    lat  REAL NOT NULL
  );
  CREATE INDEX idx_nodes_lonlat ON nodes(lon, lat);

  CREATE TABLE edges (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    from_node     INTEGER NOT NULL REFERENCES nodes(id),
    to_node       INTEGER NOT NULL REFERENCES nodes(id),
    highway       TEXT,
    name          TEXT,
    length_m      REAL NOT NULL,
    oneway        INTEGER DEFAULT 0,
    access        TEXT,
    motor_vehicle TEXT,
    bicycle       TEXT,
    foot          TEXT,
    coords        TEXT NOT NULL
  );
  CREATE INDEX idx_edges_from ON edges(from_node);
  CREATE INDEX idx_edges_to   ON edges(to_node);
`)

console.log('✓ Tables created')

// ── Load all roads ────────────────────────────────────────
const roads = db.prepare(`
  SELECT id, name, highway, oneway, junction, access, motor_vehicle, bicycle, foot, coords
  FROM roads
`).all()
console.log(`📦 Loaded ${roads.length} roads`)

// ── Node deduplication (snap tolerance ~1m ≈ 0.00001 deg) ─
const SNAP = 5   // decimal places ≈ 1.1m — tránh dính nhầm các đường gần nhau
const nodeMap = new Map()   // "lon,lat" → node_id
let nodeId = 1

function getOrCreateNode(lon, lat) {
  const key = `${lon.toFixed(SNAP)},${lat.toFixed(SNAP)}`
  if (nodeMap.has(key)) return nodeMap.get(key)
  nodeMap.set(key, nodeId)
  return nodeId++
}

// ── Batch insert helpers ──────────────────────────────────
const insertNode = db.prepare('INSERT OR IGNORE INTO nodes(id, lon, lat) VALUES (?,?,?)')
const insertEdge = db.prepare(`
  INSERT INTO edges(
    from_node, to_node, highway, name, length_m, oneway,
    access, motor_vehicle, bicycle, foot, coords
  )
  VALUES (?,?,?,?,?,?,?,?,?,?,?)
`)

const ONEWAY_HW = new Set(['motorway', 'motorway_link', 'trunk', 'trunk_link'])

function getOnewayValue(road) {
  const val = String(road.oneway || '').trim().toLowerCase()
  if (val === '-1' || val === 'reverse') return -1
  if (['yes', 'true', '1'].includes(val)) return 1
  if (['no', 'false', '0'].includes(val)) return 0
  if (road.junction === 'roundabout' || road.junction === 'circular') return 1
  return ONEWAY_HW.has(road.highway) ? 1 : 0
}

let edgeCount = 0
let skipCount = 0

console.log('🔨 Building graph...')
const t0 = Date.now()

const insertMany = db.transaction(() => {
  for (const road of roads) {
    // Parse coords: "lon1,lat1|lon2,lat2|..."
    const pts = road.coords.split('|').map(p => {
      const [lon, lat] = p.split(',').map(Number)
      return { lon, lat }
    }).filter(p => !isNaN(p.lon) && !isNaN(p.lat))

    if (pts.length < 2) { skipCount++; continue }

    // Tạo edge cho từng segment liên tiếp
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1]
      const nA = getOrCreateNode(a.lon, a.lat)
      const nB = getOrCreateNode(b.lon, b.lat)

      if (nA === nB) continue   // điểm trùng nhau

      const segLen = dist(a.lat, a.lon, b.lat, b.lon)
      if (segLen < 0.1) continue   // < 10cm, bỏ qua

      const segCoords = `${a.lon},${a.lat}|${b.lon},${b.lat}`
      const segCoordsReverse = `${b.lon},${b.lat}|${a.lon},${a.lat}`
      const oneway = getOnewayValue(road)

      // Insert 2 nodes
      insertNode.run(nA, a.lon, a.lat)
      insertNode.run(nB, b.lon, b.lat)

      // Insert edge xuôi (A→B) nếu hợp lệ
      if (oneway >= 0) {
        insertEdge.run(
          nA, nB, road.highway, road.name, segLen, oneway,
          road.access || null, road.motor_vehicle || null, road.bicycle || null, road.foot || null,
          segCoords
        )
        edgeCount++
      }

      // Insert edge ngược (B→A) nếu không bị one-way chặn
      if (oneway <= 0) {
        insertEdge.run(
          nB, nA, road.highway, road.name, segLen, oneway,
          road.access || null, road.motor_vehicle || null, road.bicycle || null, road.foot || null,
          segCoordsReverse
        )
        edgeCount++
      }
    }
  }
})

insertMany()

console.log(`✓ Nodes: ${nodeMap.size}`)
console.log(`✓ Edges: ${edgeCount}`)
console.log(`⚠ Skipped: ${skipCount} roads`)
console.log(`⏱ Time: ${((Date.now()-t0)/1000).toFixed(1)}s`)

// ── Verify ────────────────────────────────────────────────
const nCount = db.prepare('SELECT COUNT(*) AS n FROM nodes').get().n
const eCount = db.prepare('SELECT COUNT(*) AS n FROM edges').get().n
console.log(`\n✅ Done! nodes=${nCount}, edges=${eCount}`)
console.log('   Bây giờ chạy: node server.js')

db.close()
