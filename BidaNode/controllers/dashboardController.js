const db = require('../config/db');

// Định dạng Date sang YYYY-MM-DD theo giờ local
function formatDateYMD(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// Định dạng Date sang dd/MM cho biểu đồ doanh thu 7 ngày
function formatDateDM(date) {
  const d = String(date.getDate()).padStart(2, '0');
  const m = String(date.getMonth() + 1).padStart(2, '0');
  return `${d}/${m}`;
}

// Làm tròn số theo số chữ số thập phân
function roundDecimal(val, decimals = 1) {
  const factor = 10 ** decimals;
  return Math.round((Number(val) + Number.EPSILON) * factor) / factor;
}

// GET /api/dashboard - Dữ liệu tổng quan cho trang Dashboard
async function getDashboard(req, res) {
  try {
    const [
      totalTablesRow,
      playingTablesRow,
      reservedTablesRow,
      availableTablesRow,
      revenueTodayRow,
      revenueMonthRow,
      topItems,
      recentSessions,
      statusBreakdown,
      tableTypeBreakdown,
      paymentMethodBreakdown,
      revenueRows,
    ] = await Promise.all([
      db.queryOne('SELECT COUNT(*) AS cnt FROM `tables` WHERE active = 1'),
      db.queryOne("SELECT COUNT(*) AS cnt FROM `tables` WHERE status = 'playing' AND active = 1"),
      db.queryOne("SELECT COUNT(*) AS cnt FROM `tables` WHERE status = 'reserved' AND active = 1"),
      db.queryOne("SELECT COUNT(*) AS cnt FROM `tables` WHERE status = 'available' AND active = 1"),
      db.queryOne(
        'SELECT COALESCE(SUM(total_amount), 0) AS total FROM payments WHERE DATE(created_at) = CURDATE()'
      ),
      db.queryOne(
        'SELECT COALESCE(SUM(total_amount), 0) AS total FROM payments WHERE MONTH(created_at) = MONTH(CURDATE()) AND YEAR(created_at) = YEAR(CURDATE())'
      ),
      db.query(`
        SELECT mi.name AS item_name, SUM(oi.quantity) AS total_qty, SUM(oi.subtotal) AS total_revenue
        FROM order_items oi
        JOIN orders o ON oi.order_id = o.id
        JOIN menu_items mi ON mi.id = oi.menu_item_id
        WHERE o.status = 'completed' AND mi.active = 1
        GROUP BY mi.id, mi.name
        ORDER BY total_qty DESC, total_revenue DESC
        LIMIT 5
      `),
      db.query(`
        SELECT s.*, t.name AS table_name
        FROM sessions s
        JOIN \`tables\` t ON s.table_id = t.id
        ORDER BY s.created_at DESC
        LIMIT 10
      `),
      db.query(`
        SELECT status AS label, COUNT(*) AS value
        FROM \`tables\`
        WHERE active = 1
        GROUP BY status
      `),
      db.query(`
        SELECT type AS label, COUNT(*) AS value
        FROM \`tables\`
        WHERE active = 1
        GROUP BY type
      `),
      db.query(`
        SELECT payment_method AS label, COUNT(*) AS value
        FROM payments
        WHERE created_at >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)
        GROUP BY payment_method
      `),
      db.query(`
        SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS revenue_date,
               COALESCE(SUM(total_amount), 0) AS total_amount
        FROM payments
        WHERE DATE(created_at) >= DATE_SUB(CURDATE(), INTERVAL 6 DAY)
        GROUP BY DATE_FORMAT(created_at, '%Y-%m-%d')
        ORDER BY revenue_date
      `),
    ]);

    // Map doanh thu 7 ngày gần nhất (ngày nào không có doanh thu trả 0)
    const revenueMap = new Map(
      revenueRows.map((row) => [row.revenue_date, Number(row.total_amount || 0)])
    );
    const today = new Date();
    const revenueByDay = [];
    for (let offset = -6; offset <= 0; offset++) {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset);
      revenueByDay.push({
        label: formatDateDM(d),
        value: revenueMap.get(formatDateYMD(d)) || 0,
      });
    }

    return res.status(200).json({
      totalTables: Number(totalTablesRow.cnt || 0),
      playingTables: Number(playingTablesRow.cnt || 0),
      reservedTables: Number(reservedTablesRow.cnt || 0),
      availableTables: Number(availableTablesRow.cnt || 0),
      revenueToday: Number(revenueTodayRow.total || 0),
      revenueMonth: Number(revenueMonthRow.total || 0),
      topItems,
      recentSessions,
      revenueByDay,
      statusBreakdown,
      tableTypeBreakdown,
      paymentMethodBreakdown,
    });
  } catch (err) {
    console.error('[DashboardController.getDashboard]', err);
    return res.status(500).json({ error: 'Lỗi tải dữ liệu dashboard' });
  }
}

// GET /api/reports/table-efficiency?from=YYYY-MM-DD&to=YYYY-MM-DD - Báo cáo hiệu suất bàn
async function getTableEfficiency(req, res) {
  try {
    const today = new Date();
    let fromDate = req.query.from ? new Date(req.query.from) : new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
    let toDate = req.query.to ? new Date(req.query.to) : new Date(today.getFullYear(), today.getMonth(), today.getDate());

    if (Number.isNaN(fromDate.getTime())) {
      fromDate = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
    }
    if (Number.isNaN(toDate.getTime())) {
      toDate = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    }
    if (toDate < fromDate) {
      [fromDate, toDate] = [toDate, fromDate];
    }

    const opRow = await db.queryOne(
      "SELECT setting_value FROM settings WHERE setting_key = 'operating_hours_per_day' LIMIT 1"
    );
    const parsedHours = Number(opRow?.setting_value);
    const operatingHours = parsedHours > 0 ? parsedHours : 12;

    const fromStr = formatDateYMD(fromDate);
    const toStr = formatDateYMD(toDate);

    const rows = await db.query(
      `SELECT
          t.id AS table_id,
          t.name AS table_name,
          t.type AS table_type,
          COUNT(s.id) AS sessions_count,
          COALESCE(SUM(s.total_minutes), 0) AS total_minutes,
          COALESCE(SUM(s.total_amount), 0) AS play_revenue,
          COALESCE(AVG(NULLIF(s.total_minutes, 0)), 0) AS avg_minutes
       FROM \`tables\` t
       LEFT JOIN sessions s
          ON s.table_id = t.id
          AND s.status = 'completed'
          AND s.end_time IS NOT NULL
          AND DATE(s.end_time) BETWEEN ? AND ?
       WHERE t.active = 1
       GROUP BY t.id, t.name, t.type
       ORDER BY play_revenue DESC, total_minutes DESC, t.name ASC`,
      [fromStr, toStr]
    );

    const diffDays = Math.round((toDate - fromDate) / (1000 * 60 * 60 * 24)) + 1;
    const totalDays = Math.max(1, diffDays);
    const availableMinutesPerTable = operatingHours * 60 * totalDays;

    const items = rows.map((row) => {
      const totalMinutes = Number(row.total_minutes || 0);
      const playRevenue = Number(row.play_revenue || 0);
      return {
        table_id: row.table_id,
        table_name: row.table_name,
        table_type: row.table_type,
        sessions_count: Number(row.sessions_count || 0),
        total_minutes: totalMinutes,
        total_hours: roundDecimal(totalMinutes / 60, 1),
        play_revenue: playRevenue,
        avg_minutes: Math.round(Number(row.avg_minutes || 0)),
        utilization_rate:
          availableMinutesPerTable <= 0
            ? 0
            : roundDecimal((totalMinutes / availableMinutesPerTable) * 100, 1),
      };
    });

    const totalPlayHours = roundDecimal(
      items.reduce((sum, item) => sum + item.total_hours, 0),
      1
    );
    const totalPlayRevenue = items.reduce((sum, item) => sum + item.play_revenue, 0);
    const avgUtilizationRate =
      items.length === 0
        ? 0
        : roundDecimal(
            items.reduce((sum, item) => sum + item.utilization_rate, 0) / items.length,
            1
          );
    const topTable =
      items.length === 0
        ? null
        : [...items].sort((a, b) => b.play_revenue - a.play_revenue)[0];

    return res.status(200).json({
      operating_hours_per_day: operatingHours,
      total_days: totalDays,
      summary: {
        total_play_hours: totalPlayHours,
        total_play_revenue: totalPlayRevenue,
        avg_utilization_rate: avgUtilizationRate,
        top_table: topTable,
      },
      items,
    });
  } catch (err) {
    console.error('[DashboardController.getTableEfficiency]', err);
    return res.status(500).json({ error: 'Lỗi tải báo cáo hiệu suất bàn' });
  }
}

module.exports = {
  getDashboard,
  getTableEfficiency,
};
