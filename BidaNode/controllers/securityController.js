const fs = require('fs');
const bcrypt = require('bcryptjs');
const db = require('../config/db');
const authController = require('./authController');
const securityService = require('../services/securityService');
const totpService = require('../services/totpService');
const backupService = require('../services/backupService');
const auditScanService = require('../services/auditScanService');

const INCIDENT_STATUSES = [
  'DETECTED',   // 1. Phát hiện ban đầu
  'ASSESSING',  // 2. Đánh giá tác động
  'CONTAINED',  // 3. Cách ly hệ thống
  'EVIDENCE',   // 4. Thu thập bằng chứng
  'RECOVERED',  // 5. Khôi phục dữ liệu
  'CLOSED',     // 6. Báo cáo & Rút kinh nghiệm
];

function computePasswordPolicyMeta(passwordUpdatedAt) {
  if (!passwordUpdatedAt) {
    return { daysRemaining: 0, expired: true, lastUpdated: null };
  }
  const daysPassed = Math.floor(
    (Date.now() - new Date(passwordUpdatedAt).getTime()) / (1000 * 60 * 60 * 24)
  );
  const daysRemaining = Math.max(0, 90 - daysPassed);
  return {
    daysRemaining,
    expired: daysPassed >= 90,
    lastUpdated: passwordUpdatedAt,
  };
}

// GET /api/security/overview - Tổng quan đầy đủ 10 nhóm chức năng bảo mật (chỉ Admin)
async function getOverview(req, res) {
  try {
    const [
      statsRows,
      securityLogs,
      auditLogs,
      blockedIps,
      adminUser,
      backups,
      allUsers,
      incidents,
      selfAudit,
    ] = await Promise.all([
      db.query(
        `SELECT attack_type, action, COUNT(*) AS total
         FROM security_logs
         WHERE created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
         GROUP BY attack_type, action`
      ),
      db.query(
        `SELECT id, ip_address, method, path, attack_type, payload, action, user_agent, created_at
         FROM security_logs
         ORDER BY id DESC
         LIMIT 50`
      ),
      db.query(
        `SELECT id, user_id, username, role, action, target, ip_address, details, created_at
         FROM audit_logs
         ORDER BY id DESC
         LIMIT 50`
      ),
      db.query(
        `SELECT id, ip_address, reason, blocked_by, expires_at, created_at
         FROM blocked_ips
         WHERE expires_at IS NULL OR expires_at > NOW()
         ORDER BY id DESC`
      ),
      db.queryOne(
        'SELECT id, username, totp_enabled, password_updated_at FROM users WHERE id = ? LIMIT 1',
        [req.user.id]
      ),
      backupService.listBackups(),
      db.query(
        `SELECT id, username, full_name, role, active, totp_enabled, password_updated_at, last_login_at, last_login_ip
         FROM users
         ORDER BY role ASC, active DESC, username ASC`
      ),
      db.query(
        `SELECT id, title, severity, description, reported_by, status, resolution_notes, created_at, updated_at
         FROM security_incidents
         ORDER BY id DESC
         LIMIT 50`
      ),
      auditScanService.runSecuritySelfAudit(req.user.id),
    ]);

    const summary = {
      totalAlerts: 0,
      totalBlocked: 0,
      byType: {},
    };

    for (const row of statsRows) {
      const count = Number(row.total || 0);
      if (row.action === 'BLOCKED') summary.totalBlocked += count;
      else summary.totalAlerts += count;

      summary.byType[row.attack_type] = (summary.byType[row.attack_type] || 0) + count;
    }

    const pwdMeta = computePasswordPolicyMeta(adminUser?.password_updated_at);

    const accessReview = allUsers.map((u) => {
      const meta = computePasswordPolicyMeta(u.password_updated_at);
      const inactiveDays = u.last_login_at
        ? Math.floor((Date.now() - new Date(u.last_login_at).getTime()) / (1000 * 60 * 60 * 24))
        : null;
      return {
        id: u.id,
        username: u.username,
        full_name: u.full_name,
        role: u.role,
        active: Boolean(u.active),
        totpEnabled: Boolean(u.totp_enabled),
        lastLoginAt: u.last_login_at,
        lastLoginIp: u.last_login_ip,
        inactiveDays,
        passwordDaysRemaining: meta.daysRemaining,
        passwordExpired: meta.expired,
      };
    });

    const viaHttpsProxy = String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';

    return res.status(200).json({
      wafMode: securityService.getWafMode(),
      httpsEnabled: req.secure || viaHttpsProxy || process.env.ENABLE_HTTPS !== 'false',
      httpsPort: viaHttpsProxy ? 443 : Number(process.env.HTTPS_PORT) || 5443,
      clientIp: securityService.getClientIp(req),
      summary,
      securityLogs,
      auditLogs,
      blockedIps,
      adminSecurity: {
        username: adminUser?.username || req.user.username,
        totpEnabled: Boolean(adminUser?.totp_enabled),
        passwordUpdatedAt: adminUser?.password_updated_at || null,
        passwordDaysRemaining: pwdMeta.daysRemaining,
        passwordExpired: pwdMeta.expired,
      },
      backups,
      autoBackup: backupService.getAutoBackupConfig(),
      accessReview,
      incidents,
      selfAudit,
      dependencyAudit: auditScanService.getCachedDependencyAudit(),
    });
  } catch (err) {
    console.error('[SecurityController.getOverview]', err);
    return res.status(500).json({ error: 'Lỗi tải dữ liệu giám sát an ninh' });
  }
}

// PUT /api/security/waf-mode - Chuyển đổi chế độ IDS / IPS
async function updateWafMode(req, res) {
  try {
    const { mode } = req.body || {};
    const newMode = await securityService.setWafMode(mode);

    await securityService.logAudit({
      req,
      action: 'SECURITY_MODE_CHANGE',
      target: 'WAF/IDS/IPS',
      details: { mode: newMode },
    });

    return res.status(200).json({
      wafMode: newMode,
      message:
        newMode === 'IPS'
          ? 'Đã chuyển sang chế độ IPS (Phát hiện + Chủ động chặn)'
          : 'Đã chuyển sang chế độ IDS (Chỉ phát hiện & cảnh báo)',
    });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Không thể đổi chế độ WAF' });
  }
}

// GET /api/security/logs/export.csv - Xuất báo cáo Security Logs dạng CSV chuẩn
async function exportSecurityLogsCsv(req, res) {
  try {
    const rows = await db.query(
      `SELECT id, created_at, ip_address, method, path, attack_type, payload, action, user_agent
       FROM security_logs
       ORDER BY id DESC
       LIMIT 1000`
    );

    const escapeCsv = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
    const header = 'ID,ThoiGian,IPNguon,Method,DuongDan,LoaiTanCong,Payload,HanhDong,UserAgent';
    const lines = rows.map((r) =>
      [
        r.id,
        r.created_at ? new Date(r.created_at).toISOString() : '',
        r.ip_address,
        r.method,
        r.path,
        r.attack_type,
        r.payload,
        r.action,
        r.user_agent,
      ]
        .map(escapeCsv)
        .join(',')
    );

    const csv = '\uFEFF' + [header, ...lines].join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="security-logs-report.csv"');
    return res.status(200).send(csv);
  } catch (err) {
    console.error('[SecurityController.exportSecurityLogsCsv]', err);
    return res.status(500).json({ error: 'Lỗi xuất báo cáo CSV' });
  }
}

// POST /api/security/revoke-sessions - Đăng xuất tất cả thiết bị/phiên khác của Admin hiện tại
async function revokeAllMySessions(req, res) {
  try {
    await db.execute('UPDATE users SET token_valid_after = NOW() WHERE id = ?', [req.user.id]);
    // Chờ 1 giây để iat của token mới lớn hơn mốc token_valid_after
    await new Promise((r) => setTimeout(r, 1050));

    const newToken = authController.createToken(req.user);

    await securityService.logAudit({
      req,
      action: 'REVOKE_ALL_SESSIONS',
      target: req.user.username,
    });

    return res.status(200).json({
      token: newToken,
      message: 'Đã đăng xuất tất cả các thiết bị khác. Phiên hiện tại vẫn được giữ an toàn.',
    });
  } catch (err) {
    console.error('[SecurityController.revokeAllMySessions]', err);
    return res.status(500).json({ error: 'Lỗi thu hồi phiên đăng nhập' });
  }
}

// POST /api/security/block-ip - Chặn IP thủ công
async function blockIp(req, res) {
  try {
    const { ip_address, reason, duration_minutes } = req.body || {};
    const cleanIp = String(ip_address || '').trim();
    if (!cleanIp) {
      return res.status(400).json({ error: 'Vui lòng nhập địa chỉ IP cần chặn' });
    }

    const duration =
      duration_minutes === undefined || duration_minutes === '' || Number(duration_minutes) <= 0
        ? null
        : Number(duration_minutes);

    await securityService.blockIp(
      cleanIp,
      String(reason || 'Quản trị viên chặn thủ công').trim(),
      req.user.username,
      duration
    );

    await securityService.logAudit({
      req,
      action: 'IP_BLOCKED',
      target: cleanIp,
      details: { reason, duration_minutes: duration },
    });

    return res.status(200).json({ message: `Đã chặn IP ${cleanIp}` });
  } catch (err) {
    console.error('[SecurityController.blockIp]', err);
    return res.status(500).json({ error: 'Lỗi chặn IP' });
  }
}

// DELETE /api/security/block-ip/:ip - Gỡ chặn IP
async function unblockIp(req, res) {
  try {
    const ip = decodeURIComponent(req.params.ip || '').trim();
    if (!ip) {
      return res.status(400).json({ error: 'Thiếu địa chỉ IP' });
    }

    await securityService.unblockIp(ip);

    await securityService.logAudit({
      req,
      action: 'IP_UNBLOCKED',
      target: ip,
    });

    return res.status(200).json({ message: `Đã gỡ chặn IP ${ip}` });
  } catch (err) {
    console.error('[SecurityController.unblockIp]', err);
    return res.status(500).json({ error: 'Lỗi gỡ chặn IP' });
  }
}

// DELETE /api/security/logs - Xóa log cảnh báo (hỗ trợ làm sạch khi demo)
async function clearSecurityLogs(req, res) {
  try {
    await db.execute('DELETE FROM security_logs');
    await securityService.logAudit({
      req,
      action: 'CLEAR_SECURITY_LOGS',
      target: 'security_logs',
    });
    return res.status(200).json({ message: 'Đã dọn sạch nhật ký cảnh báo bảo mật' });
  } catch (err) {
    return res.status(500).json({ error: 'Lỗi xóa nhật ký bảo mật' });
  }
}

// GET /api/security/raw-logs/:type - Đọc 50 dòng cuối file access.log / security.log
async function getRawLogs(req, res) {
  try {
    const type = req.params.type === 'security' ? 'security' : 'access';
    const filePath =
      type === 'security' ? securityService.SECURITY_LOG_FILE : securityService.ACCESS_LOG_FILE;

    if (!fs.existsSync(filePath)) {
      return res.status(200).json({ type, lines: [] });
    }

    const raw = await fs.promises.readFile(filePath, 'utf8');
    const lines = raw
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-50)
      .reverse();

    return res.status(200).json({ type, lines });
  } catch (err) {
    return res.status(500).json({ error: 'Lỗi đọc file log hệ thống' });
  }
}

// POST /api/security/2fa/setup - Sinh khóa bí mật 2FA (TOTP) cho Admin hiện tại
async function setup2FA(req, res) {
  try {
    const secret = totpService.generateSecret();
    const otpauthUrl = totpService.buildOtpAuthUrl(req.user.username, secret, '99BilliardClub');

    await db.execute('UPDATE users SET totp_secret = ? WHERE id = ?', [secret, req.user.id]);

    return res.status(200).json({
      secret,
      otpauthUrl,
      message: 'Hãy quét mã QR bằng Google Authenticator rồi nhập mã 6 chữ số để kích hoạt.',
    });
  } catch (err) {
    console.error('[SecurityController.setup2FA]', err);
    return res.status(500).json({ error: 'Lỗi khởi tạo 2FA' });
  }
}

// POST /api/security/2fa/enable - Xác nhận mã 6 số để bật 2FA
async function enable2FA(req, res) {
  try {
    const { code } = req.body || {};
    const user = await db.queryOne('SELECT id, totp_secret FROM users WHERE id = ? LIMIT 1', [
      req.user.id,
    ]);

    if (!user || !user.totp_secret) {
      return res.status(400).json({ error: 'Vui lòng bấm tạo mã QR 2FA trước' });
    }

    if (!totpService.verifyToken(user.totp_secret, code)) {
      return res.status(400).json({ error: 'Mã xác thực 6 chữ số không đúng hoặc đã hết hạn' });
    }

    await db.execute('UPDATE users SET totp_enabled = 1 WHERE id = ?', [req.user.id]);

    await securityService.logAudit({
      req,
      action: '2FA_ENABLED',
      target: req.user.username,
    });

    return res.status(200).json({ message: 'Đã kích hoạt xác thực 2 lớp (2FA) thành công!' });
  } catch (err) {
    console.error('[SecurityController.enable2FA]', err);
    return res.status(500).json({ error: 'Lỗi kích hoạt 2FA' });
  }
}

// POST /api/security/2fa/disable - Tắt 2FA (yêu cầu mật khẩu hiện tại)
async function disable2FA(req, res) {
  try {
    const { password } = req.body || {};
    const user = await db.queryOne('SELECT id, password FROM users WHERE id = ? LIMIT 1', [
      req.user.id,
    ]);

    if (!user) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản' });
    }

    const ok = await bcrypt.compare(String(password || ''), user.password);
    if (!ok) {
      return res.status(400).json({ error: 'Mật khẩu hiện tại không đúng' });
    }

    await db.execute('UPDATE users SET totp_enabled = 0, totp_secret = NULL WHERE id = ?', [
      req.user.id,
    ]);

    await securityService.logAudit({
      req,
      action: '2FA_DISABLED',
      target: req.user.username,
    });

    return res.status(200).json({ message: 'Đã tắt xác thực 2 lớp (2FA)' });
  } catch (err) {
    console.error('[SecurityController.disable2FA]', err);
    return res.status(500).json({ error: 'Lỗi tắt 2FA' });
  }
}

// POST /api/security/change-password - Đổi mật khẩu Admin (≥12 ký tự + không tái sử dụng 5 mật khẩu gần nhất)
async function changePassword(req, res) {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Vui lòng nhập mật khẩu hiện tại và mật khẩu mới' });
    }

    const policyError = securityService.validateStrongPassword(newPassword);
    if (policyError) {
      return res.status(400).json({ error: policyError });
    }

    const user = await db.queryOne('SELECT id, password FROM users WHERE id = ? LIMIT 1', [
      req.user.id,
    ]);
    if (!user) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản' });
    }

    const matchOld = await bcrypt.compare(String(currentPassword), user.password);
    if (!matchOld) {
      return res.status(400).json({ error: 'Mật khẩu hiện tại không đúng' });
    }

    // Kiểm tra trùng mật khẩu hiện tại & 5 mật khẩu trong password_history
    const historyRows = await db.query(
      'SELECT password_hash FROM password_history WHERE user_id = ? ORDER BY id DESC LIMIT 5',
      [req.user.id]
    );
    const allHashes = [user.password, ...historyRows.map((r) => r.password_hash)];
    for (const h of allHashes) {
      if (await bcrypt.compare(String(newPassword), h)) {
        return res.status(400).json({
          error: 'Không được tái sử dụng mật khẩu hiện tại hoặc 5 mật khẩu gần nhất.',
        });
      }
    }

    const hashed = await bcrypt.hash(String(newPassword), 12);
    await db.execute(
      'INSERT INTO password_history (user_id, password_hash) VALUES (?, ?)',
      [req.user.id, user.password]
    );
    await db.execute(
      'UPDATE users SET password = ?, password_updated_at = NOW(), token_valid_after = NOW() WHERE id = ?',
      [hashed, req.user.id]
    );
    await new Promise((r) => setTimeout(r, 1050));
    const freshToken = authController.createToken(req.user);

    await securityService.logAudit({
      req,
      action: 'PASSWORD_CHANGED',
      target: req.user.username,
    });

    return res.status(200).json({
      token: freshToken,
      message: 'Đã đổi mật khẩu mạnh & vô hiệu hóa toàn bộ phiên cũ (chu kỳ 90 ngày mới)!',
    });
  } catch (err) {
    console.error('[SecurityController.changePassword]', err);
    return res.status(500).json({ error: 'Lỗi đổi mật khẩu' });
  }
}

// PUT /api/security/access-review/:userId/toggle - Rà soát quyền định kỳ: khóa/mở quyền tài khoản staff
async function toggleUserAccess(req, res) {
  try {
    const userId = Number(req.params.userId);
    if (userId === req.user.id) {
      return res.status(400).json({ error: 'Không thể tự khóa tài khoản quản trị đang đăng nhập' });
    }

    const user = await db.queryOne('SELECT id, username, role, active FROM users WHERE id = ? LIMIT 1', [
      userId,
    ]);
    if (!user) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản' });
    }

    const nextActive = user.active ? 0 : 1;
    await db.execute('UPDATE users SET active = ? WHERE id = ?', [nextActive, userId]);

    await securityService.logAudit({
      req,
      action: nextActive ? 'ACCESS_REVIEW_RESTORED' : 'ACCESS_REVIEW_REVOKED',
      target: user.username,
      details: { userId, active: Boolean(nextActive) },
    });

    return res.status(200).json({
      message: nextActive
        ? `Đã cấp lại quyền truy cập cho ${user.username}`
        : `Đã thu hồi quyền truy cập của ${user.username} (đá phiên đăng nhập ngay lập tức)`,
    });
  } catch (err) {
    console.error('[SecurityController.toggleUserAccess]', err);
    return res.status(500).json({ error: 'Lỗi cập nhật quyền truy cập' });
  }
}

// PUT /api/security/access-review/:userId/role - Đổi vai trò user (staff <-> admin)
async function updateUserRole(req, res) {
  try {
    const userId = Number(req.params.userId);
    const nextRole = String(req.body?.role || '').trim().toLowerCase();

    if (!['admin', 'staff'].includes(nextRole)) {
      return res.status(400).json({ error: 'Vai trò không hợp lệ (chỉ chấp nhận admin hoặc staff)' });
    }
    if (userId === req.user.id) {
      return res.status(400).json({ error: 'Không thể tự thay đổi vai trò của tài khoản đang đăng nhập' });
    }

    const user = await db.queryOne('SELECT id, username, role FROM users WHERE id = ? LIMIT 1', [userId]);
    if (!user) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản' });
    }

    await db.execute(
      'UPDATE users SET role = ?, token_valid_after = NOW() WHERE id = ?',
      [nextRole, userId]
    );

    await securityService.logAudit({
      req,
      action: 'USER_ROLE_CHANGED',
      target: user.username,
      details: { from: user.role, to: nextRole },
    });

    return res.status(200).json({
      message: `Đã chuyển ${user.username} sang quyền ${nextRole.toUpperCase()} (tài khoản cần đăng nhập lại để áp dụng quyền mới).`,
    });
  } catch (err) {
    console.error('[SecurityController.updateUserRole]', err);
    return res.status(500).json({ error: 'Lỗi cập nhật vai trò' });
  }
}

// POST /api/security/access-review/:userId/2fa/setup - Admin tạo mã QR 2FA cho nhân viên/tài khoản khác
async function setupUser2FA(req, res) {
  try {
    const userId = Number(req.params.userId);
    const user = await db.queryOne('SELECT id, username FROM users WHERE id = ? LIMIT 1', [userId]);
    if (!user) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản' });
    }

    const secret = totpService.generateSecret();
    const otpauthUrl = totpService.buildOtpAuthUrl(user.username, secret, '99BilliardClub');

    await db.execute('UPDATE users SET totp_secret = ? WHERE id = ?', [secret, userId]);

    return res.status(200).json({
      userId: user.id,
      username: user.username,
      secret,
      otpauthUrl,
      message: `Hãy cho ${user.username} quét mã QR bằng Google Authenticator rồi nhập mã 6 số để kích hoạt.`,
    });
  } catch (err) {
    console.error('[SecurityController.setupUser2FA]', err);
    return res.status(500).json({ error: 'Lỗi khởi tạo 2FA cho tài khoản' });
  }
}

// POST /api/security/access-review/:userId/2fa/enable - Xác nhận mã 6 số bật 2FA cho tài khoản
async function enableUser2FA(req, res) {
  try {
    const userId = Number(req.params.userId);
    const { code } = req.body || {};
    const user = await db.queryOne(
      'SELECT id, username, totp_secret FROM users WHERE id = ? LIMIT 1',
      [userId]
    );

    if (!user || !user.totp_secret) {
      return res.status(400).json({ error: 'Vui lòng tạo mã QR 2FA cho tài khoản này trước' });
    }

    if (!totpService.verifyToken(user.totp_secret, code)) {
      return res.status(400).json({ error: 'Mã xác thực 6 chữ số không đúng hoặc đã hết hạn' });
    }

    await db.execute('UPDATE users SET totp_enabled = 1 WHERE id = ?', [userId]);

    await securityService.logAudit({
      req,
      action: 'USER_2FA_ENABLED',
      target: user.username,
    });

    return res.status(200).json({ message: `Đã kích hoạt 2FA thành công cho tài khoản ${user.username}!` });
  } catch (err) {
    console.error('[SecurityController.enableUser2FA]', err);
    return res.status(500).json({ error: 'Lỗi kích hoạt 2FA cho tài khoản' });
  }
}

// POST /api/security/access-review/:userId/2fa/disable - Admin tắt 2FA cho tài khoản khác (khi đổi/mất máy)
async function disableUser2FA(req, res) {
  try {
    const userId = Number(req.params.userId);
    const user = await db.queryOne('SELECT id, username FROM users WHERE id = ? LIMIT 1', [userId]);
    if (!user) {
      return res.status(404).json({ error: 'Không tìm thấy tài khoản' });
    }

    await db.execute('UPDATE users SET totp_enabled = 0, totp_secret = NULL WHERE id = ?', [userId]);

    await securityService.logAudit({
      req,
      action: 'USER_2FA_DISABLED',
      target: user.username,
    });

    return res.status(200).json({ message: `Đã tắt 2FA cho tài khoản ${user.username}` });
  } catch (err) {
    console.error('[SecurityController.disableUser2FA]', err);
    return res.status(500).json({ error: 'Lỗi tắt 2FA cho tài khoản' });
  }
}

// POST /api/security/dependency-audit - Quét lỗ hổng thư viện (npm audit - Ảnh 10)
async function runDependencyAudit(req, res) {
  try {
    const report = await auditScanService.runDependencyAudit();
    await securityService.logAudit({
      req,
      action: 'DEPENDENCY_AUDIT_RUN',
      target: 'package.json',
      details: { totalVulns: report.vulnerabilities?.total ?? 0 },
    });
    return res.status(200).json(report);
  } catch (err) {
    console.error('[SecurityController.runDependencyAudit]', err);
    return res.status(500).json({ error: 'Lỗi quét lỗ hổng thư viện' });
  }
}

// POST /api/security/incidents - Tạo báo cáo sự cố bảo mật (Ảnh 3 & PDF tr.17)
async function createIncident(req, res) {
  try {
    const { title, severity, description } = req.body || {};
    if (!title || !String(title).trim()) {
      return res.status(400).json({ error: 'Vui lòng nhập tiêu đề sự cố bảo mật' });
    }

    const validSeverities = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
    const sev = validSeverities.includes(String(severity || '').toUpperCase())
      ? String(severity).toUpperCase()
      : 'MEDIUM';

    const result = await db.execute(
      `INSERT INTO security_incidents (title, severity, description, reported_by, status)
       VALUES (?, ?, ?, ?, 'DETECTED')`,
      [String(title).trim(), sev, String(description || '').trim(), req.user.username]
    );

    await securityService.logAudit({
      req,
      action: 'INCIDENT_REPORTED',
      target: `incident#${result.insertId}`,
      details: { title: String(title).trim(), severity: sev },
    });

    return res.status(200).json({
      id: result.insertId,
      message: 'Đã ghi nhận sự cố bảo mật (Bước 1: Phát hiện ban đầu).',
    });
  } catch (err) {
    console.error('[SecurityController.createIncident]', err);
    return res.status(500).json({ error: 'Lỗi tạo báo cáo sự cố' });
  }
}

// PUT /api/security/incidents/:id - Cập nhật bước xử lý sự cố (6 bước Incident Response)
async function updateIncident(req, res) {
  try {
    const id = Number(req.params.id);
    const { status, resolution_notes } = req.body || {};
    const nextStatus = String(status || '').toUpperCase();

    if (!INCIDENT_STATUSES.includes(nextStatus)) {
      return res.status(400).json({ error: 'Trạng thái quy trình sự cố không hợp lệ' });
    }

    const result = await db.execute(
      'UPDATE security_incidents SET status = ?, resolution_notes = ? WHERE id = ?',
      [nextStatus, String(resolution_notes || '').trim(), id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Không tìm thấy sự cố' });
    }

    await securityService.logAudit({
      req,
      action: 'INCIDENT_UPDATED',
      target: `incident#${id}`,
      details: { status: nextStatus },
    });

    return res.status(200).json({ message: `Đã chuyển sự cố #${id} sang bước ${nextStatus}` });
  } catch (err) {
    console.error('[SecurityController.updateIncident]', err);
    return res.status(500).json({ error: 'Lỗi cập nhật sự cố' });
  }
}

// POST /api/security/backups - Tạo bản sao lưu DB mới
async function createBackup(req, res) {
  try {
    const result = await backupService.createBackup(req.user.username);
    await securityService.logAudit({
      req,
      action: 'DB_BACKUP_CREATED',
      target: result.fileName,
      details: { tablesCount: result.tablesCount, totalRows: result.totalRows },
    });
    return res.status(200).json({
      message: `Đã sao lưu thành công (${result.tablesCount} bảng, ${result.totalRows} dòng)`,
      backup: result,
    });
  } catch (err) {
    console.error('[SecurityController.createBackup]', err);
    return res.status(500).json({ error: err.message || 'Lỗi tạo bản sao lưu' });
  }
}

// PUT /api/security/backups/schedule - Cấu hình lịch sao lưu tự động định kỳ
async function updateBackupSchedule(req, res) {
  try {
    const { enabled, intervalHours } = req.body || {};
    const cfg = await backupService.setAutoBackupConfig({ enabled, intervalHours });
    await securityService.logAudit({
      req,
      action: 'AUTO_BACKUP_CONFIGURED',
      target: 'backup_scheduler',
      details: cfg,
    });
    return res.status(200).json({
      config: cfg,
      message: cfg.enabled
        ? `Đã bật sao lưu tự động mỗi ${cfg.intervalHours} giờ.`
        : 'Đã tắt sao lưu tự động.',
    });
  } catch (err) {
    return res.status(500).json({ error: 'Lỗi cấu hình lịch sao lưu tự động' });
  }
}

// POST /api/security/backups/verify-all - Kiểm tra toàn vẹn SHA-256 tất cả bản sao lưu
async function verifyAllBackups(req, res) {
  try {
    const result = await backupService.verifyAllBackups();
    return res.status(200).json({
      ...result,
      message: `Kiểm tra hoàn tất: ${result.validCount}/${result.total} bản sao lưu toàn vẹn (SHA-256 hợp lệ).`,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Lỗi kiểm tra toàn vẹn bản sao lưu' });
  }
}

// GET /api/security/backups/:fileName/download - Tải file sao lưu
async function downloadBackup(req, res) {
  try {
    const fullPath = backupService.getBackupFilePath(req.params.fileName);
    return res.download(fullPath);
  } catch (err) {
    return res.status(404).json({ error: err.message || 'Không tìm thấy file sao lưu' });
  }
}

// POST /api/security/backups/:fileName/restore - Phục hồi dữ liệu (có kiểm tra SHA-256)
async function restoreBackup(req, res) {
  try {
    const result = await backupService.restoreBackup(req.params.fileName);
    await securityService.logAudit({
      req,
      action: 'DB_BACKUP_RESTORED',
      target: result.fileName,
      details: result,
    });
    return res.status(200).json({
      message: `Đã phục hồi thành công ${result.restoredTablesCount} bảng (đã xác thực SHA-256).`,
      result,
    });
  } catch (err) {
    console.error('[SecurityController.restoreBackup]', err);
    return res.status(400).json({ error: err.message || 'Lỗi phục hồi dữ liệu' });
  }
}

// DELETE /api/security/backups/:fileName - Xóa bản sao lưu
async function deleteBackup(req, res) {
  try {
    await backupService.deleteBackup(req.params.fileName);
    await securityService.logAudit({
      req,
      action: 'DB_BACKUP_DELETED',
      target: req.params.fileName,
    });
    return res.status(200).json({ message: 'Đã xóa file sao lưu' });
  } catch (err) {
    return res.status(404).json({ error: err.message || 'Không tìm thấy file sao lưu' });
  }
}

module.exports = {
  getOverview,
  updateWafMode,
  exportSecurityLogsCsv,
  revokeAllMySessions,
  blockIp,
  unblockIp,
  clearSecurityLogs,
  getRawLogs,
  setup2FA,
  enable2FA,
  disable2FA,
  changePassword,
  toggleUserAccess,
  updateUserRole,
  setupUser2FA,
  enableUser2FA,
  disableUser2FA,
  runDependencyAudit,
  createIncident,
  updateIncident,
  createBackup,
  updateBackupSchedule,
  verifyAllBackups,
  downloadBackup,
  restoreBackup,
  deleteBackup,
};
