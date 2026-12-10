const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../config/db');
const securityService = require('../services/securityService');
const totpService = require('../services/totpService');

const JWT_SECRET =
  process.env.JWT_SECRET || 'billiard_club_secret_key_2024_node_express_32bytes';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '8h';

const MAX_FAILED_ATTEMPTS = 5;
const LOCK_DURATION_MINUTES = 10;

// Tạo JWT token chuẩn Production (có jti duy nhất để thu hồi khi logout)
function createToken(user) {
  return jwt.sign(
    {
      jti: crypto.randomUUID(),
      id: String(user.id),
      username: user.username,
      full_name: user.full_name,
      role: user.role,
    },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN }
  );
}

// POST /api/login - Đăng nhập hệ thống (hỗ trợ chống Brute-Force & 2FA TOTP)
async function login(req, res) {
  const ip = securityService.getClientIp(req);
  const userAgent = req.headers['user-agent'] || '';

  try {
    const { username, password, totpCode } = req.body || {};

    if (!username || !String(username).trim() || !password || !String(password).trim()) {
      return res.status(400).json({ error: 'Username và password là bắt buộc' });
    }

    const cleanUsername = String(username).trim();
    const user = await db.queryOne(
      'SELECT * FROM users WHERE username = ? AND active = 1 LIMIT 1',
      [cleanUsername]
    );

    if (!user) {
      await securityService.logSecurityEvent({
        ip,
        method: 'POST',
        path: '/api/login',
        attackType: 'AUTH_FAILED',
        payload: `username=${cleanUsername} (không tồn tại)`,
        action: 'ALERT',
        userAgent,
      });
      return res.status(401).json({ error: 'Tên đăng nhập hoặc mật khẩu không đúng' });
    }

    // Kiểm tra khóa tài khoản tạm thời do đăng nhập sai nhiều lần (Brute-Force)
    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      const remainMin = Math.ceil((new Date(user.locked_until).getTime() - Date.now()) / 60000);
      return res.status(423).json({
        error: `Tài khoản đang bị tạm khóa do nhập sai nhiều lần. Vui lòng thử lại sau ${remainMin} phút.`,
      });
    }

    const isMatch = await bcrypt.compare(String(password), user.password);
    if (!isMatch) {
      const nextAttempts = Number(user.failed_login_attempts || 0) + 1;
      const shouldLock = nextAttempts >= MAX_FAILED_ATTEMPTS;

      if (shouldLock) {
        const mode = securityService.getWafMode();
        const lockedUntil =
          mode === 'IPS' ? new Date(Date.now() + LOCK_DURATION_MINUTES * 60 * 1000) : null;

        await db.execute(
          'UPDATE users SET failed_login_attempts = ?, locked_until = ? WHERE id = ?',
          [nextAttempts, lockedUntil, user.id]
        );

        await securityService.logSecurityEvent({
          ip,
          method: 'POST',
          path: '/api/login',
          attackType: 'BRUTE_FORCE',
          payload: `username=${cleanUsername} sai ${nextAttempts} lần liên tiếp`,
          action: mode === 'IPS' ? 'BLOCKED' : 'ALERT',
          userAgent,
        });

        if (mode === 'IPS') {
          return res.status(423).json({
            error: `Phát hiện tấn công Brute-Force! Tài khoản tạm khóa ${LOCK_DURATION_MINUTES} phút.`,
          });
        }
      } else {
        await db.execute('UPDATE users SET failed_login_attempts = ? WHERE id = ?', [
          nextAttempts,
          user.id,
        ]);
      }

      return res.status(401).json({ error: 'Tên đăng nhập hoặc mật khẩu không đúng' });
    }

    // Kiểm tra xác thực 2 lớp (2FA TOTP) nếu tài khoản đã bật
    if (user.totp_enabled && user.totp_secret) {
      if (!totpCode || !String(totpCode).trim()) {
        return res.status(200).json({
          require2fa: true,
          message: 'Vui lòng nhập mã xác thực 6 chữ số từ ứng dụng Google Authenticator.',
        });
      }

      const validTotp = totpService.verifyToken(user.totp_secret, totpCode);
      if (!validTotp) {
        await securityService.logSecurityEvent({
          ip,
          method: 'POST',
          path: '/api/login',
          attackType: 'INVALID_2FA',
          payload: `username=${cleanUsername} nhập sai mã 2FA`,
          action: 'BLOCKED',
          userAgent,
        });
        return res.status(401).json({ error: 'Mã xác thực 2FA không đúng hoặc đã hết hạn' });
      }
    }

    // Reset bộ đếm sai & cập nhật thời điểm + IP đăng nhập cuối (phục vụ Access Review)
    await db.execute(
      'UPDATE users SET failed_login_attempts = 0, locked_until = NULL, last_login_at = NOW(), last_login_ip = ? WHERE id = ?',
      [ip, user.id]
    );

    const token = createToken(user);

    await securityService.logAudit({
      req,
      user: { id: user.id, username: user.username, role: user.role },
      action: 'LOGIN_SUCCESS',
      target: user.username,
      details: { totpUsed: Boolean(user.totp_enabled) },
    });

    return res.status(200).json({
      token,
      user: {
        id: user.id,
        username: user.username,
        full_name: user.full_name,
        role: user.role,
        totp_enabled: Boolean(user.totp_enabled),
      },
    });
  } catch (err) {
    console.error('[AuthController.login]', err);
    if (err.code === 'ECONNREFUSED') {
      return res.status(503).json({ error: 'Chưa bật MySQL (vui lòng mở Laragon và bấm Start All)' });
    }
    return res.status(500).json({ error: 'Lỗi máy chủ khi đăng nhập' });
  }
}

// GET /api/me - Lấy thông tin tài khoản hiện tại từ JWT
async function me(req, res) {
  return res.status(200).json({
    id: req.user.id,
    username: req.user.username,
    full_name: req.user.full_name,
    role: req.user.role,
  });
}

// POST /api/logout - Thu hồi JWT hiện tại ở phía server (revoked_tokens)
async function logout(req, res) {
  try {
    if (req.user?.jti) {
      const expiresAt = req.user.exp
        ? new Date(req.user.exp * 1000)
        : new Date(Date.now() + 24 * 60 * 60 * 1000);

      await db.execute(
        'INSERT IGNORE INTO revoked_tokens (jti, user_id, expires_at) VALUES (?, ?, ?)',
        [req.user.jti, req.user.id, expiresAt]
      );
    }

    await securityService.logAudit({
      req,
      action: 'LOGOUT',
      target: req.user?.username || 'unknown',
    });

    return res.status(200).json({ message: 'Đã đăng xuất và thu hồi phiên làm việc an toàn.' });
  } catch (err) {
    console.error('[AuthController.logout]', err);
    return res.status(500).json({ error: 'Lỗi đăng xuất' });
  }
}

module.exports = {
  login,
  logout,
  me,
  createToken,
};
