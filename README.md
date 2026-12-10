# 🎱 Billiard Club Pro — Hệ Thống Quản Lý Câu Lạc Bộ Billiards

<div align="center">

![Node.js](https://img.shields.io/badge/Node.js-Express-339933?style=for-the-badge&logo=node.js&logoColor=white)
![MySQL](https://img.shields.io/badge/MySQL-8.0-4479A1?style=for-the-badge&logo=mysql&logoColor=white)
![Socket.IO](https://img.shields.io/badge/Socket.IO-Realtime-010101?style=for-the-badge&logo=socket.io&logoColor=white)
![Bootstrap](https://img.shields.io/badge/Bootstrap-5.3-7952B3?style=for-the-badge&logo=bootstrap&logoColor=white)

**Hệ thống quản lý quán billiards theo thời gian thực: quản lý bàn chơi, gọi món, kho nguyên liệu, thành viên (membership), QR order tại bàn và báo cáo doanh thu.**

</div>

---

## 🛠️ Công nghệ sử dụng

| Công nghệ | Vai trò |
| :--- | :--- |
| **Node.js + Express** | Backend REST API & phục vụ Frontend tĩnh cùng port |
| **MySQL 8 (Laragon) + `mysql2`** | Cơ sở dữ liệu & Connection Pool (Prepared Statements `?`) |
| **JWT (`jsonwebtoken`) + `bcryptjs`** | Xác thực đăng nhập, mã hóa mật khẩu & phân quyền `admin` / `staff` |
| **Socket.IO** | Đồng bộ trạng thái bàn, order và thanh toán theo thời gian thực |
| **Multer** | Upload ảnh món ăn & import file CSV bàn / nguyên liệu |
| **HTML / CSS / JavaScript / Bootstrap 5** | Giao diện quản trị responsive & trang gọi món QR trên điện thoại |

---

## 📁 Cấu trúc thư mục

```text
QuanLyBilliards/
├── BidaNode/
│   ├── config/
│   │   └── db.js                 # Cấu hình MySQL2 Connection Pool (UTF-8)
│   ├── controllers/              # Xử lý logic nghiệp vụ (Auth, Tables, Sessions, Orders, Payments...)
│   ├── middlewares/
│   │   └── auth.js               # Middleware verifyToken (JWT) & requireRole
│   ├── public/                   # Giao diện Frontend (HTML/CSS/JS/images)
│   ├── routes/
│   │   └── index.js              # Khai báo toàn bộ API endpoints (/api/*)
│   ├── services/                 # PricingService, InventoryService, RealtimeService
│   ├── .env                      # Biến môi trường thực tế (không commit)
│   ├── .env.example              # Mẫu cấu hình biến môi trường
│   ├── package.json              # Danh sách thư viện & scripts
│   └── server.js                 # Điểm khởi chạy Express + Socket.IO + Static Frontend
├── schema.sql                    # Script tạo database & toàn bộ bảng MySQL
├── seed.sql                      # Dữ liệu mẫu (tài khoản admin, menu, kho)
├── 100_nguyen_lieu.csv           # File CSV mẫu để test import kho
├── run.bat                       # Script chạy nhanh ứng dụng trên Windows
└── README.md
```

---

## 🚀 Hướng dẫn cài đặt & chạy Local

### 1. Yêu cầu môi trường
- **Node.js** phiên bản `18+` (kiểm tra bằng `node -v`)
- **Laragon** (hoặc MySQL Server 8.0)

### 2. Cài đặt thư viện Node.js
Mở terminal tại thư mục dự án và chạy:

```powershell
cd BidaNode
npm install
```

### 3. Import Database MySQL trên Laragon
1. Mở **Laragon** và bấm **Start All** (đảm bảo **MySQL** đang chạy ở cổng `3306`).
2. Mở **HeidiSQL** (bấm nút `Database` trên Laragon) hoặc chạy bằng Terminal của Laragon:
   - Import file `schema.sql` để tự tạo database `billiard_club` và toàn bộ bảng.
   - Import tiếp file `seed.sql` để nạp dữ liệu mẫu (tài khoản `admin`, danh mục, menu và kho).

Hoặc chạy nhanh bằng dòng lệnh (trong Terminal Laragon):
```powershell
mysql -u root --default-character-set=utf8mb4 < schema.sql
mysql -u root --default-character-set=utf8mb4 < seed.sql
```

### 4. Cấu hình file `.env`
Tạo (hoặc kiểm tra) file `BidaNode/.env` dựa trên `BidaNode/.env.example`:

```env
PORT=5289
NODE_ENV=development

DB_HOST=127.0.0.1
DB_PORT=3306
DB_NAME=billiard_club
DB_USER=root
DB_PASSWORD=
DB_CONNECTION_LIMIT=10

JWT_SECRET=billiard_club_secret_key_2024_node_express_32bytes
JWT_EXPIRES_IN=24h

FRONTEND_DIR=./public
CORS_ORIGIN=*
```

### 5. Khởi chạy Server Local
- **Cách 1 (Chạy nhanh bằng script):** bấm đúp hoặc chạy `.\run.bat` ở thư mục gốc.
- **Cách 2 (Chạy bằng npm):**
  ```powershell
  cd BidaNode
  npm start
  # Hoặc chế độ tự reload khi sửa code:
  npm run dev
  ```

Truy cập ứng dụng tại:
- Trang quản trị: `http://localhost:5289`
- Trang QR Order tại bàn (ví dụ bàn số 1): `http://localhost:5289/table/1`

---

## 🌐 Mở Cloudflare Tunnel để Demo Online

Để giảng viên hoặc điện thoại ngoài mạng LAN truy cập trực tiếp vào server đang chạy trên máy:

1. Cài đặt `cloudflared` (nếu chưa có):
   ```powershell
   winget install Cloudflare.cloudflared
   ```
2. Đảm bảo server Node.js đang chạy tại cổng `5289`.
3. Mở thêm một cửa sổ terminal mới và chạy:
   ```powershell
   cloudflared tunnel --url http://localhost:5289
   ```
4. Cloudflare sẽ sinh một đường link HTTPS công khai dạng `https://xxxx.trycloudflare.com`. Gửi link này để demo trực tiếp (hỗ trợ cả WebSocket / Socket.IO realtime và QR Order trên điện thoại).
