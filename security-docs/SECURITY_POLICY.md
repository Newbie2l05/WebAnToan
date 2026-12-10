# Chính Sách Bảo Mật & Quy Trình Ứng Phó Sự Cố — Hệ Thống 99 Billiard Club (BidaNode)

## 1. Kiến trúc Bảo mật đã triển khai trong ứng dụng
1. **Mã hóa đường truyền (HTTPS/TLS & HSTS):**
   - Server tự động sinh chứng chỉ SSL/TLS (`certs/server.cert`, `certs/server.key`) chạy trên cổng `5443` (`https://localhost:5443`).
   - Cổng HTTP (`5289`) tự động chuyển hướng `301` sang HTTPS và bật header `Strict-Transport-Security` (HSTS) cùng các Security Headers (`Helmet`).
2. **Tường lửa ứng dụng web (WAF) & Hệ thống IDS/IPS:**
   - Phát hiện và ngăn chặn theo chữ ký (Signature-based): **SQL Injection**, **XSS**, **Quét file nhạy cảm (`/.env`, `/.git`, Path Traversal)**.
   - Hỗ trợ chuyển đổi trực tiếp trên giao diện Admin giữa **IDS** (chỉ ghi log & cảnh báo realtime) và **IPS** (chủ động chặn HTTP 403 + tự động khóa IP nếu vi phạm ≥ 5 lần / 10 phút).
3. **Chống Brute-Force & DDoS:**
   - Giới hạn tần suất (`express-rate-limit`) cho toàn cục API, `/api/login` và API gọi món QR công khai.
   - Tự động khóa tạm tài khoản 10 phút khi đăng nhập sai 5 lần liên tiếp (ở chế độ IPS).
4. **Bảo vệ tài khoản Quản trị & Phân quyền (RBAC - Least Privilege):**
   - Bắt buộc mật khẩu mạnh (≥ 12 ký tự, chữ hoa, chữ thường, số, ký tự đặc biệt; không tái sử dụng mật khẩu cũ).
   - Hỗ trợ xác thực 2 lớp **2FA (TOTP - RFC 6238)** tương thích Google Authenticator / Authy.
   - Middleware `verifyToken` kiểm tra trạng thái `active = 1` trực tiếp trong MySQL để vô hiệu hóa ngay phiên đăng nhập khi khóa tài khoản.
   - Upload ảnh kiểm tra **Magic Bytes** thực tế chống giả mạo file.
5. **Giám sát Log & Kiểm toán (Audit / SIEM Mini):**
   - Ghi Access Log chuẩn Apache tại `BidaNode/logs/access.log` và Security Log tại `BidaNode/logs/security.log`.
   - Lưu bảng `security_logs`, `audit_logs`, `blocked_ips` trong MySQL và cảnh báo realtime qua Socket.IO.
6. **Sao lưu & Phục hồi dữ liệu (Backup & Restore):**
   - Sao lưu toàn bộ dữ liệu nghiệp vụ ra JSON kèm chữ ký băm **SHA-256** (`BidaNode/backups/`).
   - Trước khi phục hồi, hệ thống tự kiểm tra SHA-256 để phát hiện file sao lưu bị chỉnh sửa trái phép.

---

## 2. Quy trình Ứng phó Sự cố Bảo mật (6 bước)
1. **Phát hiện ban đầu:** Hệ thống IDS/IPS gửi cảnh báo realtime trên tab *An ninh & Giám sát* hoặc phát hiện bất thường trong `logs/security.log`, `logs/access.log`.
2. **Đánh giá tác động:** Kiểm tra `security_logs` và `audit_logs` để xác định IP nguồn, tài khoản bị nhắm tới, loại tấn công (Brute-Force, SQLi, XSS...) và phạm vi dữ liệu bị ảnh hưởng.
3. **Cách ly hệ thống:** Chuyển WAF sang chế độ **IPS**, thêm IP tấn công vào **IP Blacklist**, vô hiệu hóa tài khoản nhân viên nghi bị lộ (`active = 0`) và đổi mật khẩu Admin + bật 2FA.
4. **Thu thập bằng chứng:** Sao lưu ngay các file `logs/access.log`, `logs/security.log` và xuất bảng `audit_logs` để phân tích nguyên nhân gốc rễ.
5. **Khôi phục dữ liệu:** Sử dụng chức năng **Phục hồi (Restore)** từ bản sao lưu sạch gần nhất đã xác thực toàn vẹn **SHA-256**.
6. **Báo cáo & Rút kinh nghiệm:** Ghi nhận báo cáo sự cố, cập nhật quy tắc WAF/Snort/iptables và kiểm tra cập nhật thư viện bằng `npm audit`.

---

## 3. Kịch bản Demo nhanh (5 phút) trước Giảng viên
1. **Demo HTTPS & Security Headers:** Truy cập `http://localhost:5289` → tự động chuyển hướng sang `https://localhost:5443`. Mở DevTools → Network kiểm tra header `Strict-Transport-Security`, `X-Content-Type-Options`, `X-Frame-Options` và không còn `X-Powered-By`.
2. **Demo IDS vs IPS:** Vào **Cài đặt → An ninh & Giám sát Hệ thống**:
   - Chọn chế độ **IDS** → bấm *Thử SQL Injection* → hệ thống cho qua nhưng ghi cảnh báo vàng (`ALERT`) realtime.
   - Chuyển sang **IPS** → bấm *Thử SQL Injection* / *Thử XSS* / *Thử quét /.env* → hệ thống chặn ngay HTTP `403` (`BLOCKED`) và hiện cảnh báo đỏ realtime.
3. **Demo 2FA & Mật khẩu mạnh:** Vào tab *2FA & Mật khẩu mạnh* → bấm *Tạo mã QR 2FA* → quét bằng Google Authenticator → kích hoạt → đăng xuất và đăng nhập lại để thấy bước nhập mã 6 chữ số.
4. **Demo Backup & SHA-256:** Vào tab *Sao lưu & Phục hồi* → bấm *Tạo bản sao lưu ngay* → thấy nhãn `SHA-256 Hợp lệ` và có thể tải về/phục hồi.
5. **Demo Nmap / Wireshark (tùy chọn):**
   - `nmap -sV -p 3306,5289,5443 localhost`
   - Bắt gói tin trên Wireshark khi đăng nhập qua HTTPS để chứng minh mật khẩu đã được mã hóa TLS.
