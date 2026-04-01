/**
 * Tải dữ liệu Vietnam từ Geofabrik
 * Chạy: node scripts/download.js
 */
import { createWriteStream, existsSync, mkdirSync, statSync, renameSync } from 'fs'
import { get } from 'https'

mkdirSync('./data', { recursive: true })

const files = [
  {
    url: 'https://download.geofabrik.de/asia/vietnam-shortbread-1.0.mbtiles',
    dest: './data/vietnam-shortbread-1.0.mbtiles',
    desc: 'MBTiles (vector tiles)',
  },
  {
    url: 'https://download.geofabrik.de/asia/vietnam-latest.osm.pbf',
    dest: './data/vietnam-latest.osm.pbf',
    desc: 'OSM PBF (geocoding data)',
  },
]

function download(url, dest, desc) {
  return new Promise((resolve, reject) => {
    if (existsSync(dest)) {
      const size = (statSync(dest).size / 1024 / 1024).toFixed(0)
      console.log(`[skip] ${desc} — da ton tai (${size}MB)`)
      return resolve()
    }

    console.log(`[down] ${desc}`)
    const tmp = dest + '.tmp'
    const file = createWriteStream(tmp)
    let downloaded = 0, total = 0

    function request(reqUrl) {
      get(reqUrl, res => {
        if (res.statusCode === 301 || res.statusCode === 302) {
          return request(res.headers.location)
        }
        if (res.statusCode !== 200) {
          return reject(new Error(`HTTP ${res.statusCode} — ${reqUrl}`))
        }
        total = parseInt(res.headers['content-length'] || '0')

        res.on('data', chunk => {
          downloaded += chunk.length
          file.write(chunk)
          if (total > 0) {
            const pct = ((downloaded / total) * 100).toFixed(1)
            const mb  = (downloaded / 1024 / 1024).toFixed(0)
            const tot = (total / 1024 / 1024).toFixed(0)
            process.stdout.write(`\r  ${mb}MB / ${tot}MB (${pct}%)   `)
          }
        })

        res.on('end', () => {
          file.end(() => {
            renameSync(tmp, dest)
            console.log(`\n  Xong: ${dest}`)
            resolve()
          })
        })

        res.on('error', reject)
      }).on('error', reject)
    }

    request(url)
  })
}

for (const f of files) {
  await download(f.url, f.dest, f.desc)
}

console.log('\nTat ca files da tai xong!')
console.log('Chay tiep: node scripts/import.js')
