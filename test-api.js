#!/usr/bin/env node

/**
 * Vietnam Map Server API Tests
 * Chạy: node test-api.js
 */

import fetch from 'node-fetch'
import { writeFileSync, existsSync } from 'fs'
import { resolve } from 'path'

const BASE_URL = 'http://localhost:3000'
const TEST_LAT = 10.7769
const TEST_LON = 106.7009
const TEST_ZOOM = 15

// ── Utility functions ─────────────────────────────────────
function log(message, type = 'info') {
  const timestamp = new Date().toISOString().slice(11, 19)
  const colors = {
    info: '\x1b[36m',
    success: '\x1b[32m',
    error: '\x1b[31m',
    warning: '\x1b[33m',
    reset: '\x1b[0m'
  }
  console.log(`${colors[type]}[${timestamp}] ${message}${colors.reset}`)
}

async function testEndpoint(name, url, options = {}) {
  try {
    log(`Testing ${name}: ${url}`)
    const start = Date.now()
    const response = await fetch(url, options)
    const duration = Date.now() - start

    if (response.ok) {
      log(`✓ ${name} - ${response.status} (${duration}ms)`, 'success')
      return { success: true, response, duration }
    } else {
      const errorText = await response.text()
      log(`✗ ${name} - ${response.status} (${duration}ms): ${errorText}`, 'error')
      return { success: false, response, error: errorText, duration }
    }
  } catch (error) {
    log(`✗ ${name} - Error: ${error.message}`, 'error')
    return { success: false, error: error.message }
  }
}

// ── Test functions ───────────────────────────────────────
async function testHealth() {
  return await testEndpoint('Health Check', `${BASE_URL}/health`)
}

async function testTiles() {
  // Test tile endpoint
  const result = await testEndpoint('Vector Tile', `${BASE_URL}/tiles/${TEST_ZOOM}/16806/10799`)
  if (result.success) {
    const buffer = await result.response.arrayBuffer()
    log(`  Tile size: ${buffer.byteLength} bytes`)
  }
  return result
}

async function testTileJSON() {
  const result = await testEndpoint('TileJSON', `${BASE_URL}/tiles.json`)
  if (result.success) {
    const data = await result.response.json()
    log(`  Name: ${data.name}, Max zoom: ${data.maxzoom}`)
  }
  return result
}

async function testPNG() {
  const result = await testEndpoint('PNG Render', `${BASE_URL}/map/png?lat=${TEST_LAT}&lon=${TEST_LON}&width=320&height=240&zoom=${TEST_ZOOM}`)
  if (result.success) {
    const buffer = await result.response.arrayBuffer()
    log(`  PNG size: ${buffer.byteLength} bytes`)

    // Save test PNG
    writeFileSync('test-result.png', Buffer.from(buffer))
    log('  Saved as test-result.png', 'success')
  }
  return result
}

async function testESP32() {
  // Test ESP32 GET endpoint
  const result = await testEndpoint('ESP32 GET', `${BASE_URL}/map/esp32?lat=${TEST_LAT}&lon=${TEST_LON}&width=320&height=240&zoom=${TEST_ZOOM}`)
  if (result.success) {
    const buffer = await result.response.arrayBuffer()
    log(`  ESP32 data size: ${buffer.byteLength} bytes`)
  }
  return result
}

async function testESP32Post() {
  // Test ESP32 POST endpoint with JSON payload
  const payload = {
    lat: TEST_LAT,
    lon: TEST_LON,
    width: 320,
    height: 240,
    zoom: TEST_ZOOM,
    format: 'rgb565'
  }

  const result = await testEndpoint('ESP32 POST', `${BASE_URL}/map/esp32`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  })

  if (result.success) {
    const buffer = await result.response.arrayBuffer()
    log(`  ESP32 POST data size: ${buffer.byteLength} bytes`)
  }
  return result
}

async function testSearch() {
  const queries = ['ho chi minh', 'ha noi', 'da nang']
  const results = []

  for (const query of queries) {
    const result = await testEndpoint(`Search "${query}"`, `${BASE_URL}/search?q=${encodeURIComponent(query)}&limit=3&lat=${TEST_LAT}&lon=${TEST_LON}`)
    if (result.success) {
      const data = await result.response.json()
      log(`  Found ${data.features?.length || 0} results`)
    }
    results.push(result)
  }

  return results
}

async function testReverseGeocode() {
  const result = await testEndpoint('Reverse Geocode', `${BASE_URL}/reverse?lat=${TEST_LAT}&lon=${TEST_LON}`)
  if (result.success) {
    const data = await result.response.json()
    log(`  Address: ${data.display_name || 'N/A'}`)
  }
  return result
}

async function testRouting() {
  // Test routing from Ho Chi Minh City center to nearby location
  const fromLat = TEST_LAT
  const fromLon = TEST_LON
  const toLat = TEST_LAT + 0.01  // ~1km north
  const toLon = TEST_LON + 0.01  // ~1km east

  const result = await testEndpoint('Routing', `${BASE_URL}/route?from_lat=${fromLat}&from_lon=${fromLon}&to_lat=${toLat}&to_lon=${toLon}&mode=driving`)
  if (result.success) {
    const data = await result.response.json()
    if (data.error) {
      log(`  Route error: ${data.error}`, 'warning')
    } else {
      log(`  Distance: ${data.distance_km}km, Duration: ${data.duration_text}`)
    }
  }
  return result
}

// ── Main test runner ─────────────────────────────────────
async function runTests() {
  console.log('🚀 Vietnam Map Server API Tests')
  console.log('=' .repeat(50))

  // Check if server is running
  try {
    await fetch(`${BASE_URL}/health`)
  } catch (error) {
    log('❌ Server is not running! Start with: node server.js', 'error')
    process.exit(1)
  }

  const results = {
    total: 0,
    passed: 0,
    failed: 0
  }

  function updateResults(testResults) {
    if (Array.isArray(testResults)) {
      testResults.forEach(r => {
        results.total++
        if (r.success) results.passed++
        else results.failed++
      })
    } else {
      results.total++
      if (testResults.success) results.passed++
      else results.failed++
    }
  }

  // Run all tests
  log('Testing core endpoints...', 'info')
  updateResults(await testHealth())
  updateResults(await testTiles())
  updateResults(await testTileJSON())

  log('Testing rendering endpoints...', 'info')
  updateResults(await testPNG())
  updateResults(await testESP32())
  updateResults(await testESP32Post())

  log('Testing geocoding endpoints...', 'info')
  updateResults(await testSearch())
  updateResults(await testReverseGeocode())

  log('Testing routing endpoint...', 'info')
  updateResults(await testRouting())

  // Summary
  console.log('\n' + '=' .repeat(50))
  log(`Test Results: ${results.passed}/${results.total} passed`, results.failed > 0 ? 'warning' : 'success')

  if (results.failed > 0) {
    log(`❌ ${results.failed} tests failed`, 'error')
    process.exit(1)
  } else {
    log('✅ All tests passed!', 'success')
  }
}

// Run tests if called directly
if (import.meta.url === `file://${process.argv[1]}`) {
  runTests().catch(error => {
    log(`Test runner error: ${error.message}`, 'error')
    process.exit(1)
  })
}

export { runTests, testHealth, testTiles, testTileJSON, testPNG, testESP32, testESP32Post, testSearch, testReverseGeocode, testRouting }