#!/bin/bash
# Script cấu hình Firewall iptables mẫu bảo vệ máy chủ BidaNode (Linux)

# 1. Chặn một địa chỉ IP tấn công cụ thể (ví dụ từ log Brute-Force)
# iptables -A INPUT -s 192.168.1.100 -j DROP

# 2. Chỉ cho phép kết nối SSH (cổng 22) và MySQL (cổng 3306) từ mạng nội bộ / localhost
iptables -A INPUT -p tcp --dport 22 -s 192.168.1.0/24 -j ACCEPT
iptables -A INPUT -p tcp --dport 3306 -s 127.0.0.1 -j ACCEPT
iptables -A INPUT -p tcp --dport 3306 -j DROP

# 3. Chống tấn công DDoS cơ bản vào cổng web 5443 (chặn nếu > 20 kết nối mới trong 60 giây)
iptables -A INPUT -p tcp --dport 5443 -m state --state NEW -m recent --set
iptables -A INPUT -p tcp --dport 5443 -m state --state NEW -m recent --update --seconds 60 --hitcount 20 -j DROP

# 4. Giới hạn tối đa 15 kết nối TCP đồng thời từ 1 địa chỉ IP duy nhất
iptables -A INPUT -p tcp --syn --dport 5443 -m connlimit --connlimit-above 15 --connlimit-mask 32 -j REJECT
