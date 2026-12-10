# Hướng dẫn Triển khai Production lên Tên miền thật (VPS Ubuntu + Nginx + SSL Let's Encrypt + PM2)

## Bước 1: Chuẩn bị Database MySQL theo nguyên tắc Least Privilege
Không dùng tài khoản `root` cho ứng dụng web. Tạo user riêng chỉ có quyền trên DB `billiard_club`:
```sql
CREATE DATABASE IF NOT EXISTS billiard_club CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'bida_app_user'@'127.0.0.1' IDENTIFIED BY 'MatKhauDBManh@2026!';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON billiard_club.* TO 'bida_app_user'@'127.0.0.1';
FLUSH PRIVILEGES;
```

## Bước 2: Cấu hình biến môi trường Production
```bash
cd QuanLyBilliards/BidaNode
cp .env.production.example .env
# Sinh JWT_SECRET mạnh 96 ký tự hex:
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
# Mở .env điền JWT_SECRET, CORS_ORIGIN=https://bida.yourdomain.com và mật khẩu DB
npm ci --omit=dev
```

## Bước 3: Chạy ứng dụng bằng PM2
```bash
npm install -g pm2
cd ../deploy
pm2 start ecosystem.config.js --env production
pm2 save
pm2 startup
```

## Bước 4: Cấu hình Nginx + Chứng chỉ SSL thật (Let's Encrypt)
1. Trỏ bản ghi DNS `A` của `bida.yourdomain.com` về IP công khai của VPS.
2. Cài Nginx & Certbot:
   ```bash
   sudo apt update && sudo apt install -y nginx certbot python3-certbot-nginx
   ```
3. Copy file `deploy/nginx.conf` vào `/etc/nginx/sites-available/bida-node`, sửa `bida.yourdomain.com` thành tên miền thật, rồi cấp chứng chỉ SSL:
   ```bash
   sudo certbot --nginx -d bida.yourdomain.com
   sudo ln -s /etc/nginx/sites-available/bida-node /etc/nginx/sites-enabled/
   sudo nginx -t && sudo systemctl reload nginx
   ```
4. Certbot tự động gia hạn chứng chỉ SSL mỗi 90 ngày (kiểm tra bằng `sudo certbot renew --dry-run`).

## Bước 5: Cấu hình Tường lửa VPS (UFW)
Chỉ mở 3 cổng duy nhất (`22`, `80`, `443`), đóng tuyệt đối cổng MySQL (`3306`) và cổng nội bộ Node (`5289`) từ bên ngoài:
```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
```

## Bước 6: Kiểm tra hậu triển khai
- Mở `https://bida.yourdomain.com` → kiểm tra ổ khóa SSL hợp lệ và header `Content-Security-Policy`, `Strict-Transport-Security`.
- Đăng nhập Admin → vào **Cài đặt → An ninh & Giám sát Hệ thống**:
  - Đổi mật khẩu Admin mạnh (≥12 ký tự) & kích hoạt **2FA (Google Authenticator)**.
  - Bật **Lịch sao lưu tự động định kỳ** (mỗi 24 giờ).
  - Kiểm tra **Điểm Tự Đánh Giá Bảo Mật** đạt 100/100 và `npm audit` = 0 CVE.
