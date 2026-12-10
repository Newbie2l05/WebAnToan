require('dotenv').config();
const bcrypt = require('bcryptjs');
const db = require('../config/db');

// Script tạo sẵn tài khoản mẫu (admin / staff) để đăng nhập test ngay
async function seedUsers() {
  try {
    const accounts = [
      { username: 'admin', password: 'admin123', full_name: 'Administrator', role: 'admin' },
      { username: 'staff', password: 'staff123', full_name: 'Nhân viên 1', role: 'staff' },
    ];

    for (const acc of accounts) {
      const hash = await bcrypt.hash(acc.password, 10);
      await db.execute(
        `INSERT INTO users (username, password, full_name, role, active)
         VALUES (?, ?, ?, ?, 1)
         ON DUPLICATE KEY UPDATE
           password = VALUES(password),
           full_name = VALUES(full_name),
           role = VALUES(role),
           active = 1`,
        [acc.username, hash, acc.full_name, acc.role]
      );
      console.log(`[OK] Tài khoản "${acc.username}" / mật khẩu "${acc.password}" (${acc.role})`);
    }
  } catch (err) {
    console.error('[Lỗi seedUsers]', err.message);
    process.exitCode = 1;
  } finally {
    await db.pool.end();
  }
}

seedUsers();
