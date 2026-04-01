/**
 * Test API rendering
 */
import fetch from 'node-fetch'

const BASE_URL = 'http://localhost:3000'

async function loadRouteCoords(startLat, startLon, endLat, endLon) {
  const url = `${BASE_URL}/route?from_lat=${startLat}&from_lon=${startLon}&to_lat=${endLat}&to_lon=${endLon}&mode=driving`
  const response = await fetch(url)

  if (!response.ok) return [[startLon, startLat], [endLon, endLat]]

  const data = await response.json()
  return Array.isArray(data.coordinates) && data.coordinates.length > 1
    ? data.coordinates
    : [[startLon, startLat], [endLon, endLat]]
}

async function testEsp32Api() {
  console.log('Testing ESP32 API rendering...')

  const startLat = 21.0285
  const startLon = 105.8542
  const endLat = 21.0385
  const endLon = 105.8642
  const routeCoords = await loadRouteCoords(startLat, startLon, endLat, endLon)

  // Test center-based rendering
  const centerRequest = {
    lat: 21.0285,
    lon: 105.8542,
    width: 320,
    height: 240,
    zoom: 15,
    color_bit: 16,
    encode_format: 0,
    route: routeCoords,
    show_markers: true,
    start_lat: startLat,
    start_lon: startLon,
    end_lat: endLat,
    end_lon: endLon
  }

  try {
    console.log('Testing /map/esp32...')
    const response = await fetch(`${BASE_URL}/map/esp32`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(centerRequest)
    })

    if (response.ok) {
      const buffer = await response.arrayBuffer()
      console.log(`✅ Center rendering: ${buffer.byteLength} bytes`)
      console.log(`Headers: ${JSON.stringify(Object.fromEntries(response.headers), null, 2)}`)
    } else {
      console.log(`❌ Center rendering failed: ${response.status}`)
    }
  } catch (e) {
    console.log(`❌ Center rendering error: ${e.message}`)
  }

  // Test corners-based rendering
  const cornersRequest = {
    top_left_lat: 21.05,
    top_left_lon: 105.85,
    bottom_right_lat: 21.02,
    bottom_right_lon: 105.87,
    width: 320,
    height: 240,
    zoom: 15,
    color_bit: 16,
    encode_format: 0,
    route: routeCoords
  }

  try {
    console.log('Testing /map/esp32/corners...')
    const response = await fetch(`${BASE_URL}/map/esp32/corners`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cornersRequest)
    })

    if (response.ok) {
      const buffer = await response.arrayBuffer()
      console.log(`✅ Corners rendering: ${buffer.byteLength} bytes`)
      console.log(`Headers: ${JSON.stringify(Object.fromEntries(response.headers), null, 2)}`)
    } else {
      console.log(`❌ Corners rendering failed: ${response.status}`)
    }
  } catch (e) {
    console.log(`❌ Corners rendering error: ${e.message}`)
  }
}

// Run test
testEsp32Api().catch(console.error)