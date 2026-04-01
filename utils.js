/**
 * Utility functions
 */
import https from 'https'
import zlib from 'zlib'
import { promisify } from 'util'

export const httpsAgent = new https.Agent({ rejectUnauthorized: false })
export const gzip = promisify(zlib.gzip)

// ── Tile cache ────────────────────────────────────────────
export const tileCache = new Map()
export function cachePut(k, v) {
  if (tileCache.size > 4000) tileCache.delete(tileCache.keys().next().value)
  tileCache.set(k, v)
}

// ── Haversine ─────────────────────────────────────────────
export function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371
  const dLat = (lat2 - lat1) * Math.PI / 180
  const dLon = (lon2 - lon1) * Math.PI / 180
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

// ── Mercator helpers ──────────────────────────────────────
export function latLonToWorldPixel(lat, lon, zoom) {
  const n = Math.pow(2, zoom)
  const x = (lon + 180) / 360 * n * 256
  const latRad = lat * Math.PI / 180
  const y = (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n * 256
  return [x, y]
}

export function worldPixelToLatLon(px, py, zoom) {
  const n = Math.pow(2, zoom)
  const lon = px / (n * 256) * 360 - 180
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - 2 * py / (n * 256))))
  return [lon, latRad * 180 / Math.PI]
}

// ── Tile gunzip ───────────────────────────────────────────
export async function getTileGzipped(getTile, z, x, y) {
  const buf = await getTile(z, x, y)
  const isAlreadyGzip = buf[0] === 0x1f && buf[1] === 0x8b
  if (isAlreadyGzip) {
    return new Promise((resolve, reject) => {
      zlib.gunzip(buf, (err, uncompressed) => {
        if (err) reject(err)
        else resolve(uncompressed)
      })
    })
  }
  return buf
}

// ── MapLibre Style (Shortbread schema) ───────────────────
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

export function buildStyle() {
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
