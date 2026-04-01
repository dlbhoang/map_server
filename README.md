# Vietnam Map Server — SQLite

Không cần PostgreSQL, không cần Docker. Chạy thuần Node.js + SQLite.

## Cài lần đầu (Mac)

```bash
# 1. Cài osmium-tool (để parse file PBF)
brew install osmium-tool

# 2. Cài Node packages
npm install

# 3. Tải dữ liệu Vietnam (~600MB)
node scripts/download.js

# 4. Import PBF → SQLite (~5-15 phút)
node scripts/import.js

# 5. Chạy server
npm start
# Mở: http://localhost:3000
```

## API

| Endpoint | Mô tả |
|---|---|
| `GET /tiles/{z}/{x}/{y}` | Vector tiles |
| `GET /tiles.json` | TileJSON metadata |
| `GET /search?q=Quận 1&lat=10.77&lon=106.7` | Tìm địa chỉ |
| `GET /reverse?lat=10.77&lon=106.70` | Tọa độ → địa chỉ |
| `GET /route?from_lat=&from_lon=&to_lat=&to_lon=&mode=driving` | Chỉ đường (ước tính) |
| `GET /health` | Trạng thái |

## Lưu ý routing

Routing trong bản SQLite này dùng khoảng cách đường thẳng (Haversine) — không phải
đường đi thực trên bản đồ. Để routing chính xác theo đường phố, cần OSRM hoặc pgRouting.

## Cấu trúc

```
mapserver-sqlite/
├── server.js          ← Toàn bộ server trong 1 file
├── package.json
├── .env
├── public/
│   └── index.html
├── scripts/
│   ├── download.js    ← Tải .pbf và .mbtiles
│   └── import.js      ← Parse PBF → SQLite
└── data/              ← Chứa .pbf, .mbtiles, geocoding.db
```

## Flutter API Integration

Server này cung cấp API để render bản đồ trực tiếp cho ESP32 và Flutter apps, thay thế việc render local trong Flutter.

### ESP32 Rendering API

#### POST /map/esp32
Render bản đồ theo center point và trả về binary data format ESP32.

**Request Body:**
```json
{
  "lat": 21.0285,
  "lon": 105.8542,
  "width": 320,
  "height": 240,
  "zoom": 15,
  "color_bit": 16,
  "encode_format": 0,
  "route": [[105.8542, 21.0285], [105.8642, 21.0385]],
  "show_markers": true,
  "start_lat": 21.0285,
  "start_lon": 105.8542,
  "end_lat": 21.0385,
  "end_lon": 105.8642
}
```

#### POST /map/esp32/corners
Render bản đồ theo 4 góc (bounding box).

**Request Body:**
```json
{
  "top_left_lat": 21.05,
  "top_left_lon": 105.85,
  "bottom_right_lat": 21.02,
  "bottom_right_lon": 105.87,
  "width": 320,
  "height": 240,
  "zoom": 15,
  "color_bit": 16,
  "encode_format": 0,
  "route": [[105.8542, 21.0285], [105.8642, 21.0385]]
}
```

### Sử dụng trong Flutter

```dart
final mapService = MapServiceForCom();

// Enable API rendering (default: true)
mapService.setUseApiRendering(true);

// Render map - tự động gọi API
final image = await mapService.renderMap(
  width: 320,
  height: 240,
  colorBit: 16,
  centerLat: 21.0285,
  centerLon: 105.8542,
);

// Hoặc render theo corners
final image = await mapService.renderMapByCorners(
  topLeftLat: 21.05,
  topLeftLon: 105.85,
  bottomRightLat: 21.02,
  bottomRightLon: 105.87,
  width: 320,
  height: 240,
  colorBit: 16,
);
```

### ESP32 Data Format

Response là binary data với format:
- Header 22 bytes (little endian): width, height, color_bit, coordinates
- Image data: RGB565/RGB332 bytes

Nếu API không khả dụng, code tự động fallback về local rendering.
