import sharp from 'sharp'
import { promisify } from 'util'
import {
  latLonToWorldPixel, worldPixelToLatLon, buildStyle, getTileGzipped, cachePut, tileCache, gzip,
} from './utils.js'
import mlgl from '@maplibre/maplibre-gl-native'

function normalizeRoutePoints(route) {
  const points = []

  const pushPoint = (lon, lat) => {
    if (Number.isFinite(lon) && Number.isFinite(lat)) points.push([lon, lat])
  }

  const visit = value => {
    if (!value) return

    if (Array.isArray(value)) {
      for (const item of value) {
        if (Array.isArray(item) && item.length >= 2) {
          pushPoint(Number(item[0]), Number(item[1]))
        } else {
          visit(item)
        }
      }
      return
    }

    if (typeof value !== 'object') return

    if (value.type === 'FeatureCollection' && Array.isArray(value.features)) {
      visit(value.features)
      return
    }

    if (value.type === 'Feature' && value.geometry) {
      visit(value.geometry)
      return
    }

    if (value.type === 'LineString' && Array.isArray(value.coordinates)) {
      visit(value.coordinates)
      return
    }

    if (Array.isArray(value.coordinates)) {
      visit(value.coordinates)
      return
    }

    if (value.geojson) {
      visit(value.geojson)
      return
    }

    pushPoint(
      Number(value.lon ?? value.lng ?? value.longitude),
      Number(value.lat ?? value.latitude),
    )
  }

  visit(route)

  return points.filter((pt, idx) => idx === 0
    || pt[0] !== points[idx - 1][0]
    || pt[1] !== points[idx - 1][1])
}

// ══════════════════════════════════════════════════════════
// RENDER BẢN ĐỒ PNG
// ══════════════════════════════════════════════════════════
export async function renderMapPng(getTile, {
  centerLat, centerLon,
  width = 256, height = 256,
  zoom = 15,
  route = [],
  showMarkers = false,
  startLat, startLon, endLat, endLon,
}) {
  if (!getTile) throw new Error('MBTiles chưa được load')

  const map = new mlgl.Map({
    request(req, callback) {
      const m = req.url.match(/\/tiles\/(\d+)\/(\d+)\/(\d+)/)
      if (!m) return callback(null, { data: Buffer.alloc(0) })

      const z = +m[1], x = +m[2], y = +m[3]
      const cacheKey = `ml:${z}/${x}/${y}`

      if (tileCache.has(cacheKey)) {
        return callback(null, { data: tileCache.get(cacheKey) })
      }

      getTileGzipped(getTile, z, x, y)
        .then(buf => {
          cachePut(cacheKey, buf)
          callback(null, { data: buf })
        })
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

  let sharpImg = sharp(rgba, { raw: { width, height, channels: 4 } })

  // SVG overlay: route + markers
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
      svg += `<polyline points="${pts}" fill="none" stroke="#000" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" opacity="0.35"/>`
      svg += `<polyline points="${pts}" fill="none" stroke="#008444" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`
    }
    if (showMarkers) {
      const drawPin = (lat, lon, color) => {
        const [wx, wy] = latLonToWorldPixel(lat, lon, zoom)
        const x = (wx - cx + halfW).toFixed(1), y = (wy - cy + halfH).toFixed(1)
        return `<circle cx="${x}" cy="${y}" r="10" fill="${color}" stroke="white" stroke-width="2.5"/>` +
               `<circle cx="${x}" cy="${y}" r="4" fill="white"/>`
      }
      if (startLat != null && startLon != null) svg += drawPin(startLat, startLon, '#4285F4')
      if (endLat != null && endLon != null) svg += drawPin(endLat, endLon, '#CE0000')
    }
    sharpImg = sharpImg.composite([{
      input: Buffer.from(`<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">${svg}</svg>`),
      top: 0, left: 0,
    }])
  }

  const pngBuffer = await sharpImg.png().toBuffer()
  const [tlLon, tlLat] = worldPixelToLatLon(cx - halfW, cy - halfH, zoom)
  const [brLon, brLat] = worldPixelToLatLon(cx + halfW, cy + halfH, zoom)
  return { pngBuffer, bounds: { tlLat, tlLon, brLat, brLon }, width, height }
}

// ══════════════════════════════════════════════════════════
// RENDER BẢN ĐỒ PNG THEO 4 GÓC
// ══════════════════════════════════════════════════════════
export async function renderMapByCornersPng(getTile, {
  topLeftLat, topLeftLon,
  bottomRightLat, bottomRightLon,
  width = 256, height = 256,
  zoom = 15,
  route = [],
  showMarkers = false,
  startLat, startLon, endLat, endLon,
}) {
  if (!getTile) throw new Error('MBTiles chưa được load')

  // Tính toán center từ 4 góc
  const centerLat = (topLeftLat + bottomRightLat) / 2
  const centerLon = (topLeftLon + bottomRightLon) / 2

  const map = new mlgl.Map({
    request(req, callback) {
      const m = req.url.match(/\/tiles\/(\d+)\/(\d+)\/(\d+)/)
      if (!m) return callback(null, { data: Buffer.alloc(0) })

      const z = +m[1], x = +m[2], y = +m[3]
      const cacheKey = `ml:${z}/${x}/${y}`

      if (tileCache.has(cacheKey)) {
        return callback(null, { data: tileCache.get(cacheKey) })
      }

      getTileGzipped(getTile, z, x, y)
        .then(buf => {
          cachePut(cacheKey, buf)
          callback(null, { data: buf })
        })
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

  let sharpImg = sharp(rgba, { raw: { width, height, channels: 4 } })

  // SVG overlay: route + markers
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
      svg += `<polyline points="${pts}" fill="none" stroke="#000" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" opacity="0.35"/>`
      svg += `<polyline points="${pts}" fill="none" stroke="#008444" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`
    }
    if (showMarkers) {
      const drawPin = (lat, lon, color) => {
        const [wx, wy] = latLonToWorldPixel(lat, lon, zoom)
        const x = (wx - cx + halfW).toFixed(1), y = (wy - cy + halfH).toFixed(1)
        return `<circle cx="${x}" cy="${y}" r="10" fill="${color}" stroke="white" stroke-width="2.5"/>` +
               `<circle cx="${x}" cy="${y}" r="4" fill="white"/>`
      }
      if (startLat != null && startLon != null) svg += drawPin(startLat, startLon, '#4285F4')
      if (endLat != null && endLon != null) svg += drawPin(endLat, endLon, '#CE0000')
    }
    sharpImg = sharpImg.composite([{
      input: Buffer.from(`<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">${svg}</svg>`),
      top: 0, left: 0,
    }])
  }

  const pngBuffer = await sharpImg.png().toBuffer()
  return { pngBuffer, bounds: { tlLat: topLeftLat, tlLon: topLeftLon, brLat: bottomRightLat, brLon: bottomRightLon }, width, height }
}
