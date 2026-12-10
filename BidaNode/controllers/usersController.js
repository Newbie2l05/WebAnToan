const bcrypt = require('bcryptjs');
const db = require('../config/db');
const securityService = require('../services/securityService');

// GET /api/staff-users - Lấy danh sách tài khoản nhân viên (chỉ admin)
async function getStaffUsers(req, res) {
  try {
    const users = await db.query(
      `SELECT id, username, full_name, role, active
       FROM users
       WHERE role = 'staff'
       ORDER BY active DESC, full_name ASC, username ASC`
    );

    return res.status(200).json(
      users.map((u) => ({
        id: u.id,
        username: u.username,
        full_name: u.full_name,
        role: u.role,
        active: Boolean(u.active),
      }))
    );
  } catch (err) {
    console.error('[UsersController.getStaffUsers]', err);
    return res.status(500).json({ error: 'Lỗi lấy danh sách nhân viên' });
  }
}

// POST /api/staff-users - Tạo tài khoản nhân viên mới
async function createStaffUser(req, res) {
  try {
    const { username, password, full_name, active } = req.body || {};

    if (!username?.trim() || !password?.trim() || !full_name?.trim()) {
      return res.status(400).json({ error: 'Tên đăng nhập, mật khẩu và họ tên là bắt buộc' });
    }

    const pwdErr = securityService.validateStrongPassword(password);
    if (pwdErr) {
      return res.status(400).json({ error: pwdErr });
    }

    const existing = await db.queryOne('SELECT COUNT(*) AS cnt FROM users WHERE username = ?', [
      username.trim(),
    ]);
    if (existing.cnt > 0) {
      return res.status(400).json({ error: 'Tên đăng nhập đã tồn tại' });
    }

    const hashedPassword = await bcrypt.hash(password, 12);
    const isActive = active === undefined ? 1 : active ? 1 : 0;

    const result = await db.execute(
      `INSERT INTO users (username, password, full_name, role, active, password_updated_at)
       VALUES (?, ?, ?, 'staff', ?, NOW())`,
      [username.trim(), hashedPassword, full_name.trim(), isActive]
    );

    await securityService.logAudit({
      req,
      action: 'STAFF_CREATED',
      target: username.trim(),
      details: { id: result.insertId, full_name: full_name.trim(), active: Boolean(isActive) },
    });

    return res.status(200).json({
      id: result.insertId,
      message: 'Đã tạo tài khoản nhân viên',
    });
  } catch (err) {
    console.error('[UsersController.createStaffUser]', err);
    return res.status(500).json({ error: 'Lỗi tạo tài khoản nhân viên' });
  }
}

// PUT /api/staff-users/:id - Cập nhật tài khoản nhân viên
async function updateStaffUser(req, res) {
  try {
    const id = Number(req.params.id);
    const { username, password, full_name, active } = req.body || {};

    const user = await db.queryOne("SELECT * FROM users WHERE id = ? AND role = 'staff'", [id]);
    if (!user) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản nhân viên' });
    }

    const newUsername = username?.trim() ? username.trim() : user.username;
    const newFullName = full_name?.trim() ? full_name.trim() : user.full_name;

    const duplicate = await db.queryOne(
      'SELECT COUNT(*) AS cnt FROM users WHERE username = ? AND id <> ?',
      [newUsername, id]
    );
    if (duplicate.cnt > 0) {
      return res.status(400).json({ error: 'Tên đăng nhập đã tồn tại' });
    }

    if (password?.trim()) {
      const pwdErr = securityService.validateStrongPassword(password);
      if (pwdErr) {
        return res.status(400).json({ error: pwdErr });
      }
    }

    const newPassword = password?.trim() ? await bcrypt.hash(password, 12) : user.password;
    const newActive = active === undefined ? user.active : active ? 1 : 0;

    await db.execute(
      `UPDATE users
       SET username = ?, full_name = ?, password = ?, active = ?,
           password_updated_at = IF(? <> '', NOW(), password_updated_at)
       WHERE id = ?`,
      [newUsername, newFullName, newPassword, newActive, password?.trim() || '', id]
    );

    await securityService.logAudit({
      req,
      action: 'STAFF_UPDATED',
      target: newUsername,
      details: { id, active: Boolean(newActive), passwordChanged: Boolean(password?.trim()) },
    });

    return res.status(200).json({ message: 'Đã cập nhật tài khoản nhân viên' });
  } catch (err) {
    console.error('[UsersController.updateStaffUser]', err);
    return res.status(500).json({ error: 'Lỗi cập nhật tài khoản nhân viên' });
  }
}

// DELETE /api/staff-users/:id - Vô hiệu hóa tài khoản nhân viên
async function deleteStaffUser(req, res) {
  try {
    const id = Number(req.params.id);
    const result = await db.execute(
      "UPDATE users SET active = 0 WHERE id = ? AND role = 'staff'",
      [id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản nhân viên' });
    }

    await securityService.logAudit({
      req,
      action: 'STAFF_DEACTIVATED',
      target: `user#${id}`,
    });

    return res.status(200).json({ message: 'Đã vô hiệu hóa tài khoản nhân viên' });
  } catch (err) {
    console.error('[UsersController.deleteStaffUser]', err);
    return res.status(500).json({ error: 'Lỗi xóa tài khoản nhân viên' });
  }
}

module.exports = {
  getStaffUsers,
  createStaffUser,
  updateStaffUser,
  deleteStaffUser,
};
