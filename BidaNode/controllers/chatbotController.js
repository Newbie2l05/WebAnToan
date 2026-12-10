const db = require('../config/db');
const realtime = require('../services/realtimeService');

// Parse chuỗi giờ như "19:00" hoặc "mai 19:00" sang Date local
function resolveReservationDateTime(rawTime) {
  if (!rawTime || !String(rawTime).trim()) return null;

  const raw = String(rawTime).trim().toLowerCase();
  const isTomorrow = raw.includes('mai') || raw.includes('ngay mai');
  const timeOnly = raw.replace(/ngay/g, '').replace(/mai/g, '').trim();

  const match = timeOnly.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;

  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

  const now = new Date();
  const resTime = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);

  if (isTomorrow || resTime.getTime() < now.getTime() - 5 * 60 * 1000) {
    resTime.setDate(resTime.getDate() + 1);
  }

  const normalizedTime = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  const dateYmd = `${resTime.getFullYear()}-${String(resTime.getMonth() + 1).padStart(2, '0')}-${String(resTime.getDate()).padStart(2, '0')}`;
  const dateDm = `${String(resTime.getDate()).padStart(2, '0')}/${String(resTime.getMonth() + 1).padStart(2, '0')}`;

  return { reservationTime: resTime, normalizedTime, dateYmd, dateDm };
}

function resolvePreferredType(reqBody) {
  if (String(reqBody.preferred_type || '').toLowerCase() === 'vip') return 'vip';
  if (String(reqBody.preferred_type || '').toLowerCase() === 'standard') return 'standard';
  if (reqBody.budget_per_hour !== undefined && reqBody.budget_per_hour !== null) {
    const budget = Number(reqBody.budget_per_hour);
    if (budget < 50000) return 'standard';
    return budget >= 100000 ? 'vip' : 'standard';
  }
  return Number(reqBody.people || 0) >= 4 ? 'vip' : 'standard';
}

// GET /api/check-availability?time=19:00 - Kiểm tra bàn trống theo khung giờ
async function checkAvailability(req, res) {
  try {
    const resolved = resolveReservationDateTime(req.query.time);
    if (!resolved) {
      return res.status(400).json({ error: 'time không hợp lệ. Ví dụ: 19:00' });
    }

    const row = await db.queryOne(
      `SELECT COUNT(*) AS cnt
       FROM \`tables\` t
       WHERE t.active = 1
         AND t.status = 'available'
         AND NOT EXISTS (
           SELECT 1
           FROM reservations r
           WHERE r.table_id = t.id
             AND r.status = 'pending'
             AND DATE(r.reserved_time) = DATE(?)
             AND TIME_FORMAT(r.reserved_time, '%H:%i') = TIME_FORMAT(?, '%H:%i')
         )`,
      [resolved.reservationTime, resolved.reservationTime]
    );

    const count = Number(row?.cnt || 0);
    return res.status(200).json({
      available: count > 0,
      tables: count,
      time: resolved.normalizedTime,
      date: resolved.dateYmd,
    });
  } catch (err) {
    console.error('[ChatbotController.checkAvailability]', err);
    return res.status(500).json({ error: 'Lỗi kiểm tra bàn trống' });
  }
}

// POST /api/book-table - Đặt bàn nhanh qua chatbot
async function bookTable(req, res) {
  try {
    const body = req.body || {};
    const resolved = resolveReservationDateTime(body.time);
    if (!resolved) {
      return res.status(400).json({ error: 'time không hợp lệ. Ví dụ: 19:00 hoặc mai 19:00' });
    }

    const people = Number(body.people);
    if (!people || people <= 0) {
      return res.status(400).json({ error: 'people phải lớn hơn 0' });
    }

    const preferredType = resolvePreferredType(body);
    const budgetPerHour =
      body.budget_per_hour !== undefined && body.budget_per_hour !== null
        ? Number(body.budget_per_hour)
        : null;
    const requestedTableName = body.table_name?.trim() || null;
    const requestedPattern = requestedTableName ? `%${requestedTableName}%` : null;
    const isFuture = resolved.reservationTime.getTime() > Date.now() + 30 * 60 * 1000;

    let bookedTable = null;

    await db.withTransaction(async (connection) => {
      const [tables] = await connection.execute(
        `SELECT t.*
         FROM \`tables\` t
         WHERE t.active = 1
           AND (? = 1 OR t.status = 'available')
           AND (? IS NULL OR t.name LIKE ?)
           AND NOT EXISTS (
             SELECT 1
             FROM reservations r
             WHERE r.table_id = t.id
               AND r.status = 'pending'
               AND DATE(r.reserved_time) = DATE(?)
               AND TIME_FORMAT(r.reserved_time, '%H:%i') = TIME_FORMAT(?, '%H:%i')
           )
         ORDER BY
           CASE
             WHEN ? IS NOT NULL THEN 0
             WHEN ? IS NOT NULL AND t.type = ? THEN 0
             WHEN ? IS NOT NULL THEN 1
             ELSE 0
           END,
           CASE
             WHEN ? IS NOT NULL AND t.price_per_hour <= ? THEN 0
             WHEN ? IS NOT NULL THEN 1
             ELSE 0
           END,
           t.position_order,
           t.id
         LIMIT 1`,
        [
          isFuture ? 1 : 0,
          requestedTableName,
          requestedPattern,
          resolved.reservationTime,
          resolved.reservationTime,
          requestedTableName,
          preferredType,
          preferredType,
          preferredType,
          budgetPerHour,
          budgetPerHour,
          budgetPerHour,
        ]
      );

      bookedTable = tables[0] || null;
      if (!bookedTable) return;

      const customerName = body.customer_name?.trim() || `Khách chatbot (${people} người)`;
      const note = `Đặt qua chatbot cho ${people} người`;

      await connection.execute(
        `INSERT INTO reservations (table_id, customer_name, reserved_time, note, created_by)
         VALUES (?, ?, ?, ?, ?)`,
        [bookedTable.id, customerName, resolved.reservationTime, note, req.user.id]
      );

      if (!isFuture) {
        await connection.execute("UPDATE `tables` SET status = 'reserved' WHERE id = ?", [
          bookedTable.id,
        ]);
      }
    });

    if (!bookedTable) {
      if (requestedTableName) {
        return res.status(200).json({
          success: false,
          message: `${requestedTableName} đã được đặt trước rồi hoặc không khả dụng lúc ${resolved.normalizedTime} ngày ${resolved.dateDm}. Bạn chọn bàn khác nhé!`,
        });
      }
      return res.status(200).json({
        success: false,
        message: `Hiện không còn bàn trống lúc ${resolved.normalizedTime} ngày ${resolved.dateDm}`,
      });
    }

    realtime.emitTableUpdated(req, bookedTable.id);
    return res.status(200).json({
      success: true,
      message: `Đã đặt ${bookedTable.name} lúc ${resolved.normalizedTime} ngày ${resolved.dateDm}`,
      table_id: bookedTable.id,
      table_name: bookedTable.name,
      table_type: bookedTable.type,
      price_per_hour: bookedTable.price_per_hour,
      reserved_time: resolved.reservationTime,
    });
  } catch (err) {
    console.error('[ChatbotController.bookTable]', err);
    return res.status(500).json({ error: 'Lỗi đặt bàn qua chatbot' });
  }
}

// GET /api/chatbot/prices - Bảng giá theo loại bàn
async function getPrices(req, res) {
  try {
    const prices = await db.query(`
      SELECT type, MIN(price_per_hour) AS min_price, MAX(price_per_hour) AS max_price, COUNT(*) AS total_tables
      FROM \`tables\`
      WHERE active = 1
      GROUP BY type
      ORDER BY type
    `);
    return res.status(200).json(prices);
  } catch (err) {
    console.error('[ChatbotController.getPrices]', err);
    return res.status(500).json({ error: 'Lỗi lấy bảng giá' });
  }
}

// GET /api/chatbot/status - Trạng thái quán & danh sách bàn đang chơi
async function getStatus(req, res) {
  try {
    const [totalRow, availRow, playingRow, reservedRow, activeSessions] = await Promise.all([
      db.queryOne('SELECT COUNT(*) AS cnt FROM `tables` WHERE active = 1'),
      db.queryOne("SELECT COUNT(*) AS cnt FROM `tables` WHERE status = 'available' AND active = 1"),
      db.queryOne("SELECT COUNT(*) AS cnt FROM `tables` WHERE status = 'playing' AND active = 1"),
      db.queryOne("SELECT COUNT(*) AS cnt FROM `tables` WHERE status = 'reserved' AND active = 1"),
      db.query(`
        SELECT t.name AS table_name, t.type AS table_type, s.start_time,
               TIMESTAMPDIFF(MINUTE, s.start_time, NOW()) AS minutes_played
        FROM sessions s
        JOIN \`tables\` t ON s.table_id = t.id
        WHERE s.status = 'active'
        ORDER BY s.start_time
      `),
    ]);

    return res.status(200).json({
      total: Number(totalRow.cnt || 0),
      available: Number(availRow.cnt || 0),
      playing: Number(playingRow.cnt || 0),
      reserved: Number(reservedRow.cnt || 0),
      active_sessions: activeSessions,
    });
  } catch (err) {
    console.error('[ChatbotController.getStatus]', err);
    return res.status(500).json({ error: 'Lỗi lấy trạng thái quán' });
  }
}

// GET /api/chatbot/revenue - Doanh thu nhanh cho chatbot
async function getRevenue(req, res) {
  try {
    const [todayRow, monthRow, sessionsRow, completedRow] = await Promise.all([
      db.queryOne(
        'SELECT COALESCE(SUM(total_amount), 0) AS total FROM payments WHERE DATE(created_at) = CURDATE()'
      ),
      db.queryOne(
        'SELECT COALESCE(SUM(total_amount), 0) AS total FROM payments WHERE MONTH(created_at) = MONTH(CURDATE()) AND YEAR(created_at) = YEAR(CURDATE())'
      ),
      db.queryOne('SELECT COUNT(*) AS cnt FROM sessions WHERE DATE(created_at) = CURDATE()'),
      db.queryOne(
        "SELECT COUNT(*) AS cnt FROM sessions WHERE DATE(created_at) = CURDATE() AND status = 'completed'"
      ),
    ]);

    return res.status(200).json({
      revenue_today: Number(todayRow.total || 0),
      revenue_month: Number(monthRow.total || 0),
      sessions_today: Number(sessionsRow.cnt || 0),
      completed_today: Number(completedRow.cnt || 0),
    });
  } catch (err) {
    console.error('[ChatbotController.getRevenue]', err);
    return res.status(500).json({ error: 'Lỗi lấy doanh thu' });
  }
}

// GET /api/chatbot/menu?q=... - Tìm món trong menu cho chatbot
async function getMenu(req, res) {
  try {
    const q = req.query.q ? String(req.query.q).trim() : '';
    let items;

    if (q) {
      items = await db.query(
        `SELECT mi.name, mi.price, mi.unit, mc.name AS category
         FROM menu_items mi
         JOIN menu_categories mc ON mi.category_id = mc.id
         WHERE mi.active = 1 AND mc.active = 1 AND mi.name LIKE ?
         ORDER BY mc.sort_order, mi.name
         LIMIT 20`,
        [`%${q}%`]
      );
    } else {
      items = await db.query(`
        SELECT mi.name, mi.price, mi.unit, mc.name AS category
        FROM menu_items mi
        JOIN menu_categories mc ON mi.category_id = mc.id
        WHERE mi.active = 1 AND mc.active = 1
        ORDER BY mc.sort_order, mi.name
        LIMIT 30
      `);
    }

    return res.status(200).json(items);
  } catch (err) {
    console.error('[ChatbotController.getMenu]', err);
    return res.status(500).json({ error: 'Lỗi tìm kiếm menu' });
  }
}

module.exports = {
  checkAvailability,
  bookTable,
  getPrices,
  getStatus,
  getRevenue,
  getMenu,
};
