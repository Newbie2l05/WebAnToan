const jwt = require('jsonwebtoken');
const db = require('../config/db');

const JWT_SECRET =
  process.env.JWT_SECRET || 'billiard_club_secret_key_2024_node_express_32bytes';

/**
 * Middleware kiểm tra JWT chuẩn Production:
 * 1. Xác thực chữ ký & hạn dùng JWT
 * 2. Kiểm tra token có bị thu hồi (revoked_tokens - jti) do Logout hay không
 * 3. Kiểm tra tài khoản còn active trong DB và token được cấp sau mốc token_valid_after
 */
async function verifyToken(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

  if (!token) {
    return res.status(401).json({ error: 'Vui lòng đăng nhập để tiếp tục' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const userId = Number(decoded.id);

    // Kiểm tra blacklist token (jti) nếu user đã đăng xuất
    if (decoded.jti) {
      const revoked = await db.queryOne(
        'SELECT id FROM revoked_tokens WHERE jti = ? LIMIT 1',
        [decoded.jti]
      );
      if (revoked) {
        return res.status(401).json({ error: 'Phiên đăng nhập đã bị thu hồi. Vui lòng đăng nhập lại.' });
      }
    }

    const dbUser = await db.queryOne(
      'SELECT id, username, full_name, role, active, token_valid_after FROM users WHERE id = ? LIMIT 1',
      [userId]
    );

    if (!dbUser || !dbUser.active) {
      return res.status(401).json({ error: 'Tài khoản đã bị vô hiệu hóa hoặc không tồn tại' });
    }

    // Nếu user vừa đổi mật khẩu hoặc bấm "Đăng xuất mọi thiết bị", mọi token cấp trước đó đều hết hiệu lực
    if (dbUser.token_valid_after && decoded.iat) {
      const validAfterSec = Math.floor(new Date(dbUser.token_valid_after).getTime() / 1000);
      if (decoded.iat < validAfterSec) {
        return res.status(401).json({
          error: 'Phiên đăng nhập đã hết hiệu lực do thay đổi bảo mật. Vui lòng đăng nhập lại.',
        });
      }
    }

    req.user = {
      id: Number(dbUser.id),
      username: dbUser.username,
      full_name: dbUser.full_name,
      role: dbUser.role,
      jti: decoded.jti || null,
      exp: decoded.exp || null,
    };
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Token không hợp lệ hoặc đã hết hạn' });
  }
}

// Middleware kiểm tra quyền theo role (vd: requireRole('admin'))
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || (roles.length > 0 && !roles.includes(req.user.role))) {
      return res.status(403).json({ error: 'Bạn không có quyền thực hiện thao tác này' });
    }
    return next();
  };
}

module.exports = {
  verifyToken,
  requireRole,
  authenticate: verifyToken,
  authorize: requireRole,
};
