/**
 * Configuration
 */
import { existsSync, readFileSync } from 'fs'

// ── Load .env ─────────────────────────────────────────────
if (existsSync('.env')) {
  readFileSync('.env', 'utf8').split('\n')
    .filter(l => l && !l.startsWith('#'))
    .forEach(l => {
      const [k, ...v] = l.split('=')
      if (k) process.env[k.trim()] = v.join('=').trim()
    })
}

const config = {
  PORT: process.env.PORT || '3000',
  MBTILES_PATH: process.env.MBTILES_PATH || './data/vietnam-shortbread-1.0.mbtiles',
  GEOCODING_DB: process.env.GEOCODING_DB || './data/geocoding.db',
}

export default config
