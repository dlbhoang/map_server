/**
 * Database initialization
 */
import MBTiles from '@mapbox/mbtiles'
import Database from 'better-sqlite3'
import { promisify } from 'util'
import { existsSync } from 'fs'
import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'
import config from './config.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

export const databases = {
  getTile: null,
  getInfo: null,
  gdb: null,
}

export async function initDatabases() {
  // ── MBTiles ───────────────────────────────────────────────
  const mbtilesPath = resolve(__dirname, config.MBTILES_PATH)
  if (existsSync(mbtilesPath)) {
    const mb = await new Promise((res, rej) =>
      new MBTiles(`${mbtilesPath}?mode=ro`, (err, db) => err ? rej(err) : res(db))
    )
    databases.getTile = promisify(mb.getTile.bind(mb))
    databases.getInfo = promisify(mb.getInfo.bind(mb))
    console.log('✓ MBTiles:', mbtilesPath)
  } else {
    console.warn('⚠  MBTiles không tìm thấy')
  }

  // ── SQLite geocoding ──────────────────────────────────────
  const dbPath = resolve(__dirname, config.GEOCODING_DB)
  if (existsSync(dbPath)) {
    databases.gdb = new Database(dbPath, { readonly: true })
    databases.gdb.pragma('cache_size = -32000')
    databases.gdb.pragma('temp_store = MEMORY')
    console.log('✓ Geocoding DB:', dbPath)
  } else {
    console.warn('⚠  Geocoding DB không tìm thấy')
  }
}
