const securityService = require('../services/securityService');

// Các mẫu nhận diện tấn công Web (Signature-based WAF giống Snort/ModSecurity)
const SENSITIVE_PATH_PATTERNS = [
  /\/\.env/i,
  /\/\.git/i,
  /\/wp-admin/i,
  /\/wp-login/i,
  /\/phpmyadmin/i,
  /\/phpinfo/i,
  /\.\.[/\\]/,
  /%2e%2e(%2f|%5c)/i,
  /\/etc\/passwd/i,
  /\/config\.php/i,
];

const SQLI_PATTERNS = [
  /('\s*or\s*'?\d+'?\s*=\s*'?\d+)/i,
  /(\bor\b\s+\d+\s*=\s*\d+\s*(--|#)?)/i,
  /(\bunion\b\s+(all\s+)?\bselect\b)/i,
  /(;\s*(drop|delete|truncate|alter|update)\s+\btable\b)/i,
  /(\bsleep\s*\(\s*\d+\s*\))/i,
  /(\bbenchmark\s*\()/i,
  /(';\s*--)/i,
];

const XSS_PATTERNS = [
  /<\s*script\b[^>]*>/i,
  /<\/\s*script\s*>/i,
  /javascript\s*:/i,
  /\bon(error|load|click|mouseover|focus)\s*=/i,
  /<\s*iframe\b/i,
  /<\s*svg\b[^>]*\bon\w+\s*=/i,
];

// Không quét payload trên file tĩnh hoặc endpoint quản trị an ninh
function isStaticAsset(urlPath) {
  return /\.(css|js|png|jpg|jpeg|gif|webp|ico|svg|woff2?|ttf|map)$/i.test(urlPath);
}

function collectInspectableStrings(req) {
  const parts = [];

  if (req.originalUrl) {
    try {
      parts.push(decodeURIComponent(req.originalUrl));
    } catch {
      parts.push(req.originalUrl);
    }
  }

  if (req.body && typeof req.body === 'object') {
    const clone = { ...req.body };
    // Không lộ mật khẩu vào log payload
    if ('password' in clone) clone.password = '[REDACTED]';
    if ('currentPassword' in clone) clone.currentPassword = '[REDACTED]';
    if ('newPassword' in clone) clone.newPassword = '[REDACTED]';
    parts.push(JSON.stringify(clone));
  }

  return parts.join(' ');
}

function detectAttack(req) {
  let decodedUrl = req.originalUrl || '';
  try {
    decodedUrl = decodeURIComponent(decodedUrl);
  } catch {
    // Giữ nguyên nếu URL encode không hợp lệ
  }

  // 1. Quét file/thư mục nhạy cảm & Path Traversal
  for (const regex of SENSITIVE_PATH_PATTERNS) {
    if (regex.test(decodedUrl)) {
      return {
        attackType: 'SENSITIVE_FILE_SCAN',
        matched: decodedUrl,
        message: 'Phát hiện hành vi dò quét file nhạy cảm hoặc Path Traversal.',
      };
    }
  }

  const combined = collectInspectableStrings(req);

  // 2. SQL Injection
  for (const regex of SQLI_PATTERNS) {
    const match = combined.match(regex);
    if (match) {
      return {
        attackType: 'SQL_INJECTION',
        matched: match[0],
        message: 'Phát hiện nghi vấn tấn công SQL Injection.',
      };
    }
  }

  // 3. Cross-Site Scripting (XSS)
  for (const regex of XSS_PATTERNS) {
    const match = combined.match(regex);
    if (match) {
      return {
        attackType: 'XSS',
        matched: match[0],
        message: 'Phát hiện nghi vấn tấn công Cross-Site Scripting (XSS).',
      };
    }
  }

  return null;
}

// Theo dõi kết nối đồng thời & burst flood theo IP (Phòng chống DDoS)
const activeConnectionsByIp = new Map();
const burstTrackerByIp = new Map();
const MAX_CONCURRENT_PER_IP = Number(process.env.DDOS_MAX_CONCURRENT) || 20;
const MAX_BURST_PER_10S = Number(process.env.DDOS_MAX_BURST_10S) || 60;
const MAX_AUTH_BURST_PER_10S = Number(process.env.DDOS_MAX_AUTH_BURST_10S) || 180;

/**
 * Làm sạch đầu vào (Input Sanitization): loại bỏ null byte và chặn Prototype Pollution
 */
function sanitizeObject(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return obj;
  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeObject(item, depth + 1));
  }
  const dangerousKeys = new Set(['__proto__', 'constructor', 'prototype']);
  for (const key of Object.keys(obj)) {
    if (dangerousKeys.has(key)) {
      delete obj[key];
      continue;
    }
    const val = obj[key];
    if (typeof val === 'string') {
      obj[key] = val.replace(/\0/g, '');
    } else if (val && typeof val === 'object') {
      sanitizeObject(val, depth + 1);
    }
  }
  return obj;
}

function inputSanitizer(req, res, next) {
  if (req.body && typeof req.body === 'object') sanitizeObject(req.body);
  if (req.query && typeof req.query === 'object') sanitizeObject(req.query);
  if (req.params && typeof req.params === 'object') sanitizeObject(req.params);
  next();
}

/**
 * Middleware Phòng chống DDoS: giới hạn kết nối đồng thời/IP & phát hiện Burst Flood
 */
async function ddosProtection(req, res, next) {
  if (isStaticAsset(req.path)) return next();

  const ip = securityService.getClientIp(req);
  const mode = securityService.getWafMode();
  const isSecurityAdminRoute = req.path.startsWith('/api/security');

  if (isSecurityAdminRoute) return next();

  // 1. Giới hạn số kết nối đồng thời theo IP (tương tự iptables connlimit)
  const currentConn = (activeConnectionsByIp.get(ip) || 0) + 1;
  activeConnectionsByIp.set(ip, currentConn);
  let cleaned = false;
  const release = () => {
    if (cleaned) return;
    cleaned = true;
    const left = (activeConnectionsByIp.get(ip) || 1) - 1;
    if (left <= 0) activeConnectionsByIp.delete(ip);
    else activeConnectionsByIp.set(ip, left);
  };
  res.on('finish', release);
  res.on('close', release);

  if (currentConn > MAX_CONCURRENT_PER_IP) {
    const action = mode === 'IPS' ? 'BLOCKED' : 'ALERT';
    await securityService.logSecurityEvent({
      ip,
      method: req.method,
      path: req.originalUrl,
      attackType: 'DDOS_CONNLIMIT',
      payload: `Vượt giới hạn ${MAX_CONCURRENT_PER_IP} kết nối đồng thời (hiện tại: ${currentConn})`,
      action,
      userAgent: req.headers['user-agent'] || '',
    });
    if (mode === 'IPS') {
      return res.status(429).json({
        error: '[Anti-DDoS] Quá nhiều kết nối đồng thời từ IP của bạn.',
        attack_type: 'DDOS_CONNLIMIT',
      });
    }
  }

  // 2. Phát hiện Burst Flood (nhiều request dồn dập trong 10 giây)
  const now = Date.now();
  const hasBearerAuth = typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ');
  const threshold = hasBearerAuth ? MAX_AUTH_BURST_PER_10S : MAX_BURST_PER_10S;
  const recent = (burstTrackerByIp.get(ip) || []).filter((ts) => now - ts < 10000);
  recent.push(now);
  burstTrackerByIp.set(ip, recent);

  if (recent.length > threshold) {
    const action = mode === 'IPS' ? 'BLOCKED' : 'ALERT';
    // Chỉ ghi log ở mốc vừa vượt hoặc mỗi 5 request để tránh spam DB
    if (recent.length === threshold + 1 || recent.length % 5 === 0) {
      await securityService.logSecurityEvent({
        ip,
        method: req.method,
        path: req.originalUrl,
        attackType: 'DDOS_FLOOD',
        payload: `Gửi dồn dập ${recent.length} yêu cầu trong 10 giây (ngưỡng: ${threshold})`,
        action,
        userAgent: req.headers['user-agent'] || '',
      });
    }
    if (mode === 'IPS') {
      return res.status(429).json({
        error: `[Anti-DDoS/IPS] Phát hiện lưu lượng bất thường (${recent.length} req/10s). Yêu cầu bị từ chối!`,
        attack_type: 'DDOS_FLOOD',
      });
    }
  }

  return next();
}

/**
 * Middleware ghi Access Log (định dạng giống Apache) cho toàn bộ request
 */
function accessLogger(req, res, next) {
  const ip = securityService.getClientIp(req);
  const userAgent = req.headers['user-agent'] || '-';

  res.on('finish', () => {
    if (!isStaticAsset(req.path)) {
      securityService.writeAccessLog({
        ip,
        method: req.method,
        url: req.originalUrl,
        statusCode: res.statusCode,
        userAgent,
      });
    }
  });

  next();
}

/**
 * Middleware WAF + IDS/IPS:
 * - Chế độ IPS: Chặn IP trong blacklist & chặn trực tiếp payload độc hại (HTTP 403), tự động khóa IP nếu vi phạm nhiều lần
 * - Chế độ IDS: Chỉ ghi log + cảnh báo realtime, không chặn request (đúng lý thuyết IDS vs IPS)
 */
async function wafMiddleware(req, res, next) {
  if (isStaticAsset(req.path)) {
    return next();
  }

  const ip = securityService.getClientIp(req);
  const mode = securityService.getWafMode();
  const isSecurityAdminRoute = req.path.startsWith('/api/security');

  // Kiểm tra IP Blacklist (cho phép Admin gọi /api/security để tự gỡ chặn khi demo trên localhost)
  const blocked = securityService.isIpBlocked(ip);
  if (blocked && mode === 'IPS' && !isSecurityAdminRoute) {
    return res.status(403).json({
      error: `IP của bạn (${ip}) đang bị tường lửa IPS tạm chặn. Lý do: ${blocked.reason}`,
      code: 'IP_BLOCKED',
    });
  }

  // Bỏ qua quét WAF cho API quản trị an ninh của admin
  if (isSecurityAdminRoute) {
    return next();
  }

  const detection = detectAttack(req);
  if (!detection) {
    return next();
  }

  const action = mode === 'IPS' ? 'BLOCKED' : 'ALERT';

  await securityService.logSecurityEvent({
    ip,
    method: req.method,
    path: req.originalUrl,
    attackType: detection.attackType,
    payload: detection.matched,
    action,
    userAgent: req.headers['user-agent'] || '',
  });

  if (mode === 'IPS') {
    await securityService.recordViolationAndMaybeBlock(ip, detection.attackType);
    return res.status(403).json({
      error: `[WAF/IPS] Yêu cầu bị từ chối: ${detection.message}`,
      attack_type: detection.attackType,
      mode: 'IPS',
    });
  }

  // Chế độ IDS: chỉ cảnh báo và cho qua để theo dõi
  res.setHeader('X-IDS-Alert', detection.attackType);
  return next();
}

module.exports = {
  accessLogger,
  inputSanitizer,
  ddosProtection,
  wafMiddleware,
};
