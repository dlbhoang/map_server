# Vietnam Map Server - API Tests

Script test đầy đủ cho tất cả endpoints của Vietnam Map Server.

## Cách chạy

```bash
# Đảm bảo server đang chạy
npm start

# Chạy tests trong terminal khác
npm test
# hoặc
node test-api.js
```

## Các test được thực hiện

### ✅ Core Endpoints
- **Health Check** - Kiểm tra trạng thái server
- **Vector Tiles** - Lấy tile vector PBF
- **TileJSON** - Metadata của tile service

### ✅ Rendering Endpoints
- **PNG Render** - Tạo bản đồ PNG (lưu file `test-result.png`)
- **ESP32 GET** - Dữ liệu cho ESP32 qua GET
- **ESP32 POST** - Dữ liệu cho ESP32 qua POST với JSON payload

### ✅ Geocoding Endpoints
- **Search** - Tìm kiếm địa điểm (test với "ho chi minh", "ha noi", "da nang")
- **Reverse Geocode** - Chuyển tọa độ thành địa chỉ

### ✅ Routing Endpoint
- **Route** - Tính đường đi giữa 2 điểm

## Kết quả mẫu

```
🚀 Vietnam Map Server API Tests
==================================================
[06:56:50] Testing core endpoints...
[06:56:50] ✓ Health Check - 200 (2ms)
[06:56:50] ✓ Vector Tile - 204 (3ms)
[06:56:50] ✓ PNG Render - 200 (50ms)
[06:56:50] ✓ ESP32 GET - 200 (52ms)
[06:56:50] ✓ Search "ho chi minh" - 200 (10ms)
[06:56:50] ✓ Reverse Geocode - 200 (428ms)
[06:56:50] ✓ Routing - 200 (386ms)
==================================================
[06:56:51] ✅ All tests passed!
```

## Sử dụng trong code

```javascript
import { runTests, testHealth, testPNG } from './test-api.js'

// Chạy tất cả tests
await runTests()

// Chạy test riêng lẻ
const healthResult = await testHealth()
const pngResult = await testPNG()
```