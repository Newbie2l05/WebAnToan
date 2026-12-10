const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../config/db');

const BACKUP_DIR = path.resolve(__dirname, '..', 'backups');

// Các bảng nghiệp vụ cần sao lưu (loại trừ log tạm thời để file gọn nhẹ)
const EXCLUDED_TABLES = new Set(['security_logs', 'audit_logs']);

// Cấu hình Auto-Backup Scheduler
const autoBackupState = {
  enabled: false,
  intervalHours: 24,
  lastRunAt: null,
  timer: null,
};

function ensureBackupDir() {
  if (!fs.existsSync(BACKUP_DIR)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
  }
}

function computeSha256(dataObj) {
  return crypto.createHash('sha256').update(JSON.stringify(dataObj)).digest('hex');
}

function sanitizeBackupFileName(fileName) {
  const base = path.basename(String(fileName || ''));
  if (!/^backup-[0-9A-Za-z_-]+\.json$/.test(base)) {
    throw new Error('Tên file sao lưu không hợp lệ');
  }
  return base;
}

async function listBackups() {
  ensureBackupDir();
  const files = await fs.promises.readdir(BACKUP_DIR);
  const results = [];

  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const fullPath = path.join(BACKUP_DIR, file);
    try {
      const stat = await fs.promises.stat(fullPath);
      const raw = await fs.promises.readFile(fullPath, 'utf8');
      const parsed = JSON.parse(raw);
      const validHash = parsed?.meta?.sha256 === computeSha256(parsed?.data || {});

      results.push({
        fileName: file,
        sizeBytes: stat.size,
        createdAt: parsed?.meta?.createdAt || stat.mtime.toISOString(),
        createdBy: parsed?.meta?.createdBy || 'system',
        tablesCount: parsed?.meta?.tablesCount || 0,
        totalRows: parsed?.meta?.totalRows || 0,
        sha256: parsed?.meta?.sha256 || '',
        integrityValid: validHash,
      });
    } catch {
      // Bỏ qua file hỏng
    }
  }

  return results.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

async function createBackup(createdBy = 'admin') {
  ensureBackupDir();

  const tablesRows = await db.query(
    'SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = "BASE TABLE"'
  );

  const data = {};
  let totalRows = 0;

  for (const row of tablesRows) {
    const tableName = row.TABLE_NAME;
    if (EXCLUDED_TABLES.has(tableName)) continue;
    // Chỉ cho phép tên bảng an toàn
    if (!/^[a-zA-Z0-9_]+$/.test(tableName)) continue;

    const rows = await db.query(`SELECT * FROM \`${tableName}\``);
    data[tableName] = rows;
    totalRows += rows.length;
  }

  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours()
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

  const fileName = `backup-${stamp}.json`;
  const sha256 = computeSha256(data);

  const payload = {
    meta: {
      version: '1.0',
      database: process.env.DB_NAME || 'billiard_club',
      createdAt: now.toISOString(),
      createdBy,
      tablesCount: Object.keys(data).length,
      totalRows,
      sha256,
    },
    data,
  };

  const fullPath = path.join(BACKUP_DIR, fileName);
  await fs.promises.writeFile(fullPath, JSON.stringify(payload, null, 2), 'utf8');

  return {
    fileName,
    ...payload.meta,
    integrityValid: true,
  };
}

async function restoreBackup(fileName) {
  ensureBackupDir();
  const safeName = sanitizeBackupFileName(fileName);
  const fullPath = path.join(BACKUP_DIR, safeName);

  if (!fs.existsSync(fullPath)) {
    throw new Error('Không tìm thấy file sao lưu');
  }

  const raw = await fs.promises.readFile(fullPath, 'utf8');
  const parsed = JSON.parse(raw);

  if (!parsed?.data || !parsed?.meta?.sha256) {
    throw new Error('Định dạng file sao lưu không hợp lệ');
  }

  const actualHash = computeSha256(parsed.data);
  if (actualHash !== parsed.meta.sha256) {
    throw new Error('CẢNH BÁO: Mã kiểm tra toàn vẹn SHA-256 không khớp! File sao lưu có thể đã bị chỉnh sửa.');
  }

  const restoredTables = [];

  await db.withTransaction(async (conn) => {
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    try {
      for (const [tableName, rows] of Object.entries(parsed.data)) {
        if (!/^[a-zA-Z0-9_]+$/.test(tableName)) continue;
        if (EXCLUDED_TABLES.has(tableName)) continue;

        await conn.query(`DELETE FROM \`${tableName}\``);

        if (Array.isArray(rows) && rows.length > 0) {
          const columns = Object.keys(rows[0]).filter((c) => /^[a-zA-Z0-9_]+$/.test(c));
          if (columns.length === 0) continue;

          const colSql = columns.map((c) => `\`${c}\``).join(', ');
          const placeholders = columns.map(() => '?').join(', ');
          const insertSql = `INSERT INTO \`${tableName}\` (${colSql}) VALUES (${placeholders})`;

          for (const row of rows) {
            const values = columns.map((c) => {
              const val = row[c];
              // Chuẩn hóa ISO datetime string về dạng MySQL DATETIME nếu cần
              if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(val)) {
                return val.slice(0, 19).replace('T', ' ');
              }
              return val === undefined ? null : val;
            });
            await conn.execute(insertSql, values);
          }
        }
        restoredTables.push(tableName);
      }
    } finally {
      await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    }
  });

  return {
    fileName: safeName,
    restoredTablesCount: restoredTables.length,
    sha256Verified: true,
  };
}

function getBackupFilePath(fileName) {
  ensureBackupDir();
  const safeName = sanitizeBackupFileName(fileName);
  const fullPath = path.join(BACKUP_DIR, safeName);
  if (!fs.existsSync(fullPath)) {
    throw new Error('Không tìm thấy file sao lưu');
  }
  return fullPath;
}

async function deleteBackup(fileName) {
  const fullPath = getBackupFilePath(fileName);
  await fs.promises.unlink(fullPath);
}

/**
 * Kiểm tra toàn vẹn SHA-256 cho tất cả các bản sao lưu hiện có
 */
async function verifyAllBackups() {
  const list = await listBackups();
  const validCount = list.filter((b) => b.integrityValid).length;
  return {
    total: list.length,
    validCount,
    corruptedCount: list.length - validCount,
    backups: list,
  };
}

function getAutoBackupConfig() {
  return {
    enabled: autoBackupState.enabled,
    intervalHours: autoBackupState.intervalHours,
    lastRunAt: autoBackupState.lastRunAt,
  };
}

function restartAutoBackupTimer() {
  if (autoBackupState.timer) {
    clearInterval(autoBackupState.timer);
    autoBackupState.timer = null;
  }
  if (!autoBackupState.enabled) return;

  const ms = Math.max(1, Number(autoBackupState.intervalHours) || 24) * 60 * 60 * 1000;
  autoBackupState.timer = setInterval(async () => {
    try {
      await createBackup('AUTO_SCHEDULER');
      autoBackupState.lastRunAt = new Date().toISOString();
      // Giữ tối đa 20 bản sao lưu gần nhất
      const all = await listBackups();
      if (all.length > 20) {
        for (const old of all.slice(20)) {
          await deleteBackup(old.fileName).catch(() => {});
        }
      }
      console.log('[BackupService] Đã thực hiện sao lưu tự động định kỳ.');
    } catch (err) {
      console.error('[BackupService] Lỗi sao lưu tự động:', err.message);
    }
  }, ms);
}

async function initAutoBackupFromDb() {
  try {
    const row = await db.queryOne(
      "SELECT value FROM settings WHERE `key` = 'security_auto_backup' LIMIT 1"
    );
    if (row && row.value) {
      const cfg = JSON.parse(row.value);
      autoBackupState.enabled = Boolean(cfg.enabled);
      autoBackupState.intervalHours = Math.max(1, Number(cfg.intervalHours) || 24);
      restartAutoBackupTimer();
    }
  } catch {
    // Bỏ qua nếu chưa có cấu hình
  }
}

async function setAutoBackupConfig({ enabled, intervalHours }) {
  autoBackupState.enabled = Boolean(enabled);
  autoBackupState.intervalHours = Math.max(1, Math.min(720, Number(intervalHours) || 24));
  restartAutoBackupTimer();

  try {
    await db.execute(
      "INSERT INTO settings (`key`, value) VALUES ('security_auto_backup', ?) ON DUPLICATE KEY UPDATE value = VALUES(value)",
      [JSON.stringify({ enabled: autoBackupState.enabled, intervalHours: autoBackupState.intervalHours })]
    );
  } catch {
    // Bỏ qua lỗi lưu settings nếu bảng khác cấu trúc
  }

  return getAutoBackupConfig();
}

module.exports = {
  BACKUP_DIR,
  listBackups,
  createBackup,
  restoreBackup,
  getBackupFilePath,
  deleteBackup,
  verifyAllBackups,
  getAutoBackupConfig,
  initAutoBackupFromDb,
  setAutoBackupConfig,
};
