/**
 * router.mjs — A* routing dùng graph nodes/edges trong SQLite
 *
 * Import:
 *   import { buildRouter } from './router.mjs'
 *   const router = buildRouter(db)
 *   const result = router.route(fromLat, fromLon, toLat, toLon, mode)
 */

// ── Haversine (meters) ────────────────────────────────────
function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000
  const dLat = (lat2 - lat1) * Math.PI / 180
  const dLon = (lon2 - lon1) * Math.PI / 180
  const a = Math.sin(dLat/2)**2
    + Math.cos(lat1*Math.PI/180)*Math.cos(lat2*Math.PI/180)*Math.sin(dLon/2)**2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a))
}

// ── Speed (km/h) theo mode + highway ─────────────────────
const SPEED = {
  driving: {
    motorway: 100, trunk: 80, primary: 60, secondary: 50,
    tertiary: 40, residential: 30, unclassified: 30,
    living_street: 15, service: 20,
    default: 30,
  },
  walking: {
    footway: 5, path: 4, steps: 2, pedestrian: 5,
    residential: 5, service: 5, tertiary: 5,
    default: 4,
  },
  cycling: {
    cycleway: 20, path: 12, residential: 15, tertiary: 18,
    secondary: 18, primary: 16, service: 12,
    default: 14,
  },
}

// Highway không được phép theo mode
const BLOCKED = {
  driving:  new Set(['footway','cycleway','path','steps','pedestrian']),
  walking:  new Set(['motorway','motorway_link','trunk','trunk_link']),
  cycling:  new Set(['motorway','motorway_link','trunk','trunk_link','footway','steps']),
}

function getSpeed(mode, highway) {
  const map = SPEED[mode] || SPEED.driving
  return (map[highway] || map.default) / 3.6   // m/s
}

// ── Min-heap (priority queue) ─────────────────────────────
class MinHeap {
  constructor() { this.h = [] }
  push(item) {
    this.h.push(item)
    this._up(this.h.length - 1)
  }
  pop() {
    const top = this.h[0]
    const last = this.h.pop()
    if (this.h.length > 0) { this.h[0] = last; this._down(0) }
    return top
  }
  get size() { return this.h.length }
  _up(i) {
    while (i > 0) {
      const p = (i - 1) >> 1
      if (this.h[p].f <= this.h[i].f) break
      ;[this.h[p], this.h[i]] = [this.h[i], this.h[p]]; i = p
    }
  }
  _down(i) {
    const n = this.h.length
    while (true) {
      let s = i, l = 2*i+1, r = 2*i+2
      if (l < n && this.h[l].f < this.h[s].f) s = l
      if (r < n && this.h[r].f < this.h[s].f) s = r
      if (s === i) break
      ;[this.h[s], this.h[i]] = [this.h[i], this.h[s]]; i = s
    }
  }
}

// ── Build router ──────────────────────────────────────────
export function buildRouter(db) {

  // Prepared statements (cache để tái sử dụng)
  const stmtNearestNode = db.prepare(`
    SELECT id, lon, lat,
      ((lon - ?) * (lon - ?) + (lat - ?) * (lat - ?)) AS dist2
    FROM nodes
    WHERE lon BETWEEN ? AND ? AND lat BETWEEN ? AND ?
    ORDER BY dist2 ASC
    LIMIT 1
  `)

  const stmtNeighbors = db.prepare(`
    SELECT e.to_node, e.length_m, e.highway, e.name, e.coords,
           n.lon, n.lat
    FROM edges e
    JOIN nodes n ON n.id = e.to_node
    WHERE e.from_node = ?
  `)

  const stmtNode = db.prepare('SELECT id, lon, lat FROM nodes WHERE id = ?')

  // Tìm node gần nhất với (lon, lat) trong vòng searchDeg độ
  function nearestNode(lon, lat, searchDeg = 0.01) {
    for (let d = searchDeg; d <= 0.5; d *= 3) {
      const row = stmtNearestNode.get(lon, lon, lat, lat,
        lon-d, lon+d, lat-d, lat+d)
      if (row) return row
    }
    return null
  }

  // A* từ startNode → goalNode
  function astar(startId, goalId, mode, goalLon, goalLat) {
    const blocked = BLOCKED[mode]

    const gScore = new Map()   // node_id → best cost so far (seconds)
    const came   = new Map()   // node_id → { prevId, edgeCoords, name, highway }
    const open   = new MinHeap()

    const startNode = stmtNode.get(startId)
    if (!startNode) return null

    gScore.set(startId, 0)
    const h0 = haversine(startNode.lat, startNode.lon, goalLat, goalLon) / getSpeed(mode, 'residential')
    open.push({ id: startId, f: h0 })

    let iterations = 0
    const MAX_ITER = 200000

    while (open.size > 0 && iterations++ < MAX_ITER) {
      const { id: cur } = open.pop()
      if (cur === goalId) break

      const curG = gScore.get(cur) ?? Infinity
      const neighbors = stmtNeighbors.all(cur)

      for (const nb of neighbors) {
        if (blocked.has(nb.highway)) continue

        const speed  = getSpeed(mode, nb.highway)
        const cost   = nb.length_m / speed   // seconds
        const newG   = curG + cost

        if (newG >= (gScore.get(nb.to_node) ?? Infinity)) continue

        gScore.set(nb.to_node, newG)
        came.set(nb.to_node, {
          prevId: cur,
          coords: nb.coords,
          name:   nb.name,
          highway:nb.highway,
          length: nb.length_m,
        })

        const h = haversine(nb.lat, nb.lon, goalLat, goalLon) / speed
        open.push({ id: nb.to_node, f: newG + h })
      }
    }

    if (!came.has(goalId)) return null   // không tìm được đường

    // Reconstruct path
    const segments = []
    let cur = goalId
    while (came.has(cur)) {
      const e = came.get(cur)
      segments.unshift(e)
      cur = e.prevId
    }

    return { segments, totalSec: gScore.get(goalId) }
  }

  // ── Public: route ─────────────────────────────────────
  function route(fromLat, fromLon, toLat, toLon, mode = 'driving') {
    if (!SPEED[mode]) throw new Error('mode phải là: driving|walking|cycling')

    // 1. Snap to nearest node
    const startNode = nearestNode(fromLon, fromLat)
    const goalNode  = nearestNode(toLon,   toLat)

    if (!startNode) return { error: 'Không tìm được điểm xuất phát trên graph' }
    if (!goalNode)  return { error: 'Không tìm được điểm đích trên graph' }

    // 2. Run A*
    const result = astar(startNode.id, goalNode.id, mode, goalNode.lon, goalNode.lat)

    if (!result) {
      // Fallback: thử tìm node gần hơn trong vùng rộng hơn
      return { error: 'Không tìm được đường. Có thể khu vực này thiếu dữ liệu đường.' }
    }

    const { segments, totalSec } = result

    // 3. Build coordinates array [[lon,lat],...]
    const coordinates = [[fromLon, fromLat]]
    for (const seg of segments) {
      const pts = seg.coords.split('|').map(p => p.split(',').map(Number))
      coordinates.push(...pts.slice(1))   // bỏ điểm đầu để tránh duplicate
    }
    coordinates.push([toLon, toLat])

    // 4. Tính tổng distance
    let totalDist = 0
    for (const seg of segments) totalDist += seg.length

    // 5. Road names
    const roadNames = [...new Set(segments.map(s => s.name).filter(Boolean))].slice(0, 8)

    // 6. Format duration
    const fmt = s => {
      if (s < 60)   return `${Math.round(s)} giây`
      if (s < 3600) return `${Math.round(s/60)} phút`
      return `${Math.floor(s/3600)} giờ ${Math.round((s%3600)/60)} phút`
    }

    return {
      mode,
      distance_m:       Math.round(totalDist),
      distance_km:      (totalDist/1000).toFixed(2),
      duration_seconds: Math.round(totalSec),
      duration_text:    fmt(totalSec),
      from: { lat: fromLat, lon: fromLon },
      to:   { lat: toLat,   lon: toLon   },
      snapped_from: { lat: startNode.lat, lon: startNode.lon },
      snapped_to:   { lat: goalNode.lat,  lon: goalNode.lon  },
      roads_nearby: roadNames,
      coordinates,
      geojson: {
        type: 'FeatureCollection',
        features: segments.map(s => ({
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: s.coords.split('|').map(p => p.split(',').map(Number)),
          },
          properties: { name: s.name, highway: s.highway, length_m: Math.round(s.length) },
        })),
      },
    }
  }

  return { route, nearestNode }
}
