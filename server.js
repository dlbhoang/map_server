/**
 * Vietnam Map Server — SQLite + ESP32 API
 * Full single file: config + db + utils + convert + render + routes + A* router
 *
 * npm install fastify @fastify/cors @fastify/static @mapbox/mbtiles better-sqlite3
 *             @maplibre/maplibre-gl-native sharp node-fetch
 *
 * Lần đầu chạy phải build graph trước:
 *   node build-graph.mjs
 */

import Fastify from 'fastify'
import cors from '@fastify/cors'
import staticFiles from '@fastify/static'
import MBTiles from '@mapbox/mbtiles'
import Database from 'better-sqlite3'
import { promisify } from 'util'
import { existsSync, readFileSync } from 'fs'
import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'
import mlgl from '@maplibre/maplibre-gl-native'
import sharp from 'sharp'
import https from 'https'
import zlib from 'zlib'

const __dirname = dirname(fileURLToPath(import.meta.url))

// ══════════════════════════════════════════════════════════
// CONFIG
// ══════════════════════════════════════════════════════════
if (existsSync('.env')) {
  readFileSync('.env', 'utf8').split('\n')
    .filter(l => l && !l.startsWith('#'))
    .forEach(l => {
      const [k, ...v] = l.split('=')
      if (k) process.env[k.trim()] = v.join('=').trim()
    })
}

const PORT         = process.env.PORT         || '3000'
const MBTILES_PATH = process.env.MBTILES_PATH || './data/vietnam-shortbread-1.0.mbtiles'
const GEOCODING_DB = process.env.GEOCODING_DB || './data/geocoding.db'

// ══════════════════════════════════════════════════════════
// UTILS
// ══════════════════════════════════════════════════════════
export const httpsAgent = new https.Agent({ rejectUnauthorized: false })
const gzip   = promisify(zlib.gzip)
const gunzip = promisify(zlib.gunzip)

const tileCache = new Map()
const osmTileCache = new Map()
function cachePut(k, v, max = 4000) {
  if (tileCache.size >= max) tileCache.delete(tileCache.keys().next().value)
  tileCache.set(k, v)
}

// Haversine — trả về km
function haversine(lat1, lon1, lat2, lon2) {
  const R    = 6371
  const dLat = (lat2 - lat1) * Math.PI / 180
  const dLon = (lon2 - lon1) * Math.PI / 180
  const a    = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

function latLonToWorldPixel(lat, lon, zoom) {
  const n   = Math.pow(2, zoom)
  const x   = (lon + 180) / 360 * n * 256
  const rad = lat * Math.PI / 180
  const y   = (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * n * 256
  return [x, y]
}

function worldPixelToLatLon(px, py, zoom) {
  const n   = Math.pow(2, zoom)
  const lon = px / (n * 256) * 360 - 180
  const rad = Math.atan(Math.sinh(Math.PI * (1 - 2 * py / (n * 256))))
  return [lon, rad * 180 / Math.PI]
}

// MapLibre GL Native expects RAW (uncompressed) protobuf — gunzip if needed
async function getTileForMaplibre(getTile, z, x, y) {
  const buf = await getTile(z, x, y)
  const isGzip = buf[0] === 0x1f && buf[1] === 0x8b
  return isGzip ? await gunzip(buf) : buf
}
const COLORS = {
  bg: '#ededed',
  land: '#f0ede6',
  green: '#d2e6c7',
  water: '#a8cfe5',

  motorway: '#f0b95a',
  primary: '#f3cf74',
  secondary: '#ede39b',
  road: '#ffffff',

  casing: '#9e9e9e',
}

function buildStyle() {
  return {
    version: 8,
    glyphs: 'local://fonts/{fontstack}/{range}.pbf',

    sources: {
      vietnam: {
        type: 'vector',
        tiles: ['local://tiles/{z}/{x}/{y}'],
        minzoom: 0,
        maxzoom: 17,
      },
    },

    layers: [
      {
        id: 'background',
        type: 'background',
        paint: { 'background-color': COLORS.bg },
      },

      {
        id: 'land',
        type: 'fill',
        source: 'vietnam',
        'source-layer': 'land',
        paint: { 'fill-color': COLORS.land },
      },

      {
        id: 'green',
        type: 'fill',
        source: 'vietnam',
        'source-layer': 'landuse',
        filter: ['in','kind',
          'park','forest','grass','recreation_ground',
          'garden','village_green','nature_reserve'
        ],
        paint: {
          'fill-color': COLORS.green,
          'fill-opacity': 0.9,
        },
      },

      {
        id: 'water',
        type: 'fill',
        source: 'vietnam',
        'source-layer': 'water',
        paint: { 'fill-color': COLORS.water },
      },

      /* ======= ROAD CASING (thicker & darker) ======= */
      {
        id: 'road-casing',
        type: 'line',
        source: 'vietnam',
        'source-layer': 'streets',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': COLORS.casing,
          'line-width': [
            'interpolate',['linear'],['zoom'],
            10, 2.0,
            13, 4.0,
            15, 6.5,
            17, 10.0,
          ],
        },
      },

      /* ======= ROAD FILLS ======= */

      {
        id: 'motorway',
        type: 'line',
        source: 'vietnam',
        'source-layer': 'streets',
        filter: ['in','kind','motorway','trunk'],
        layout: { 'line-cap':'round','line-join':'round' },
        paint: {
          'line-color': COLORS.motorway,
          'line-width': [
            'interpolate',['linear'],['zoom'],
            10, 1.8,
            13, 4.8,
            15, 7.8,
            17, 12.5,
          ],
        },
      },

      {
        id: 'primary',
        type: 'line',
        source: 'vietnam',
        'source-layer': 'streets',
        filter: ['==','kind','primary'],
        layout: { 'line-cap':'round','line-join':'round' },
        paint: {
          'line-color': COLORS.primary,
          'line-width': [
            'interpolate',['linear'],['zoom'],
            11, 1.6,
            14, 4.2,
            17, 9.0,
          ],
        },
      },

      {
        id: 'secondary',
        type: 'line',
        source: 'vietnam',
        'source-layer': 'streets',
        filter: ['==','kind','secondary'],
        layout: { 'line-cap':'round','line-join':'round' },
        paint: {
          'line-color': COLORS.secondary,
          'line-width': [
            'interpolate',['linear'],['zoom'],
            12, 1.4,
            14, 3.6,
            17, 8.0,
          ],
        },
      },

      {
        id: 'local',
        type: 'line',
        source: 'vietnam',
        'source-layer': 'streets',
        filter: ['in','kind','residential','tertiary','unclassified','living_street'],
        minzoom: 12,
        layout: { 'line-cap':'round','line-join':'round' },
        paint: {
          'line-color': COLORS.road,
          'line-width': [
            'interpolate',['linear'],['zoom'],
            12, 1.2,
            14, 3.0,
            17, 6.0,
          ],
        },
      },

      {
        id: 'service',
        type: 'line',
        source: 'vietnam',
        'source-layer': 'streets',
        filter: ['==','kind','service'],
        minzoom: 13,
        layout: { 'line-cap':'round','line-join':'round' },
        paint: {
          'line-color': '#ffffff',
          'line-width': [
            'interpolate',['linear'],['zoom'],
            13, 0.9,
            17, 3.8,
          ],
        },
      },

      {
        id: 'paths',
        type: 'line',
        source: 'vietnam',
        'source-layer': 'streets',
        filter: ['in','kind','footway','path','cycleway'],
        minzoom: 14,
        paint: {
          'line-color': '#b0b0b0',
          'line-width': [
            'interpolate',['linear'],['zoom'],
            14, 0.8,
            17, 2.2,
          ],
          'line-dasharray': [1.2, 1.8],
        },
      },
    ],
  }
}

// ══════════════════════════════════════════════════════════
// RENDER
// ══════════════════════════════════════════════════════════

// Chấp nhận mọi format: [[lon,lat],...] / GeoJSON / object {lon,lat}
function normalizeRoutePoints(route) {
  const points = []
  const pushPoint = (lon, lat) => {
    if (Number.isFinite(lon) && Number.isFinite(lat)) points.push([lon, lat])
  }
  const visit = value => {
    if (!value) return
    if (Array.isArray(value)) {
      for (const item of value) {
        if (Array.isArray(item) && item.length >= 2 &&
            typeof item[0] === 'number' && typeof item[1] === 'number') {
          pushPoint(item[0], item[1])
        } else {
          visit(item)
        }
      }
      return
    }
    if (typeof value !== 'object') return
    if (value.type === 'FeatureCollection' && Array.isArray(value.features)) {
      for (const f of value.features) visit(f)
      return
    }
    if (value.type === 'Feature' && value.geometry) { visit(value.geometry); return }
    if (value.type === 'LineString' && Array.isArray(value.coordinates)) {
      for (const c of value.coordinates) pushPoint(Number(c[0]), Number(c[1]))
      return
    }
    if (value.type === 'MultiLineString' && Array.isArray(value.coordinates)) {
      for (const line of value.coordinates)
        for (const c of line) pushPoint(Number(c[0]), Number(c[1]))
      return
    }
    if (Array.isArray(value.coordinates)) { visit(value.coordinates); return }
    if (value.geojson) { visit(value.geojson); return }
    pushPoint(Number(value.lon ?? value.lng ?? value.longitude),
              Number(value.lat ?? value.latitude))
  }
  visit(route)
  // deduplicate consecutive identical points
  return points.filter((pt, idx) =>
    idx === 0 || pt[0] !== points[idx - 1][0] || pt[1] !== points[idx - 1][1])
}

async function renderMap(getTile, {
  centerLat, centerLon, width = 256, height = 256, zoom = 15,
  route = [], showMarkers = false,
  startLat, startLon, endLat, endLon,
}) {
  if (!getTile) throw new Error('MBTiles chưa được load')

  const map = new mlgl.Map({
    request(req, callback) {
      const m = req.url.match(/\/tiles\/(\d+)\/(\d+)\/(\d+)/)
      if (!m) return callback(null, { data: Buffer.alloc(0) })
      const z = +m[1], x = +m[2], y = +m[3]
      const cacheKey = `ml:${z}/${x}/${y}`
      if (tileCache.has(cacheKey)) return callback(null, { data: tileCache.get(cacheKey) })
      getTileForMaplibre(getTile, z, x, y)
        .then(buf => { cachePut(cacheKey, buf); callback(null, { data: buf }) })
        .catch(() => callback(null, { data: Buffer.alloc(0) }))
    },
    ratio: 1,
  })

  map.load(buildStyle())
  const renderAsync = promisify(map.render.bind(map))
  let rgba
  try {
    rgba = await renderAsync({ zoom, center: [centerLon, centerLat], width, height })
  } finally {
    map.release()
  }

  let img = sharp(rgba, { raw: { width, height, channels: 4 } })
  const [cx, cy] = latLonToWorldPixel(centerLat, centerLon, zoom)
  const halfW = width / 2, halfH = height / 2
  const routeCoords = normalizeRoutePoints(route)

  if (routeCoords.length > 1 || (showMarkers && (startLat != null || endLat != null))) {
    let svg = ''

    if (routeCoords.length > 1) {
      const pts = routeCoords.map(([lon, lat]) => {
        const [wx, wy] = latLonToWorldPixel(lat, lon, zoom)
        return `${(wx - cx + halfW).toFixed(1)},${(wy - cy + halfH).toFixed(1)}`
      }).join(' ')
      // Shadow
      svg += `<polyline points="${pts}" fill="none" stroke="#000000" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" opacity="0.25"/>`
      // Route line
      svg += `<polyline points="${pts}" fill="none" stroke="#1a73e8" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`
    }

    if (showMarkers) {
      const pin = (lat, lon, color, label) => {
        const [wx, wy] = latLonToWorldPixel(lat, lon, zoom)
        const x = (wx - cx + halfW).toFixed(1)
        const y = (wy - cy + halfH).toFixed(1)
        return `<circle cx="${x}" cy="${y}" r="11" fill="${color}" stroke="white" stroke-width="3"/>` +
               `<circle cx="${x}" cy="${y}" r="4.5" fill="white"/>`
      }
      if (startLat != null && startLon != null) svg += pin(startLat, startLon, '#34a853')
      if (endLat   != null && endLon   != null) svg += pin(endLat,   endLon,   '#ea4335')
    }

    img = img.composite([{
      input: Buffer.from(
        `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">${svg}</svg>`
      ),
      top: 0, left: 0,
    }])
  }

  const pngBuffer = await img.png().toBuffer()
  const [tlLon, tlLat] = worldPixelToLatLon(cx - halfW, cy - halfH, zoom)
  const [brLon, brLat] = worldPixelToLatLon(cx + halfW, cy + halfH, zoom)
  return { pngBuffer, bounds: { tlLat, tlLon, brLat, brLon }, width, height }
}

async function renderMapByCorners(getTile, {
  topLeftLat, topLeftLon, bottomRightLat, bottomRightLon,
  width = 256, height = 256, zoom = 15,
  route = [], showMarkers = false,
  startLat, startLon, endLat, endLon,
}) {
  const centerLat = (topLeftLat + bottomRightLat) / 2
  const centerLon = (topLeftLon + bottomRightLon) / 2
  const { pngBuffer } = await renderMap(getTile, {
    centerLat, centerLon, width, height, zoom,
    route, showMarkers, startLat, startLon, endLat, endLon,
  })
  return {
    pngBuffer,
    bounds: { tlLat: topLeftLat, tlLon: topLeftLon, brLat: bottomRightLat, brLon: bottomRightLon },
    width, height,
  }
}

// ══════════════════════════════════════════════════════════
// RENDER OSM — ghép tile PNG từ openstreetmap.org bằng sharp
// Không cần maplibre-gl-native
// ══════════════════════════════════════════════════════════

async function fetchOsmTile(z, x, y) {
  const cacheKey = `osm:${z}/${x}/${y}`
  if (osmTileCache.has(cacheKey)) return osmTileCache.get(cacheKey)
  const url = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`
  const res = await fetch(url, { headers: { 'User-Agent': 'VietnamMapServer/1.0' } })
  if (!res.ok) throw new Error(`OSM tile ${z}/${x}/${y} → HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  if (osmTileCache.size >= 2000) osmTileCache.delete(osmTileCache.keys().next().value)
  osmTileCache.set(cacheKey, buf)
  return buf
}

async function renderMapOSM({
  centerLat, centerLon, width = 256, height = 256, zoom = 15,
  route = [], showMarkers = false,
  startLat, startLon, endLat, endLon,
}) {
  const TILE = 256
  const [cx, cy] = latLonToWorldPixel(centerLat, centerLon, zoom)
  const halfW = width / 2, halfH = height / 2

  // Tính range tile cần fetch
  const x0 = cx - halfW, y0 = cy - halfH
  const tileXmin = Math.floor(x0 / TILE)
  const tileYmin = Math.floor(y0 / TILE)
  const tileXmax = Math.floor((cx + halfW - 1) / TILE)
  const tileYmax = Math.floor((cy + halfH - 1) / TILE)

  // Fetch tất cả tiles song song
  const fetches = []
  for (let ty = tileYmin; ty <= tileYmax; ty++) {
    for (let tx = tileXmin; tx <= tileXmax; tx++) {
      fetches.push(
        fetchOsmTile(zoom, tx, ty)
          .then(buf => ({ tx, ty, buf }))
          .catch(() => ({ tx, ty, buf: null }))
      )
    }
  }
  const tiles = await Promise.all(fetches)

  // Bước 1: tạo canvas xám nền
  const canvas = await sharp({
    create: { width, height, channels: 3, background: { r: 220, g: 220, b: 220 } }
  }).png().toBuffer()

  // Bước 2: composite tất cả tiles OSM lên canvas
  const tileComposites = []
  for (const { tx, ty, buf } of tiles) {
    if (!buf) continue
    const left = Math.round(tx * TILE - x0)
    const top  = Math.round(ty * TILE - y0)
    tileComposites.push({ input: buf, left, top })
  }

  let mapBuf = canvas
  if (tileComposites.length > 0) {
    mapBuf = await sharp(canvas).composite(tileComposites).png().toBuffer()
  }

  // Bước 3: vẽ route + markers lên trên bằng SVG
  const routeCoords = normalizeRoutePoints(route)
  if (routeCoords.length > 1 || (showMarkers && (startLat != null || endLat != null))) {
    let svg = ''
    if (routeCoords.length > 1) {
      const pts = routeCoords.map(([lon, lat]) => {
        const [wx, wy] = latLonToWorldPixel(lat, lon, zoom)
        return `${(wx - cx + halfW).toFixed(1)},${(wy - cy + halfH).toFixed(1)}`
      }).join(' ')
      svg += `<polyline points="${pts}" fill="none" stroke="#000000" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" opacity="0.25"/>`
      svg += `<polyline points="${pts}" fill="none" stroke="#1a73e8" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`
    }
    if (showMarkers) {
      const pin = (lat, lon, color) => {
        const [wx, wy] = latLonToWorldPixel(lat, lon, zoom)
        const x = (wx - cx + halfW).toFixed(1), y = (wy - cy + halfH).toFixed(1)
        return `<circle cx="${x}" cy="${y}" r="11" fill="${color}" stroke="white" stroke-width="3"/>` +
               `<circle cx="${x}" cy="${y}" r="4.5" fill="white"/>`
      }
      if (startLat != null && startLon != null) svg += pin(startLat, startLon, '#34a853')
      if (endLat   != null && endLon   != null) svg += pin(endLat,   endLon,   '#ea4335')
    }
    mapBuf = await sharp(mapBuf).composite([{
      input: Buffer.from(`<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">${svg}</svg>`),
      top: 0, left: 0,
    }]).png().toBuffer()
  }

  const [tlLon, tlLat] = worldPixelToLatLon(cx - halfW, cy - halfH, zoom)
  const [brLon, brLat] = worldPixelToLatLon(cx + halfW, cy + halfH, zoom)
  return { pngBuffer: mapBuf, bounds: { tlLat, tlLon, brLat, brLon }, width, height }
}

// ══════════════════════════════════════════════════════════
// CONVERT
// ══════════════════════════════════════════════════════════
async function pngToRgb565(pngBuffer) {
  const { data, info } = await sharp(pngBuffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const out = Buffer.alloc(info.width * info.height * 2)
  for (let i = 0, j = 0; i < data.length; i += 4, j += 2) {
    const px = ((data[i] >> 3) << 11) | ((data[i + 1] >> 2) << 5) | (data[i + 2] >> 3)
    out[j] = (px >> 8) & 0xFF; out[j + 1] = px & 0xFF
  }
  return { buffer: out, width: info.width, height: info.height }
}

async function pngToRgb332(pngBuffer) {
  const { data, info } = await sharp(pngBuffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const out = Buffer.alloc(info.width * info.height)
  for (let i = 0, j = 0; i < data.length; i += 4, j++)
    out[j] = ((data[i] >> 5) << 5) | ((data[i + 1] >> 5) << 2) | (data[i + 2] >> 6)
  return { buffer: out, width: info.width, height: info.height }
}

function rleEncodeRgb565(buf) {
  const out = []; let i = 0
  while (i < buf.length) {
    const px = (buf[i] << 8) | buf[i + 1]
    let n = 1
    while (i + n * 2 < buf.length && n < 255 && ((buf[i + n * 2] << 8) | buf[i + n * 2 + 1]) === px) n++
    out.push(n, (px >> 8) & 0xFF, px & 0xFF)
    i += n * 2
  }
  return Buffer.from(out)
}

function buildEsp32Header({ width, height, colorBit, tlLat, tlLon, brLat, brLon }) {
  const buf = Buffer.alloc(22)
  buf.writeUInt16LE(width, 0);  buf.writeUInt16LE(height, 2)
  buf.writeUInt8(colorBit, 4);  buf.writeUInt8(0, 5)
  buf.writeFloatLE(tlLat, 6);   buf.writeFloatLE(tlLon, 10)
  buf.writeFloatLE(brLat, 14);  buf.writeFloatLE(brLon, 18)
  return buf
}

// ══════════════════════════════════════════════════════════
// A* ROUTER
// ══════════════════════════════════════════════════════════
const SPEED_MS = {
  driving: { motorway: 27.8, trunk: 22.2, primary: 16.7, secondary: 13.9,
    tertiary: 11.1, residential: 8.3, unclassified: 8.3,
    living_street: 4.2, service: 5.6, default: 8.3 },
  walking: { footway: 1.4, path: 1.1, steps: 0.6, pedestrian: 1.4,
    residential: 1.4, service: 1.4, tertiary: 1.4, default: 1.2 },
  cycling: { cycleway: 5.6, path: 3.3, residential: 4.2, tertiary: 5.0,
    secondary: 5.0, primary: 4.4, service: 3.3, default: 3.9 },
}
const BLOCKED = {
  driving: new Set(['footway', 'cycleway', 'path', 'steps', 'pedestrian']),
  walking:  new Set(['motorway', 'motorway_link', 'trunk', 'trunk_link']),
  cycling:  new Set(['motorway', 'motorway_link', 'trunk', 'trunk_link', 'footway', 'steps']),
}

function speedMs(mode, hw) {
  const m = SPEED_MS[mode] || SPEED_MS.driving
  return m[hw] || m.default
}

class MinHeap {
  constructor() { this.h = [] }
  push(item) { this.h.push(item); this._up(this.h.length - 1) }
  pop() {
    const top = this.h[0], last = this.h.pop()
    if (this.h.length) { this.h[0] = last; this._down(0) }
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

function buildAstarRouter(db) {
  const tableCount = db.prepare(
    `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('nodes','edges')`
  ).get().n
  if (tableCount < 2) return null

  const stmtNearest = db.prepare(`
    SELECT id, lon, lat, ((lon-?)*(lon-?)+(lat-?)*(lat-?)) AS d2
    FROM nodes
    WHERE lon BETWEEN ? AND ? AND lat BETWEEN ? AND ?
    ORDER BY d2 ASC LIMIT 1
  `)
  const stmtNeighbors = db.prepare(`
    SELECT e.to_node AS toNode, e.length_m, e.highway, e.name, e.coords,
           n.lon, n.lat
    FROM edges e JOIN nodes n ON n.id = e.to_node
    WHERE e.from_node = ?
  `)
  const stmtGetNode = db.prepare('SELECT id, lon, lat FROM nodes WHERE id = ?')

  function nearestNode(lon, lat) {
    for (let d = 0.005; d <= 1.0; d *= 4) {
      const row = stmtNearest.get(lon, lon, lat, lat, lon-d, lon+d, lat-d, lat+d)
      if (row) return row
    }
    return null
  }

  function astar(startId, goalId, mode, goalLon, goalLat) {
    const blocked = BLOCKED[mode]
    const gScore  = new Map([[startId, 0]])
    const came    = new Map()
    const open    = new MinHeap()
    const closed  = new Set()
    const sn      = stmtGetNode.get(startId)
    if (!sn) return null

    const h0 = haversine(sn.lat, sn.lon, goalLat, goalLon) * 1000 / speedMs(mode, 'residential')
    open.push({ id: startId, f: h0 })

    let iters = 0
    while (open.size > 0 && iters++ < 300000) {
      const { id: cur } = open.pop()
      if (cur === goalId) break
      if (closed.has(cur)) continue
      closed.add(cur)
      const curG = gScore.get(cur) ?? Infinity
      for (const nb of stmtNeighbors.all(cur)) {
        if (blocked.has(nb.highway)) continue
        const newG = curG + nb.length_m / speedMs(mode, nb.highway)
        if (newG >= (gScore.get(nb.toNode) ?? Infinity)) continue
        gScore.set(nb.toNode, newG)
        came.set(nb.toNode, { prev: cur, coords: nb.coords, name: nb.name, highway: nb.highway, length: nb.length_m })
        const h = haversine(nb.lat, nb.lon, goalLat, goalLon) * 1000 / speedMs(mode, nb.highway)
        open.push({ id: nb.toNode, f: newG + h })
      }
    }
    if (!came.has(goalId)) return null

    const segs = []; let cur = goalId
    while (came.has(cur)) {
      const e = came.get(cur); segs.unshift(e); cur = e.prev
    }
    return { segs, totalSec: gScore.get(goalId) ?? 0 }
  }

  function route(fromLat, fromLon, toLat, toLon, mode = 'driving') {
    if (!SPEED_MS[mode]) throw new Error('mode: driving|walking|cycling')
    const sn = nearestNode(fromLon, fromLat)
    const gn = nearestNode(toLon, toLat)
    if (!sn) return { error: 'Không tìm được node xuất phát' }
    if (!gn) return { error: 'Không tìm được node đích' }

    const res = astar(sn.id, gn.id, mode, gn.lon, gn.lat)
    if (!res) return { error: 'Không tìm được đường. Khu vực thiếu dữ liệu hoặc quá xa.' }

    const { segs, totalSec } = res

    // Build coordinates: lấy tất cả điểm từ mỗi segment, không bỏ điểm nào
    const coordinates = [[fromLon, fromLat]]
    for (const seg of segs) {
      const pts = seg.coords.split('|').map(p => p.split(',').map(Number))
      for (const pt of pts) {
        const last = coordinates[coordinates.length - 1]
        if (pt[0] !== last[0] || pt[1] !== last[1]) {
          coordinates.push(pt)
        }
      }
    }
    const last = coordinates[coordinates.length - 1]
    if (last[0] !== toLon || last[1] !== toLat) {
      coordinates.push([toLon, toLat])
    }

    let totalDist = 0
    for (const seg of segs) totalDist += seg.length
    const roadNames = [...new Set(segs.map(s => s.name).filter(Boolean))].slice(0, 8)
    const fmt = s => s < 60 ? `${Math.round(s)} giây`
      : s < 3600 ? `${Math.round(s / 60)} phút`
        : `${Math.floor(s / 3600)} giờ ${Math.round((s % 3600) / 60)} phút`

    return {
      mode,
      distance_m:       Math.round(totalDist),
      distance_km:      (totalDist / 1000).toFixed(2),
      duration_seconds: Math.round(totalSec),
      duration_text:    fmt(totalSec),
      from:             { lat: fromLat, lon: fromLon },
      to:               { lat: toLat,   lon: toLon   },
      snapped_from:     { lat: sn.lat,  lon: sn.lon  },
      snapped_to:       { lat: gn.lat,  lon: gn.lon  },
      roads_nearby:     roadNames,
      coordinates,
      geojson: {
        type: 'FeatureCollection',
        features: segs.map(s => ({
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

  return { route }
}

// ══════════════════════════════════════════════════════════
// DATABASE INIT
// ══════════════════════════════════════════════════════════
const mbtilesPath = resolve(__dirname, MBTILES_PATH)
let getTile, getInfo

if (existsSync(mbtilesPath)) {
  const mb = await new Promise((res, rej) =>
    new MBTiles(`${mbtilesPath}?mode=ro`, (err, db) => err ? rej(err) : res(db))
  )
  getTile = promisify(mb.getTile.bind(mb))
  getInfo = promisify(mb.getInfo.bind(mb))
  console.log('✓ MBTiles:', mbtilesPath)
} else {
  console.warn('⚠  MBTiles không tìm thấy:', mbtilesPath)
}

const dbPath = resolve(__dirname, GEOCODING_DB)
let gdb = null
if (existsSync(dbPath)) {
  gdb = new Database(dbPath, { readonly: true })
  gdb.pragma('cache_size = -32000')
  gdb.pragma('temp_store = MEMORY')
  console.log('✓ Geocoding DB:', dbPath)
} else {
  console.warn('⚠  Geocoding DB không tìm thấy:', dbPath)
}

let router = null
if (gdb) {
  router = buildAstarRouter(gdb)
  console.log(router
    ? '✓ A* Router ready'
    : '⚠  A* Router chưa sẵn sàng — chạy: node build-graph.mjs')
}

// ══════════════════════════════════════════════════════════
// FASTIFY
// ══════════════════════════════════════════════════════════
const app = Fastify({ logger: { level: 'warn' } })
await app.register(cors, { origin: '*' })
await app.register(staticFiles, { root: resolve(__dirname, 'public'), prefix: '/' })

// ── GET /tiles/:z/:x/:y ─────────────────────────────────
app.get('/tiles/:z/:x/:y', async (req, reply) => {
  if (!getTile) return reply.code(503).send({ error: 'MBTiles chưa load' })
  const { z, x, y } = req.params
  const key = `${z}/${x}/${y}`
  const cached = tileCache.get(key)
  if (cached) return reply
    .header('Content-Type', 'application/x-protobuf')
    .header('Content-Encoding', 'gzip')
    .header('Access-Control-Allow-Origin', '*')
    .send(cached)
  try {
    const raw  = await getTile(+z, +x, +y)
    const tile = (raw[0] === 0x1f && raw[1] === 0x8b) ? raw : await gzip(raw)
    cachePut(key, tile)
    return reply
      .header('Content-Type', 'application/x-protobuf')
      .header('Content-Encoding', 'gzip')
      .header('Access-Control-Allow-Origin', '*')
      .send(tile)
  } catch (err) {
    if (err.message === 'Tile does not exist') return reply.code(204).send()
    throw err
  }
})

app.get('/tiles.json', async () => {
  const info = getInfo ? await getInfo() : {}
  return {
    tilejson: '3.0.0', name: 'Vietnam OSM',
    attribution: '© OpenStreetMap contributors',
    tiles: [`http://localhost:${PORT}/tiles/{z}/{x}/{y}`],
    minzoom: info.minzoom ?? 0, maxzoom: info.maxzoom ?? 14,
    bounds: info.bounds ?? [102.14, 8.18, 109.46, 23.39],
    center: info.center ?? [106.70, 16.0, 5],
  }
})

// ── GET /map/png ────────────────────────────────────────
app.get('/map/png', async (req, reply) => {
  const { lat, lon, width = '256', height = '256', zoom = '15',
    route: rs, markers = '0', start_lat, start_lon, end_lat, end_lon } = req.query
  if (!lat || !lon) return reply.code(400).send({ error: 'Cần lat và lon' })
  const { pngBuffer, bounds } = await renderMap(getTile, {
    centerLat: +lat, centerLon: +lon, width: +width, height: +height, zoom: +zoom,
    route: rs ? JSON.parse(decodeURIComponent(rs)) : [],
    showMarkers: markers === '1',
    startLat: start_lat ? +start_lat : null, startLon: start_lon ? +start_lon : null,
    endLat:   end_lat   ? +end_lat   : null, endLon:   end_lon   ? +end_lon   : null,
  })
  return reply
    .header('Content-Type', 'image/png')
    .header('X-Map-TL-Lat', bounds.tlLat).header('X-Map-TL-Lon', bounds.tlLon)
    .header('X-Map-BR-Lat', bounds.brLat).header('X-Map-BR-Lon', bounds.brLon)
    .send(pngBuffer)
})

// ── GET /map/route/png ── Render map + route trong 1 request ──
// Tự động: tính route A* rồi render map có đường và markers
// Params: from_lat, from_lon, to_lat, to_lon, mode, width, height, zoom, cb, ef
app.get('/map/route/png', async (req, reply) => {
  if (!getTile) return reply.code(503).send({ error: 'MBTiles chưa load' })
  if (!router)  return reply.code(503).send({ error: 'Router chưa sẵn sàng' })

  const {
    from_lat, from_lon, to_lat, to_lon,
    mode = 'driving',
    width = '640', height = '480', zoom = '15',
  } = req.query

  if (!from_lat || !from_lon || !to_lat || !to_lon)
    return reply.code(400).send({ error: 'Cần: from_lat, from_lon, to_lat, to_lon' })

  const result = router.route(+from_lat, +from_lon, +to_lat, +to_lon, mode)
  if (result.error) return reply.code(404).send({ error: result.error })

  // Center map tại trung điểm route
  const centerLat = (+from_lat + +to_lat) / 2
  const centerLon = (+from_lon + +to_lon) / 2

  const { pngBuffer, bounds } = await renderMap(getTile, {
    centerLat, centerLon,
    width: +width, height: +height, zoom: +zoom,
    route: result.coordinates,   // truyền trực tiếp, không qua URL
    showMarkers: true,
    startLat: +from_lat, startLon: +from_lon,
    endLat:   +to_lat,   endLon:   +to_lon,
  })

  return reply
    .header('Content-Type', 'image/png')
    .header('X-Route-Distance-M', result.distance_m)
    .header('X-Route-Duration-S', result.duration_seconds)
    .header('X-Route-Duration-Text', encodeURIComponent(result.duration_text))
    .header('X-Map-TL-Lat', bounds.tlLat).header('X-Map-TL-Lon', bounds.tlLon)
    .header('X-Map-BR-Lat', bounds.brLat).header('X-Map-BR-Lon', bounds.brLon)
    .send(pngBuffer)
})

// ── POST /map/route/esp32 ── Route + render ESP32 trong 1 request ──
app.post('/map/route/esp32', async (req, reply) => {
  if (!getTile) return reply.code(503).send({ error: 'MBTiles chưa load' })
  if (!router)  return reply.code(503).send({ error: 'Router chưa sẵn sàng' })

  const {
    from_lat, from_lon, to_lat, to_lon,
    mode = 'driving',
    width = 240, height = 240, zoom = 15,
    color_bit = 16, encode_format = 0,
    center_lat, center_lon,   // optional: override center
  } = req.body

  if (!from_lat || !from_lon || !to_lat || !to_lon)
    return reply.code(400).send({ error: 'Cần: from_lat, from_lon, to_lat, to_lon' })

  const result = router.route(+from_lat, +from_lon, +to_lat, +to_lon, mode)
  if (result.error) return reply.code(404).send({ error: result.error })

  const centerLat = center_lat ? +center_lat : (+from_lat + +to_lat) / 2
  const centerLon = center_lon ? +center_lon : (+from_lon + +to_lon) / 2

  const { pngBuffer, bounds } = await renderMap(getTile, {
    centerLat, centerLon,
    width: +width, height: +height, zoom: +zoom,
    route: result.coordinates,
    showMarkers: true,
    startLat: +from_lat, startLon: +from_lon,
    endLat:   +to_lat,   endLon:   +to_lon,
  })

  let imageBytes, imgW, imgH
  if (+color_bit === 8) {
    const r = await pngToRgb332(pngBuffer); imageBytes = r.buffer; imgW = r.width; imgH = r.height
  } else {
    const r = await pngToRgb565(pngBuffer)
    imageBytes = +encode_format === 1 ? rleEncodeRgb565(r.buffer) : r.buffer
    imgW = r.width; imgH = r.height
  }

  const hdr = buildEsp32Header({
    width: imgW, height: imgH, colorBit: +color_bit,
    tlLat: bounds.tlLat, tlLon: bounds.tlLon,
    brLat: bounds.brLat, brLon: bounds.brLon,
  })

  return reply
    .header('Content-Type', 'application/octet-stream')
    .header('X-Image-Width', imgW).header('X-Image-Height', imgH)
    .header('X-Color-Bit', color_bit).header('X-Encode-Format', encode_format)
    .header('X-Byte-Length', imageBytes.length)
    .header('X-Route-Distance-M', result.distance_m)
    .header('X-Route-Duration-S', result.duration_seconds)
    .header('X-Route-Duration-Text', encodeURIComponent(result.duration_text))
    .header('X-TL-Lat', bounds.tlLat).header('X-TL-Lon', bounds.tlLon)
    .header('X-BR-Lat', bounds.brLat).header('X-BR-Lon', bounds.brLon)
    .send(Buffer.concat([hdr, imageBytes]))
})

// ── GET /map/route/esp32 ── Route + render ESP32 (GET version cho ESP32) ──
app.get('/map/route/esp32', async (req, reply) => {
  if (!getTile) return reply.code(503).send({ error: 'MBTiles chưa load' })
  if (!router)  return reply.code(503).send({ error: 'Router chưa sẵn sàng' })

  const {
    from_lat, from_lon, to_lat, to_lon,
    mode = 'driving',
    w = '240', h = '240', zoom = '15',
    cb = '16', ef = '0',
    clat, clon,   // optional center override
  } = req.query

  if (!from_lat || !from_lon || !to_lat || !to_lon)
    return reply.code(400).send({ error: 'Cần: from_lat, from_lon, to_lat, to_lon' })

  const result = router.route(+from_lat, +from_lon, +to_lat, +to_lon, mode)
  if (result.error) return reply.code(404).send({ error: result.error })

  const centerLat = clat ? +clat : (+from_lat + +to_lat) / 2
  const centerLon = clon ? +clon : (+from_lon + +to_lon) / 2

  const { pngBuffer, bounds } = await renderMap(getTile, {
    centerLat, centerLon,
    width: +w, height: +h, zoom: +zoom,
    route: result.coordinates,
    showMarkers: true,
    startLat: +from_lat, startLon: +from_lon,
    endLat:   +to_lat,   endLon:   +to_lon,
  })

  let imageBytes, imgW, imgH
  if (+cb === 8) {
    const r = await pngToRgb332(pngBuffer); imageBytes = r.buffer; imgW = r.width; imgH = r.height
  } else {
    const r = await pngToRgb565(pngBuffer)
    imageBytes = +ef === 1 ? rleEncodeRgb565(r.buffer) : r.buffer
    imgW = r.width; imgH = r.height
  }

  const hdr = buildEsp32Header({
    width: imgW, height: imgH, colorBit: +cb,
    tlLat: bounds.tlLat, tlLon: bounds.tlLon,
    brLat: bounds.brLat, brLon: bounds.brLon,
  })

  return reply
    .header('Content-Type', 'application/octet-stream')
    .header('X-Image-Width', imgW).header('X-Image-Height', imgH)
    .header('X-Byte-Length', imageBytes.length)
    .header('X-Route-Distance-M', result.distance_m)
    .header('X-Route-Duration-S', result.duration_seconds)
    .header('X-Route-Duration-Text', encodeURIComponent(result.duration_text))
    .header('X-TL-Lat', bounds.tlLat).header('X-TL-Lon', bounds.tlLon)
    .header('X-BR-Lat', bounds.brLat).header('X-BR-Lon', bounds.brLon)
    .send(Buffer.concat([hdr, imageBytes]))
})

// ── POST /map/esp32 ─────────────────────────────────────
app.post('/map/esp32', { config: { rawBody: true } }, async (req, reply) => {
  const { lat, lon, width = 256, height = 256, zoom = 15,
    color_bit = 16, encode_format = 0, route = [], show_markers = false,
    start_lat, start_lon, end_lat, end_lon } = req.body
  if (!lat || !lon) return reply.code(400).send({ error: 'Cần lat và lon' })
  const { pngBuffer, bounds } = await renderMap(getTile, {
    centerLat: +lat, centerLon: +lon, width: +width, height: +height, zoom: +zoom,
    route, showMarkers: show_markers,
    startLat: start_lat, startLon: start_lon, endLat: end_lat, endLon: end_lon,
  })
  let imageBytes, imgW, imgH
  if (+color_bit === 8) {
    const r = await pngToRgb332(pngBuffer); imageBytes = r.buffer; imgW = r.width; imgH = r.height
  } else {
    const r = await pngToRgb565(pngBuffer)
    imageBytes = +encode_format === 1 ? rleEncodeRgb565(r.buffer) : r.buffer
    imgW = r.width; imgH = r.height
  }
  const hdr = buildEsp32Header({ width: imgW, height: imgH, colorBit: +color_bit,
    tlLat: bounds.tlLat, tlLon: bounds.tlLon, brLat: bounds.brLat, brLon: bounds.brLon })
  return reply
    .header('Content-Type', 'application/octet-stream')
    .header('X-Image-Width', imgW).header('X-Image-Height', imgH)
    .header('X-Color-Bit', color_bit).header('X-Encode-Format', encode_format)
    .header('X-Byte-Length', imageBytes.length)
    .header('X-TL-Lat', bounds.tlLat).header('X-TL-Lon', bounds.tlLon)
    .header('X-BR-Lat', bounds.brLat).header('X-BR-Lon', bounds.brLon)
    .send(Buffer.concat([hdr, imageBytes]))
})

// ── GET /map/esp32 ──────────────────────────────────────
app.get('/map/esp32', async (req, reply) => {
  const { lat, lon, w = '256', h = '256', zoom = '15', cb = '16', ef = '0' } = req.query
  if (!lat || !lon) return reply.code(400).send({ error: 'Cần lat và lon' })
  const { pngBuffer, bounds } = await renderMap(getTile, {
    centerLat: +lat, centerLon: +lon, width: +w, height: +h, zoom: +zoom,
  })
  let imageBytes, imgW, imgH
  if (+cb === 8) {
    const r = await pngToRgb332(pngBuffer); imageBytes = r.buffer; imgW = r.width; imgH = r.height
  } else {
    const r = await pngToRgb565(pngBuffer)
    imageBytes = +ef === 1 ? rleEncodeRgb565(r.buffer) : r.buffer
    imgW = r.width; imgH = r.height
  }
  const hdr = buildEsp32Header({ width: imgW, height: imgH, colorBit: +cb,
    tlLat: bounds.tlLat, tlLon: bounds.tlLon, brLat: bounds.brLat, brLon: bounds.brLon })
  return reply
    .header('Content-Type', 'application/octet-stream')
    .header('X-Image-Width', imgW).header('X-Image-Height', imgH)
    .header('X-Byte-Length', imageBytes.length)
    .header('X-TL-Lat', bounds.tlLat).header('X-TL-Lon', bounds.tlLon)
    .header('X-BR-Lat', bounds.brLat).header('X-BR-Lon', bounds.brLon)
    .send(Buffer.concat([hdr, imageBytes]))
})

// ── POST /map/esp32/corners ─────────────────────────────
app.post('/map/esp32/corners', { config: { rawBody: true } }, async (req, reply) => {
  const { top_left_lat, top_left_lon, bottom_right_lat, bottom_right_lon,
    width = 256, height = 256, zoom = 15,
    color_bit = 16, encode_format = 0, route = [], show_markers = false,
    start_lat, start_lon, end_lat, end_lon } = req.body
  if (!top_left_lat || !top_left_lon || !bottom_right_lat || !bottom_right_lon)
    return reply.code(400).send({ error: 'Cần top_left_lat, top_left_lon, bottom_right_lat, bottom_right_lon' })
  const { pngBuffer, bounds } = await renderMapByCorners(getTile, {
    topLeftLat: +top_left_lat, topLeftLon: +top_left_lon,
    bottomRightLat: +bottom_right_lat, bottomRightLon: +bottom_right_lon,
    width: +width, height: +height, zoom: +zoom,
    route, showMarkers: show_markers,
    startLat: start_lat, startLon: start_lon, endLat: end_lat, endLon: end_lon,
  })
  let imageBytes, imgW, imgH
  if (+color_bit === 8) {
    const r = await pngToRgb332(pngBuffer); imageBytes = r.buffer; imgW = r.width; imgH = r.height
  } else {
    const r = await pngToRgb565(pngBuffer)
    imageBytes = +encode_format === 1 ? rleEncodeRgb565(r.buffer) : r.buffer
    imgW = r.width; imgH = r.height
  }
  const hdr = buildEsp32Header({ width: imgW, height: imgH, colorBit: +color_bit,
    tlLat: bounds.tlLat, tlLon: bounds.tlLon, brLat: bounds.brLat, brLon: bounds.brLon })
  return reply
    .header('Content-Type', 'application/octet-stream')
    .header('X-Image-Width', imgW).header('X-Image-Height', imgH)
    .header('X-Color-Bit', color_bit).header('X-Encode-Format', encode_format)
    .header('X-Byte-Length', imageBytes.length)
    .header('X-TL-Lat', bounds.tlLat).header('X-TL-Lon', bounds.tlLon)
    .header('X-BR-Lat', bounds.brLat).header('X-BR-Lon', bounds.brLon)
    .send(Buffer.concat([hdr, imageBytes]))
})

// ── GET /search ─────────────────────────────────────────
app.get('/search', async (req, reply) => {
  if (!gdb) return reply.code(503).send({ error: 'DB chưa load' })
  const { q, limit = '10', lat, lon } = req.query
  if (!q || q.trim().length < 2) return reply.code(400).send({ error: 'Cần ít nhất 2 ký tự' })
  const lim = Math.min(+limit || 10, 50), term = q.trim()
  let rows = []
  try {
    rows = gdb.prepare(`
      SELECT p.id, p.name, p.name_vi, p.place, p.amenity, p.shop, p.tourism, p.admin_level, p.lon, p.lat
      FROM places_fts JOIN places p ON places_fts.rowid = p.id
      WHERE places_fts MATCH ? LIMIT ?
    `).all(term + '*', lim * 3)
  } catch {
    rows = gdb.prepare(`
      SELECT id, name, name_vi, place, amenity, shop, tourism, admin_level, lon, lat
      FROM places WHERE name LIKE ? OR name_vi LIKE ? LIMIT ?
    `).all(`%${term}%`, `%${term}%`, lim * 3)
  }
  const uLat = lat ? +lat : null, uLon = lon ? +lon : null
  const features = rows
    .map(r => {
      const dist = uLat != null ? haversine(uLat, uLon, r.lat, r.lon) * 1000 : null
      return {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [r.lon, r.lat] },
        properties: {
          name: r.name_vi || r.name, name_en: r.name,
          type: r.place || r.amenity || r.shop || r.tourism || 'place',
          admin_level: r.admin_level,
          distance_m: dist != null ? Math.round(dist) : null,
        },
        _dist: dist,
      }
    })
    .sort((a, b) => (a._dist ?? 1e9) - (b._dist ?? 1e9))
    .slice(0, lim).map(({ _dist, ...f }) => f)
  return { type: 'FeatureCollection', query: q, total: features.length, features }
})

// ── GET /reverse ────────────────────────────────────────
app.get('/reverse', async (req, reply) => {
  if (!gdb) return reply.code(503).send({ error: 'DB chưa load' })
  const { lat, lon, radius = '300' } = req.query
  if (!lat || !lon) return reply.code(400).send({ error: 'Cần lat và lon' })
  const latF = +lat, lonF = +lon
  const deg  = Math.min(+radius || 300, 5000) / 1000 / 111
  const bbox = { lonMin: lonF-deg, lonMax: lonF+deg, latMin: latF-deg, latMax: latF+deg }
  const roads = gdb.prepare(`
    SELECT id, name, highway, coords FROM roads
    WHERE lon_min <= ? AND lon_max >= ? AND lat_min <= ? AND lat_max >= ? LIMIT 200
  `).all(bbox.lonMax, bbox.lonMin, bbox.latMax, bbox.latMin)
  let nearestRoad = null, nearestDist = Infinity
  function ptSeg(px, py, ax, ay, bx, by) {
    const dx = bx-ax, dy = by-ay, l2 = dx*dx+dy*dy
    if (!l2) return haversine(py, px, ay, ax)
    const t = Math.max(0, Math.min(1, ((px-ax)*dx+(py-ay)*dy)/l2))
    return haversine(py, px, ay+t*dy, ax+t*dx) * 1000
  }
  for (const road of roads) {
    const cs = road.coords.split('|').map(p => p.split(',').map(Number))
    for (let i = 0; i < cs.length-1; i++) {
      const d = ptSeg(lonF, latF, cs[i][0], cs[i][1], cs[i+1][0], cs[i+1][1])
      if (d < nearestDist) { nearestDist = d; nearestRoad = road }
    }
  }
  const pois = gdb.prepare(`
    SELECT name, name_vi, amenity, shop, tourism, place, lon, lat FROM places
    WHERE lon BETWEEN ? AND ? AND lat BETWEEN ? AND ? AND name IS NOT NULL
    AND (amenity IS NOT NULL OR shop IS NOT NULL OR tourism IS NOT NULL OR place IS NOT NULL) LIMIT 50
  `).all(bbox.lonMin, bbox.lonMax, bbox.latMin, bbox.latMax)
    .map(p => ({ ...p, dist: haversine(latF, lonF, p.lat, p.lon)*1000 }))
    .sort((a,b) => a.dist-b.dist).slice(0,5)
  const admin = gdb.prepare(`
    SELECT name, name_vi, admin_level FROM places
    WHERE lon BETWEEN ? AND ? AND lat BETWEEN ? AND ? AND admin_level IN (4,6,8) LIMIT 10
  `).all(lonF-1.5, lonF+1.5, latF-1.5, latF+1.5)
  const byLevel = {}
  for (const a of admin) if (!byLevel[a.admin_level]) byLevel[a.admin_level] = a.name_vi||a.name
  return {
    coordinates: { lat: latF, lon: lonF },
    address: {
      road: nearestRoad?.name ?? null, road_type: nearestRoad?.highway ?? null,
      distance_to_road_m: nearestRoad ? Math.round(nearestDist) : null,
      ward: byLevel[8]??null, district: byLevel[6]??null, province: byLevel[4]??null,
    },
    nearby_pois: pois.map(p => ({
      name: p.name_vi||p.name, type: p.amenity||p.shop||p.tourism||p.place,
      distance_m: Math.round(p.dist),
    })),
    admin_areas: admin.map(a => ({ name: a.name_vi||a.name, admin_level: a.admin_level })),
  }
})

// ── GET /route — A* ─────────────────────────────────────
app.get('/route', async (req, reply) => {
  if (!gdb)    return reply.code(503).send({ error: 'DB chưa load' })
  if (!router) return reply.code(503).send({
    error: 'Router chưa sẵn sàng. Chạy: node build-graph.mjs rồi restart server.',
  })
  const { from_lat, from_lon, to_lat, to_lon, mode = 'driving' } = req.query
  if (!from_lat || !from_lon || !to_lat || !to_lon)
    return reply.code(400).send({ error: 'Cần: from_lat, from_lon, to_lat, to_lon' })
  try {
    const result = router.route(+from_lat, +from_lon, +to_lat, +to_lon, mode)
    if (result.error) return reply.code(404).send({ error: result.error })
    return result
  } catch (e) {
    return reply.code(400).send({ error: e.message })
  }
})

// ── GET /health ─────────────────────────────────────────
app.get('/health', async () => {
  let dbStats = null
  if (gdb) {
    try {
      dbStats = {
        places: gdb.prepare('SELECT COUNT(*) AS n FROM places').get().n,
        roads:  gdb.prepare('SELECT COUNT(*) AS n FROM roads').get().n,
      }
      const hasGraph = gdb.prepare(
        `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='nodes'`
      ).get().n
      if (hasGraph) {
        dbStats.nodes = gdb.prepare('SELECT COUNT(*) AS n FROM nodes').get().n
        dbStats.edges = gdb.prepare('SELECT COUNT(*) AS n FROM edges').get().n
      }
    } catch {}
  }
  return {
    status: 'ok', tiles: !!getTile, database: !!gdb,
    router: router ? 'A* ready' : 'not ready — run build-graph.mjs',
    db_stats: dbStats, tile_cache_size: tileCache.size, port: PORT,
    renderer: 'maplibre-gl-native',
    endpoints: {
      tiles:                'GET /tiles/:z/:x/:y',
      tiles_json:           'GET /tiles.json',
      map_png:              'GET /map/png?lat=&lon=&width=&height=&zoom=',
      map_route_png:        'GET /map/route/png?from_lat=&from_lon=&to_lat=&to_lon=&mode=&width=&height=&zoom=',
      map_route_esp32_get:  'GET /map/route/esp32?from_lat=&from_lon=&to_lat=&to_lon=&mode=&w=&h=&zoom=&cb=16&ef=0',
      map_route_esp32_post: 'POST /map/route/esp32 (JSON body)',
      map_esp32_get:        'GET /map/esp32?lat=&lon=&w=&h=&zoom=&cb=16&ef=0',
      map_esp32_post:       'POST /map/esp32 (JSON body)',
      map_esp32_corners:    'POST /map/esp32/corners (JSON body)',
      search:               'GET /search?q=&lat=&lon=&limit=',
      reverse:              'GET /reverse?lat=&lon=&radius=',
      route:                'GET /route?from_lat=&from_lon=&to_lat=&to_lon=&mode=driving',
    },
  }
})

// ── GET /map/osm/png ─── Render map bằng OSM tiles ──────
app.get('/map/osm/png', async (req, reply) => {
  const { lat, lon, width = '512', height = '512', zoom = '15',
    route: rs, markers = '0', start_lat, start_lon, end_lat, end_lon } = req.query
  if (!lat || !lon) return reply.code(400).send({ error: 'Cần lat và lon' })
  const { pngBuffer, bounds } = await renderMapOSM({
    centerLat: +lat, centerLon: +lon, width: +width, height: +height, zoom: +zoom,
    route: rs ? JSON.parse(decodeURIComponent(rs)) : [],
    showMarkers: markers === '1',
    startLat: start_lat ? +start_lat : null, startLon: start_lon ? +start_lon : null,
    endLat:   end_lat   ? +end_lat   : null, endLon:   end_lon   ? +end_lon   : null,
  })
  return reply
    .header('Content-Type', 'image/png')
    .header('X-Map-TL-Lat', bounds.tlLat).header('X-Map-TL-Lon', bounds.tlLon)
    .header('X-Map-BR-Lat', bounds.brLat).header('X-Map-BR-Lon', bounds.brLon)
    .send(pngBuffer)
})

// ── GET /map/osm/route/png ─── Route + render OSM ────────
app.get('/map/osm/route/png', async (req, reply) => {
  if (!router) return reply.code(503).send({ error: 'Router chưa sẵn sàng' })
  const { from_lat, from_lon, to_lat, to_lon,
    mode = 'driving', width = '640', height = '480', zoom: zoomOverride } = req.query
  if (!from_lat || !from_lon || !to_lat || !to_lon)
    return reply.code(400).send({ error: 'Cần: from_lat, from_lon, to_lat, to_lon' })

  const result = router.route(+from_lat, +from_lon, +to_lat, +to_lon, mode)
  if (result.error) return reply.code(404).send({ error: result.error })

  const coords = result.coordinates  // [[lon,lat], ...]
  const lons = coords.map(c => c[0]), lats = coords.map(c => c[1])
  const minLon = Math.min(...lons), maxLon = Math.max(...lons)
  const minLat = Math.min(...lats), maxLat = Math.max(...lats)
  const centerLat = (minLat + maxLat) / 2
  const centerLon = (minLon + maxLon) / 2

  // Tự tính zoom vừa khít route vào canvas (padding 10%)
  const W = +width, H = +height
  let zoom
  if (zoomOverride) {
    zoom = +zoomOverride
  } else {
    const PADDING = 0.88  // 12% padding mỗi phía
    zoom = 18
    for (; zoom >= 1; zoom--) {
      const [x0] = latLonToWorldPixel(centerLat, minLon, zoom)
      const [x1] = latLonToWorldPixel(centerLat, maxLon, zoom)
      const [, y0] = latLonToWorldPixel(maxLat, centerLon, zoom)
      const [, y1] = latLonToWorldPixel(minLat, centerLon, zoom)
      if ((x1 - x0) <= W * PADDING && (y1 - y0) <= H * PADDING) break
    }
  }

  const { pngBuffer, bounds } = await renderMapOSM({
    centerLat, centerLon, width: W, height: H, zoom,
    route: coords, showMarkers: true,
    startLat: +from_lat, startLon: +from_lon,
    endLat:   +to_lat,   endLon:   +to_lon,
  })
  return reply
    .header('Content-Type', 'image/png')
    .header('X-Route-Distance-M', result.distance_m)
    .header('X-Route-Duration-S', result.duration_seconds)
    .header('X-Route-Duration-Text', encodeURIComponent(result.duration_text))
    .header('X-Route-Zoom', zoom)
    .header('X-Map-TL-Lat', bounds.tlLat).header('X-Map-TL-Lon', bounds.tlLon)
    .header('X-Map-BR-Lat', bounds.brLat).header('X-Map-BR-Lon', bounds.brLon)
    .send(pngBuffer)
})

// ── GET /osm/:z/:x/:y — proxy tile từ OpenStreetMap ────
app.get('/osm/:z/:x/:y', async (req, reply) => {
  const { z, x, y } = req.params
  try {
    const buf = await fetchOsmTile(+z, +x, +y)
    return reply
      .header('Content-Type', 'image/png')
      .header('Cache-Control', 'public, max-age=86400')
      .header('X-Cache', osmTileCache.has(`osm:${z}/${x}/${y}`) ? 'HIT' : 'MISS')
      .send(buf)
  } catch (e) {
    return reply.code(502).send({ error: e.message })
  }
})

// ── GET /osm-style.json — MapLibre raster style dùng OSM
app.get('/osm-style.json', async () => ({
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: ['/osm/{z}/{x}/{y}'],
      tileSize: 256,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      minzoom: 0,
      maxzoom: 19,
    },
  },
  layers: [{ id: 'osm-tiles', type: 'raster', source: 'osm' }],
}))

// ── START ───────────────────────────────────────────────
await app.listen({ port: +PORT, host: '0.0.0.0' })
console.log(`
╔══════════════════════════════════════════╗
║       Vietnam Map Server + ESP32 API     ║
╠══════════════════════════════════════════╣
║  Map:      http://localhost:${PORT}         ║
║  Health:   http://localhost:${PORT}/health  ║
║  Renderer: maplibre-gl-native            ║
║  Router:   ${router ? 'A* (graph ready)          ' : 'run build-graph.mjs first '}║
╚══════════════════════════════════════════╝
`)