const crypto = require('crypto');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';

  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return output;
}

function base32Decode(str) {
  const clean = String(str || '')
    .toUpperCase()
    .replace(/=+$/, '')
    .replace(/[^A-Z2-7]/g, '');

  let bits = 0;
  let value = 0;
  const bytes = [];

  for (const char of clean) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

/**
 * Sinh khóa bí mật Base32 (20 bytes = 160 bit theo chuẩn RFC 4226 / RFC 6238)
 */
function generateSecret(lengthBytes = 20) {
  return base32Encode(crypto.randomBytes(lengthBytes));
}

/**
 * Tính mã TOTP 6 chữ số tại thời điểm counter
 */
function generateTOTPAt(secret, counter) {
  const key = base32Decode(secret);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter), 0);

  const hmac = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  return String(binary % 1000000).padStart(6, '0');
}

/**
 * Xác thực mã TOTP 6 chữ số (cho phép lệch ±1 khung 30 giây)
 */
function verifyToken(secret, token, window = 1, stepSeconds = 30) {
  const cleanToken = String(token || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(cleanToken) || !secret) {
    return false;
  }

  const currentCounter = Math.floor(Date.now() / 1000 / stepSeconds);
  for (let delta = -window; delta <= window; delta += 1) {
    const expected = generateTOTPAt(secret, currentCounter + delta);
    const a = Buffer.from(expected);
    const b = Buffer.from(cleanToken);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return true;
    }
  }

  return false;
}

/**
 * Tạo URI chuẩn otpauth:// để hiển thị mã QR cho Google Authenticator / Authy
 */
function buildOtpAuthUrl(accountName, secret, issuer = '99BilliardClub') {
  const label = encodeURIComponent(`${issuer}:${accountName}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

module.exports = {
  generateSecret,
  verifyToken,
  buildOtpAuthUrl,
};
