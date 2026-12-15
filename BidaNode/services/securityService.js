const fs = require('fs');
const path = require('path');
const db = require('../config/db');

const LOG_DIR = path.resolve(__dirname, '..', 'logs');
const ACCESS_LOG_FILE = path.join(LOG_DIR, 'access.log');
const SECURITY_LOG_FILE = path.join(LOG_DIR, 'security.log');

// Cache trạng thái WAF & IP bị chặn trong RAM để kiểm tra nhanh không tốn query mỗi request
const state = {
  wafMode: 'IPS', // 'IDS' (chỉ cảnh báo) | 'IPS' (chủ động chặn)
  blockedIps: new Map(), // ip -> { reason, expiresAt }
  violationTracker: new Map(), // ip -> [timestamps]
  io: null,
};

function ensureLogDir() {
  if (!fs.existsSync(LOG_DIR)) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
  }
}

function setSocketIO(io) {
  state.io = io;
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  let ip =
    (typeof forwarded === 'string' && forwarded.split(',')[0].trim()) ||
    req.ip ||
    req.socket?.remoteAddress ||
    '127.0.0.1';

  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  if (ip === '::1') {
    ip = '127.0.0.1';
  }
  return ip;
}

/**
 * Kiểm tra chính sách mật khẩu mạnh:
 * - Tối thiểu 12 ký tự
 * - Có chữ hoa, chữ thường, chữ số và ký tự đặc biệt
 */
function validateStrongPassword(password) {
  const pwd = String(password || '');
  if (pwd.length < 12) {
    return 'Mật khẩu phải có tối thiểu 12 ký tự.';
  }
  if (!/[A-Z]/.test(pwd)) {
    return 'Mật khẩu phải chứa ít nhất 1 chữ cái in hoa (A-Z).';
  }
  if (!/[a-z]/.test(pwd)) {
    return 'Mật khẩu phải chứa ít nhất 1 chữ cái thường (a-z).';
  }
  if (!/[0-9]/.test(pwd)) {
    return 'Mật khẩu phải chứa ít nhất 1 chữ số (0-9).';
  }
  if (!/[^A-Za-z0-9]/.test(pwd)) {
    return 'Mật khẩu phải chứa ít nhất 1 ký tự đặc biệt (!@#$%^&*...).';
  }
  return null;
}

/**
 * Tự động tạo các bảng và cột bảo mật nếu chưa tồn tại (tránh lỗi quên chạy SQL)
 */
async function initSecurityTables() {
  ensureLogDir();

  await db.execute(`
    CREATE TABLE IF NOT EXISTS security_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      ip_address VARCHAR(64) NOT NULL,
      method VARCHAR(16) NOT NULL,
      path VARCHAR(255) NOT NULL,
      attack_type VARCHAR(64) NOT NULL,
      payload TEXT NULL,
      action VARCHAR(24) NOT NULL DEFAULT 'ALERT',
      user_agent VARCHAR(255) NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_security_logs_created (created_at),
      INDEX idx_security_logs_ip (ip_address),
      INDEX idx_security_logs_type (attack_type)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NULL,
      username VARCHAR(100) NULL,
      role VARCHAR(32) NULL,
      action VARCHAR(100) NOT NULL,
      target VARCHAR(255) NULL,
      ip_address VARCHAR(64) NULL,
      details TEXT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_audit_logs_created (created_at),
      INDEX idx_audit_logs_user (username)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS blocked_ips (
      id INT AUTO_INCREMENT PRIMARY KEY,
      ip_address VARCHAR(64) NOT NULL UNIQUE,
      reason VARCHAR(255) NOT NULL,
      blocked_by VARCHAR(64) NOT NULL DEFAULT 'IPS_AUTO',
      expires_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS password_history (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_pwd_history_user (user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS security_incidents (
      id INT AUTO_INCREMENT PRIMARY KEY,
      title VARCHAR(200) NOT NULL,
      severity VARCHAR(24) NOT NULL DEFAULT 'MEDIUM',
      description TEXT NULL,
      reported_by VARCHAR(100) NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'DETECTED',
      resolution_notes TEXT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS revoked_tokens (
      id INT AUTO_INCREMENT PRIMARY KEY,
      jti VARCHAR(64) NOT NULL UNIQUE,
      user_id INT NULL,
      expires_at DATETIME NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_revoked_expires (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // Dọn các token đã hết hạn trong bảng revoked_tokens
  await db.execute('DELETE FROM revoked_tokens WHERE expires_at < NOW()').catch(() => {});

  // Bổ sung các cột bảo mật vào bảng users nếu chưa có
  const userColumns = [
    { name: 'totp_secret', ddl: 'VARCHAR(128) NULL' },
    { name: 'totp_enabled', ddl: 'TINYINT(1) NOT NULL DEFAULT 0' },
    { name: 'password_updated_at', ddl: 'DATETIME NULL' },
    { name: 'failed_login_attempts', ddl: 'INT NOT NULL DEFAULT 0' },
    { name: 'locked_until', ddl: 'DATETIME NULL' },
    { name: 'last_login_at', ddl: 'DATETIME NULL' },
    { name: 'last_login_ip', ddl: 'VARCHAR(64) NULL' },
    { name: 'token_valid_after', ddl: 'DATETIME NULL' },
  ];

  for (const col of userColumns) {
    const exists = await db.queryOne(
      `SELECT COUNT(*) AS cnt
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = ?`,
      [col.name]
    );
    if (!exists || Number(exists.cnt) === 0) {
      await db.execute(`ALTER TABLE users ADD COLUMN ${col.name} ${col.ddl}`);
    }
  }

  // Bổ sung cột qr_token vào bảng sessions để mỗi phiên chơi có 1 mã QR động riêng biệt
  const qrColExists = await db.queryOne(
    `SELECT COUNT(*) AS cnt
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sessions' AND COLUMN_NAME = 'qr_token'`
  );
  if (!qrColExists || Number(qrColExists.cnt) === 0) {
    await db.execute('ALTER TABLE sessions ADD COLUMN qr_token VARCHAR(64) NULL');
  }

  // Nạp chế độ IDS/IPS đã lưu (nếu bảng settings tồn tại)
  try {
    const setting = await db.queryOne(
      "SELECT value FROM settings WHERE `key` = 'security_waf_mode' LIMIT 1"
    );
    if (setting && (setting.value === 'IDS' || setting.value === 'IPS')) {
      state.wafMode = setting.value;
    }
  } catch {
    // Bỏ qua nếu bảng settings có cấu trúc khác
  }

  // Nạp danh sách IP đang bị chặn vào RAM
  await refreshBlockedIpsCache();
}

async function refreshBlockedIpsCache() {
  state.blockedIps.clear();
  try {
    const rows = await db.query(
      'SELECT ip_address, reason, expires_at FROM blocked_ips WHERE expires_at IS NULL OR expires_at > NOW()'
    );
    for (const row of rows) {
      state.blockedIps.set(row.ip_address, {
        reason: row.reason,
        expiresAt: row.expires_at ? new Date(row.expires_at) : null,
      });
    }
  } catch (err) {
    console.warn('[SecurityService] Không thể nạp blocked_ips:', err.message);
  }
}

function getWafMode() {
  return state.wafMode;
}

async function setWafMode(mode) {
  const normalized = String(mode || '').toUpperCase();
  if (normalized !== 'IDS' && normalized !== 'IPS') {
    throw new Error('Chế độ không hợp lệ (chỉ nhận IDS hoặc IPS)');
  }
  state.wafMode = normalized;

  try {
    await db.execute(
      "INSERT INTO settings (`key`, value) VALUES ('security_waf_mode', ?) ON DUPLICATE KEY UPDATE value = VALUES(value)",
      [normalized]
    );
  } catch {
    // Không làm gián đoạn nếu bảng settings chưa tồn tại
  }

  return normalized;
}

function isIpBlocked(ip) {
  const entry = state.blockedIps.get(ip);
  if (!entry) return null;
  if (entry.expiresAt && entry.expiresAt.getTime() <= Date.now()) {
    state.blockedIps.delete(ip);
    return null;
  }
  return entry;
}

async function blockIp(ip, reason, blockedBy = 'IPS_AUTO', durationMinutes = 15) {
  const cleanIp = String(ip || '').trim();
  if (!cleanIp) return;

  const expiresAt = durationMinutes
    ? new Date(Date.now() + durationMinutes * 60 * 1000)
    : null;

  state.blockedIps.set(cleanIp, { reason, expiresAt });

  try {
    await db.execute(
      `INSERT INTO blocked_ips (ip_address, reason, blocked_by, expires_at)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE reason = VALUES(reason), blocked_by = VALUES(blocked_by), expires_at = VALUES(expires_at)`,
      [cleanIp, reason, blockedBy, expiresAt]
    );
  } catch (err) {
    console.error('[SecurityService.blockIp]', err.message);
  }

  if (state.io) {
    state.io.emit('security:ip_blocked', {
      ip_address: cleanIp,
      reason,
      blocked_by: blockedBy,
      expires_at: expiresAt,
    });
  }
}

async function unblockIp(ip) {
  const cleanIp = String(ip || '').trim();
  state.blockedIps.delete(cleanIp);
  state.violationTracker.delete(cleanIp);

  await db.execute('DELETE FROM blocked_ips WHERE ip_address = ?', [cleanIp]);
}

/**
 * Ghi log truy cập chuẩn định dạng gần giống Apache Combined Log
 */
function writeAccessLog({ ip, method, url, statusCode, userAgent }) {
  ensureLogDir();
  const timestamp = new Date().toISOString();
  const line = `${ip} - - [${timestamp}] "${method} ${url} HTTP/1.1" ${statusCode} - "${userAgent || '-'}"\n`;
  fs.appendFile(ACCESS_LOG_FILE, line, () => {});
}

/**
 * Ghi sự kiện tấn công / cảnh báo IDS/IPS vào MySQL + file security.log + phát Socket.IO realtime
 */
async function logSecurityEvent({
  ip,
  method,
  path: reqPath,
  attackType,
  payload,
  action,
  userAgent,
}) {
  ensureLogDir();
  const safePayload = String(payload || '').slice(0, 1000);
  const safePath = String(reqPath || '').slice(0, 250);
  const safeUA = String(userAgent || '').slice(0, 250);

  const eventObj = {
    timestamp: new Date().toISOString(),
    ip_address: ip,
    method,
    path: safePath,
    attack_type: attackType,
    payload: safePayload,
    action,
    user_agent: safeUA,
  };

  fs.appendFile(SECURITY_LOG_FILE, `${JSON.stringify(eventObj)}\n`, () => {});

  try {
    await db.execute(
      `INSERT INTO security_logs (ip_address, method, path, attack_type, payload, action, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [ip, method, safePath, attackType, safePayload, action, safeUA]
    );
  } catch (err) {
    console.error('[SecurityService.logSecurityEvent]', err.message);
  }

  if (state.io) {
    state.io.emit('security:alert', eventObj);
  }
}

/**
 * Theo dõi số lần vi phạm WAF của 1 IP trong 10 phút; vượt ngưỡng (>= 5) sẽ tự khóa IP khi ở chế độ IPS
 */
async function recordViolationAndMaybeBlock(ip, attackType) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const recent = (state.violationTracker.get(ip) || []).filter((ts) => now - ts < windowMs);
  recent.push(now);
  state.violationTracker.set(ip, recent);

  if (state.wafMode === 'IPS' && recent.length >= 5) {
    await blockIp(
      ip,
      `Tự động chặn (IPS): phát hiện ${recent.length} lần tấn công (${attackType}) trong 10 phút`,
      'IPS_AUTO',
      15
    );
    return true;
  }
  return false;
}

/**
 * Ghi nhật ký thao tác người dùng / quản trị viên (Audit Log)
 */
async function logAudit({ req, user, action, target, details }) {
  const actor = user || req?.user || {};
  const ip = req ? getClientIp(req) : '127.0.0.1';
  const detailText =
    typeof details === 'string' ? details : details ? JSON.stringify(details).slice(0, 1000) : null;

  try {
    await db.execute(
      `INSERT INTO audit_logs (user_id, username, role, action, target, ip_address, details)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        actor.id || null,
        actor.username || 'anonymous',
        actor.role || 'guest',
        action,
        target || null,
        ip,
        detailText,
      ]
    );
  } catch (err) {
    console.error('[SecurityService.logAudit]', err.message);
  }
}

module.exports = {
  LOG_DIR,
  ACCESS_LOG_FILE,
  SECURITY_LOG_FILE,
  setSocketIO,
  getClientIp,
  validateStrongPassword,
  initSecurityTables,
  refreshBlockedIpsCache,
  getWafMode,
  setWafMode,
  isIpBlocked,
  blockIp,
  unblockIp,
  writeAccessLog,
  logSecurityEvent,
  recordViolationAndMaybeBlock,
  logAudit,
};
