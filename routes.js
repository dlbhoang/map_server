/**
 * API Routes
 */
import { haversine, tileCache, cachePut, gzip } from './utils.js'
import { renderMapPng, renderMapByCornersPng } from './render.js'
import { pngToRgb565, pngToRgb332, rleEncodeRgb565, buildEsp32Header } from './convert.js'

function parseRoadCoords(coordsText) {
  return String(coordsText ?? '')
    .split('|')
    .map(p => p.split(',').map(Number))
    .filter(([lon, lat]) => Number.isFinite(lon) && Number.isFinite(lat))
}

function buildRouteGraph(roads, from, to) {
  if (!roads.length) return null

  const nodes = new Map()
  const edges = new Map()
  const keyOf = (lon, lat) => `${lon.toFixed(5)},${lat.toFixed(5)}`

  function ensureNode(lon, lat) {
    const key = keyOf(lon, lat)
    if (!nodes.has(key)) nodes.set(key, { key, lon, lat })
    return nodes.get(key)
  }

  function addEdge(fromKey, edge) {
    if (!edges.has(fromKey)) edges.set(fromKey, [])
    edges.get(fromKey).push(edge)
  }

  function roadCostFactor(highway) {
    if (['motorway', 'trunk', 'primary'].includes(highway)) return 0.95
    if (['service', 'track', 'path'].includes(highway)) return 1.15
    return 1
  }

  for (const road of roads) {
    const coords = parseRoadCoords(road.coords)
    for (let i = 0; i < coords.length - 1; i++) {
      const [lon1, lat1] = coords[i]
      const [lon2, lat2] = coords[i + 1]
      if (lon1 === lon2 && lat1 === lat2) continue

      const fromNode = ensureNode(lon1, lat1)
      const toNode = ensureNode(lon2, lat2)
      const distanceM = haversine(lat1, lon1, lat2, lon2) * 1000
      const cost = distanceM * roadCostFactor(road.highway)

      addEdge(fromNode.key, { to: toNode.key, cost, distanceM, name: road.name, highway: road.highway })
      addEdge(toNode.key, { to: fromNode.key, cost, distanceM, name: road.name, highway: road.highway })
    }
  }

  if (!nodes.size) return null

  function findNearestNode(lat, lon) {
    let bestNode = null
    let bestDistKm = Infinity

    for (const node of nodes.values()) {
      const distKm = haversine(lat, lon, node.lat, node.lon)
      if (distKm < bestDistKm) {
        bestNode = node
        bestDistKm = distKm
      }
    }

    return bestNode ? { ...bestNode, distKm: bestDistKm } : null
  }

  const start = findNearestNode(from.lat, from.lon)
  const end = findNearestNode(to.lat, to.lon)
  if (!start || !end || start.distKm > 2 || end.distKm > 2) return null

  const bestCost = new Map([[start.key, 0]])
  const previous = new Map()
  const open = new Set([start.key])
  const closed = new Set()

  while (open.size) {
    let currentKey = null
    let currentCost = Infinity

    for (const key of open) {
      const cost = bestCost.get(key) ?? Infinity
      if (cost < currentCost) {
        currentKey = key
        currentCost = cost
      }
    }

    if (!currentKey) break
    open.delete(currentKey)

    if (currentKey === end.key) break
    if (closed.has(currentKey)) continue
    closed.add(currentKey)

    for (const edge of edges.get(currentKey) ?? []) {
      if (closed.has(edge.to)) continue
      const nextCost = currentCost + edge.cost
      if (nextCost < (bestCost.get(edge.to) ?? Infinity)) {
        bestCost.set(edge.to, nextCost)
        previous.set(edge.to, { from: currentKey, edge })
        open.add(edge.to)
      }
    }
  }

  if (start.key !== end.key && !previous.has(end.key)) return null

  const pathKeys = [end.key]
  const roadNames = new Set()
  let pathDistanceM = 0
  let cursor = end.key

  while (cursor !== start.key) {
    const step = previous.get(cursor)
    if (!step) return null
    pathDistanceM += step.edge.distanceM
    if (step.edge.name) roadNames.add(step.edge.name)
    cursor = step.from
    pathKeys.push(cursor)
  }

  pathKeys.reverse()

  const coordinates = [[from.lon, from.lat]]
  for (const key of pathKeys) {
    const node = nodes.get(key)
    if (!node) continue
    const last = coordinates[coordinates.length - 1]
    if (!last || last[0] !== node.lon || last[1] !== node.lat) {
      coordinates.push([node.lon, node.lat])
    }
  }

  const last = coordinates[coordinates.length - 1]
  if (!last || last[0] !== to.lon || last[1] !== to.lat) coordinates.push([to.lon, to.lat])

  return {
    coordinates,
    distanceM: Math.round(pathDistanceM + start.distKm * 1000 + end.distKm * 1000),
    roadsNearby: [...roadNames].slice(0, 8),
  }
}

export function registerRoutes(app, databases) {
  console.log('DEBUG: registerRoutes called')

  const { getTile, getInfo, gdb } = databases

  // GET /tiles/:z/:x/:y
  app.get('/tiles/:z/:x/:y', async (req, reply) => {
    if (!getTile) return reply.code(503).send({ error: 'MBTiles chưa load' })
    const { z, x, y } = req.params
    const key = `${z}/${x}/${y}`
    // Re-import inside route to get fresh gzip each time
    const { gzip: gzipUtil, tileCache, cachePut } = await import('./utils.js')
    const cached = tileCache.get(key)
    if (cached) return reply
      .header('Content-Type', 'application/x-protobuf')
      .header('Content-Encoding', 'gzip')
      .header('Access-Control-Allow-Origin', '*')
      .send(cached)
    try {
      const raw = await getTile(+z, +x, +y)
      const tile = (raw[0] === 0x1f && raw[1] === 0x8b) ? raw : await gzipUtil(raw)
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
      tiles: [`http://localhost:${process.env.PORT || 3000}/tiles/{z}/{x}/{y}`],
      minzoom: info.minzoom ?? 0, maxzoom: info.maxzoom ?? 14,
      bounds: info.bounds ?? [102.14, 8.18, 109.46, 23.39],
      center: info.center ?? [106.70, 16.0, 5],
    }
  })

  // GET /map/png
  app.get('/map/png', async (req, reply) => {
    const { lat, lon, width = '256', height = '256', zoom = '15',
      route: routeStr, markers = '0',
      start_lat, start_lon, end_lat, end_lon } = req.query
    if (!lat || !lon) return reply.code(400).send({ error: 'Cần lat và lon' })
    const route = routeStr ? JSON.parse(decodeURIComponent(routeStr)) : []
    const { pngBuffer, bounds } = await renderMapPng(getTile, {
      centerLat: +lat, centerLon: +lon, width: +width, height: +height, zoom: +zoom,
      route, showMarkers: markers === '1',
      startLat: start_lat ? +start_lat : null, startLon: start_lon ? +start_lon : null,
      endLat: end_lat ? +end_lat : null, endLon: end_lon ? +end_lon : null,
    })
    return reply
      .header('Content-Type', 'image/png')
      .header('X-Map-TL-Lat', bounds.tlLat).header('X-Map-TL-Lon', bounds.tlLon)
      .header('X-Map-BR-Lat', bounds.brLat).header('X-Map-BR-Lon', bounds.brLon)
      .send(pngBuffer)
  })

  // POST /map/esp32
  app.post('/map/esp32', { config: { rawBody: true } }, async (req, reply) => {
    const { lat, lon, width = 256, height = 256, zoom = 15,
      color_bit = 16, encode_format = 0, route = [], show_markers = false,
      start_lat, start_lon, end_lat, end_lon } = req.body
    if (!lat || !lon) return reply.code(400).send({ error: 'Cần lat và lon' })
    const { pngBuffer, bounds } = await renderMapPng(getTile, {
      centerLat: +lat, centerLon: +lon, width: +width, height: +height, zoom: +zoom,
      route, showMarkers: show_markers,
      startLat: start_lat, startLon: start_lon, endLat: end_lat, endLon: end_lon,
    })
    let imageBytes, imgWidth, imgHeight
    if (+color_bit === 8) {
      const r = await pngToRgb332(pngBuffer); imageBytes = r.buffer; imgWidth = r.width; imgHeight = r.height
    } else {
      const r = await pngToRgb565(pngBuffer)
      imageBytes = +encode_format === 1 ? rleEncodeRgb565(r.buffer) : r.buffer
      imgWidth = r.width; imgHeight = r.height
    }
    const header = buildEsp32Header({
      width: imgWidth, height: imgHeight, colorBit: +color_bit,
      tlLat: bounds.tlLat, tlLon: bounds.tlLon, brLat: bounds.brLat, brLon: bounds.brLon,
    })
    return reply
      .header('Content-Type', 'application/octet-stream')
      .header('X-Image-Width', imgWidth).header('X-Image-Height', imgHeight)
      .header('X-Color-Bit', color_bit).header('X-Encode-Format', encode_format)
      .header('X-Byte-Length', imageBytes.length)
      .header('X-TL-Lat', bounds.tlLat).header('X-TL-Lon', bounds.tlLon)
      .header('X-BR-Lat', bounds.brLat).header('X-BR-Lon', bounds.brLon)
      .send(Buffer.concat([header, imageBytes]))
  })

  // GET /map/esp32
  app.get('/map/esp32', async (req, reply) => {
    const { lat, lon, w = '256', h = '256', zoom = '15', cb = '16', ef = '0' } = req.query
    if (!lat || !lon) return reply.code(400).send({ error: 'Cần lat và lon' })
    const { pngBuffer, bounds } = await renderMapPng(getTile, {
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
    const header = buildEsp32Header({
      width: imgW, height: imgH, colorBit: +cb,
      tlLat: bounds.tlLat, tlLon: bounds.tlLon, brLat: bounds.brLat, brLon: bounds.brLon,
    })
    return reply
      .header('Content-Type', 'application/octet-stream')
      .header('X-Image-Width', imgW).header('X-Image-Height', imgH)
      .header('X-Byte-Length', imageBytes.length)
      .header('X-TL-Lat', bounds.tlLat).header('X-TL-Lon', bounds.tlLon)
      .header('X-BR-Lat', bounds.brLat).header('X-BR-Lon', bounds.brLon)
      .send(Buffer.concat([header, imageBytes]))
  })

  // POST /map/esp32/corners
  app.post('/map/esp32/corners', { config: { rawBody: true } }, async (req, reply) => {
    const { top_left_lat, top_left_lon, bottom_right_lat, bottom_right_lon,
      width = 256, height = 256, zoom = 15,
      color_bit = 16, encode_format = 0, route = [], show_markers = false,
      start_lat, start_lon, end_lat, end_lon } = req.body
    if (!top_left_lat || !top_left_lon || !bottom_right_lat || !bottom_right_lon) {
      return reply.code(400).send({ error: 'Cần top_left_lat, top_left_lon, bottom_right_lat, bottom_right_lon' })
    }
    const { pngBuffer, bounds } = await renderMapByCornersPng(getTile, {
      topLeftLat: +top_left_lat, topLeftLon: +top_left_lon,
      bottomRightLat: +bottom_right_lat, bottomRightLon: +bottom_right_lon,
      width: +width, height: +height, zoom: +zoom,
      route, showMarkers: show_markers,
      startLat: start_lat, startLon: start_lon, endLat: end_lat, endLon: end_lon,
    })
    let imageBytes, imgWidth, imgHeight
    if (+color_bit === 8) {
      const r = await pngToRgb332(pngBuffer); imageBytes = r.buffer; imgWidth = r.width; imgHeight = r.height
    } else {
      const r = await pngToRgb565(pngBuffer)
      imageBytes = +encode_format === 1 ? rleEncodeRgb565(r.buffer) : r.buffer
      imgWidth = r.width; imgHeight = r.height
    }
    const header = buildEsp32Header({
      width: imgWidth, height: imgHeight, colorBit: +color_bit,
      tlLat: bounds.tlLat, tlLon: bounds.tlLon, brLat: bounds.brLat, brLon: bounds.brLon,
    })
    return reply
      .header('Content-Type', 'application/octet-stream')
      .header('X-Image-Width', imgWidth).header('X-Image-Height', imgHeight)
      .header('X-Color-Bit', color_bit).header('X-Encode-Format', encode_format)
      .header('X-Byte-Length', imageBytes.length)
      .header('X-TL-Lat', bounds.tlLat).header('X-TL-Lon', bounds.tlLon)
      .header('X-BR-Lat', bounds.brLat).header('X-BR-Lon', bounds.brLon)
      .send(Buffer.concat([header, imageBytes]))
  })

  // GET /search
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
    const userLat = lat ? +lat : null, userLon = lon ? +lon : null
    const features = rows
      .map(r => {
        const dist = userLat != null ? haversine(userLat, userLon, r.lat, r.lon) * 1000 : null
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

  // GET /reverse
  app.get('/reverse', async (req, reply) => {
    if (!gdb) return reply.code(503).send({ error: 'DB chưa load' })
    const { lat, lon, radius = '300' } = req.query
    if (!lat || !lon) return reply.code(400).send({ error: 'Cần lat và lon' })
    const latF = +lat, lonF = +lon
    const deg = Math.min(+radius || 300, 5000) / 1000 / 111
    const bbox = { lonMin: lonF - deg, lonMax: lonF + deg, latMin: latF - deg, latMax: latF + deg }
    const roads = gdb.prepare(`
      SELECT id, name, highway, coords FROM roads
      WHERE lon_min <= ? AND lon_max >= ? AND lat_min <= ? AND lat_max >= ? LIMIT 200
    `).all(bbox.lonMax, bbox.lonMin, bbox.latMax, bbox.latMin)
    let nearestRoad = null, nearestDist = Infinity
    function ptSegDist(px, py, ax, ay, bx, by) {
      const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy
      if (len2 === 0) return haversine(py, px, ay, ax)
      const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2))
      return haversine(py, px, ay + t * dy, ax + t * dx) * 1000
    }
    for (const road of roads) {
      const coords = road.coords.split('|').map(p => p.split(',').map(Number))
      for (let i = 0; i < coords.length - 1; i++) {
        const d = ptSegDist(lonF, latF, coords[i][0], coords[i][1], coords[i + 1][0], coords[i + 1][1])
        if (d < nearestDist) { nearestDist = d; nearestRoad = road }
      }
    }
    const pois = gdb.prepare(`
      SELECT name, name_vi, amenity, shop, tourism, place, lon, lat FROM places
      WHERE lon BETWEEN ? AND ? AND lat BETWEEN ? AND ? AND name IS NOT NULL
      AND (amenity IS NOT NULL OR shop IS NOT NULL OR tourism IS NOT NULL OR place IS NOT NULL) LIMIT 50
    `).all(bbox.lonMin, bbox.lonMax, bbox.latMin, bbox.latMax)
      .map(p => ({ ...p, dist: haversine(latF, lonF, p.lat, p.lon) * 1000 }))
      .sort((a, b) => a.dist - b.dist).slice(0, 5)
    const admin = gdb.prepare(`
      SELECT name, name_vi, admin_level FROM places
      WHERE lon BETWEEN ? AND ? AND lat BETWEEN ? AND ? AND admin_level IN (4,6,8) LIMIT 10
    `).all(lonF - 1.5, lonF + 1.5, latF - 1.5, latF + 1.5)
    const byLevel = {}
    for (const a of admin) if (!byLevel[a.admin_level]) byLevel[a.admin_level] = a.name_vi || a.name
    return {
      coordinates: { lat: latF, lon: lonF },
      address: {
        road: nearestRoad?.name ?? null, road_type: nearestRoad?.highway ?? null,
        distance_to_road_m: nearestRoad ? Math.round(nearestDist) : null,
        ward: byLevel[8] ?? null, district: byLevel[6] ?? null, province: byLevel[4] ?? null,
      },
      nearby_pois: pois.map(p => ({
        name: p.name_vi || p.name, type: p.amenity || p.shop || p.tourism || p.place,
        distance_m: Math.round(p.dist),
      })),
      admin_areas: admin.map(a => ({ name: a.name_vi || a.name, admin_level: a.admin_level })),
    }
  })

  // GET /route
  app.get('/route', async (req, reply) => {
    if (!gdb) return reply.code(503).send({ error: 'DB chưa load' })
    const { from_lat, from_lon, to_lat, to_lon, mode = 'driving' } = req.query
    if (!from_lat || !from_lon || !to_lat || !to_lon)
      return reply.code(400).send({ error: 'Cần: from_lat, from_lon, to_lat, to_lon' })
    const speeds = { driving: 50, walking: 5, cycling: 15 }
    if (!speeds[mode]) return reply.code(400).send({ error: 'mode: driving|walking|cycling' })
    const fLat = +from_lat, fLon = +from_lon, tLat = +to_lat, tLon = +to_lon
    const roadFilter = mode === 'walking'
      ? `AND highway IN ('footway','path','pedestrian','residential','service','tertiary','secondary','unclassified','steps')`
      : mode === 'cycling'
        ? `AND highway NOT IN ('motorway','motorway_link','trunk','trunk_link','footway','steps')`
        : `AND highway NOT IN ('footway','cycleway','path','steps','pedestrian')`

    const crowDistM = haversine(fLat, fLon, tLat, tLon) * 1000
    const marginDeg = Math.max(0.01, Math.min(0.08, crowDistM / 1000 / 111 + 0.01))
    const roads = gdb.prepare(`
      SELECT name, highway, coords FROM roads
      WHERE lon_min <= ? AND lon_max >= ? AND lat_min <= ? AND lat_max >= ?
      ${roadFilter} LIMIT 12000
    `).all(
      Math.max(fLon, tLon) + marginDeg,
      Math.min(fLon, tLon) - marginDeg,
      Math.max(fLat, tLat) + marginDeg,
      Math.min(fLat, tLat) - marginDeg,
    )

    const routePath = buildRouteGraph(roads, { lat: fLat, lon: fLon }, { lat: tLat, lon: tLon })
    const allCoords = routePath?.coordinates ?? [[fLon, fLat], [tLon, tLat]]
    const totalDist = routePath?.distanceM ?? Math.round(crowDistM)
    const durSec = totalDist / (speeds[mode] / 3.6)
    const fmt = s => s < 60 ? `${Math.round(s)} giây`
      : s < 3600 ? `${Math.round(s / 60)} phút`
        : `${Math.floor(s / 3600)} giờ ${Math.round((s % 3600) / 60)} phút`
    return {
      mode, distance_m: Math.round(totalDist), distance_km: (totalDist / 1000).toFixed(2),
      duration_seconds: Math.round(durSec), duration_text: fmt(durSec),
      from: { lat: fLat, lon: fLon }, to: { lat: tLat, lon: tLon },
      roads_nearby: routePath?.roadsNearby ?? [],
      note: routePath
        ? 'Routing bám theo mạng đường SQLite (ước tính, chưa tối ưu như OSRM/pgRouting).'
        : 'Không tìm được path qua mạng đường; tạm trả về đường thẳng dự phòng.',
      coordinates: allCoords,
      geojson: {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: allCoords },
          properties: { mode, estimated: true },
        }],
      },
    }
  })

  // GET /health
  console.log('DEBUG: Registering /health route')
  app.get('/health', async () => {
    let dbStats = null
    if (gdb) {
      try {
        dbStats = {
          places: gdb.prepare('SELECT COUNT(*) AS n FROM places').get().n,
          roads: gdb.prepare('SELECT COUNT(*) AS n FROM roads').get().n,
        }
      } catch {}
    }
    const PORT = process.env.PORT || 3000
    return {
      status: 'ok', tiles: !!getTile, database: !!gdb, db_stats: dbStats,
      tile_cache_size: tileCache.size, port: PORT, renderer: 'maplibre-gl-native',
      endpoints: {
        tiles: 'GET /tiles/:z/:x/:y', tiles_json: 'GET /tiles.json',
        map_png: 'GET /map/png?lat=&lon=&width=&height=&zoom=',
        map_esp32_get: 'GET /map/esp32?lat=&lon=&w=&h=&zoom=&cb=16&ef=0',
        map_esp32_post: 'POST /map/esp32 (JSON body)',
        map_esp32_corners_post: 'POST /map/esp32/corners (JSON body)',
        search: 'GET /search?q=&lat=&lon=&limit=',
        reverse: 'GET /reverse?lat=&lon=&radius=',
        route: 'GET /route?from_lat=&from_lon=&to_lat=&to_lon=&mode=driving',
      },
    }
  })
}
