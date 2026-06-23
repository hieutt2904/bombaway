# 💣 Bombaway

Game pixel kiểu **Bomberman**, 2–8 người chơi qua trình duyệt trên cùng mạng WiFi/LAN.

## Cách chạy

```bash
cd /var/www/html/bombaway
npm install        # chỉ cần lần đầu
npm start          # khởi động server
```

Server in ra link. Các máy khác **cùng WiFi** mở trình duyệt vào:

```
http://192.168.1.139:3000
```

(thay `192.168.1.139` bằng IP máy đang chạy server — chạy `hostname -I` để xem)

## Cách chơi

1. Mỗi người mở link, nhập tên, bấm **VÀO PHÒNG**.
2. Khi có ≥ 2 người, bất kỳ ai bấm **BẮT ĐẦU** là cả phòng vào trận.
3. Đặt bom phá tường gạch và hạ đối thủ. **Sống sót cuối cùng thì thắng.**
4. Hết ván, bấm **CHƠI LẠI**.

### Điều khiển
- **Máy tính:** `WASD` hoặc phím mũi tên để di chuyển, `Space` / `Enter` đặt bom.
- **Điện thoại:** dùng D-pad và nút 💣 cảm ứng.

### Power-up (rơi ra khi phá tường gạch)
- 💣 **bomb** — đặt được nhiều bom hơn
- 🔥 **fire** — tăng tầm nổ
- 👟 **speed** — chạy nhanh hơn

## Kiến trúc
- `server.js` — server authoritative (Node + `ws`): giữ toàn bộ trạng thái, chạy 30 tick/giây, xử lý va chạm/bom/nổ/thắng-thua rồi broadcast.
- `public/index.html` — client: vẽ pixel bằng Canvas, gửi input, không chứa logic game (chống gian lận, không lệch trạng thái).

## Tinh chỉnh nhanh (trong `server.js`)
- `COLS`, `ROWS` — kích thước map
- `BOMB_FUSE` — thời gian bom nổ
- `BLOCK_FILL` — mật độ tường gạch
- `POWERUP_CHANCE` — tỉ lệ rơi power-up
- `PLAYER_SPEED` — tốc độ chạy
