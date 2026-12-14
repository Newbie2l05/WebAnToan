const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 3306,
  database: process.env.DB_NAME || 'billiard_club',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD ?? '',
  charset: 'utf8mb4',
  timezone: '+07:00',
  namedPlaceholders: true,
  decimalNumbers: true,
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_CONNECTION_LIMIT) || 10,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0,
  ...(process.env.DB_SSL === 'true'
    ? { ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: false } }
    : {}),
});

/**
 * Truy vấn trả về danh sách bản ghi (SELECT nhiều dòng)
 */
async function query(sql, params = {}) {
  const [rows] = await pool.execute(sql, params);
  return rows;
}

/**
 * Truy vấn trả về 1 bản ghi đầu tiên hoặc null
 */
async function queryOne(sql, params = {}) {
  const rows = await query(sql, params);
  return rows[0] || null;
}

/**
 * Thực thi INSERT / UPDATE / DELETE
 * Trả về { affectedRows, insertId, changedRows }
 */
async function execute(sql, params = {}) {
  const [result] = await pool.execute(sql, params);
  return result;
}

/**
 * Chạy nhiều câu SQL trong 1 transaction (tự commit/rollback)
 */
async function withTransaction(callback) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await callback(connection);
    await connection.commit();
    return result;
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}

/**
 * Kiểm tra kết nối MySQL và ép phiên làm việc dùng utf8mb4
 */
async function testConnection() {
  const connection = await pool.getConnection();
  try {
    await connection.query("SET NAMES 'utf8mb4' COLLATE 'utf8mb4_unicode_ci'");
    await connection.ping();
    return true;
  } finally {
    connection.release();
  }
}

module.exports = {
  pool,
  query,
  queryOne,
  execute,
  withTransaction,
  testConnection,
};
