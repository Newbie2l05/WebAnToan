const db = require('../config/db');
const pricingService = require('../services/pricingService');
const realtime = require('../services/realtimeService');

// Chuẩn hóa số điện thoại (chỉ giữ chữ số, dài 9..15)
function normalizePhone(value) {
  if (!value || !String(value).trim()) return null;
  const digits = String(value).replace(/[^0-9]/g, '');
  return digits.length >= 9 && digits.length <= 15 ? digits : null;
}

// Tính điểm thành viên: 1 điểm / 10.000đ
function calculateMembershipPoints(totalAmount) {
  return Math.max(0, Math.floor(Number(totalAmount || 0) / 10000));
}

// Đọc cấu hình các mốc hạng thành viên từ settings (có giá trị mặc định)
function parseMembershipRankRules(settings) {
  const defaults = [
    { name: 'Bronze', min_spent: 0, min_hours: 0, benefit: 'Tích điểm' },
    { name: 'Silver', min_spent: 2000000, min_hours: 20, benefit: 'Giảm 5%' },
    { name: 'Gold', min_spent: 5000000, min_hours: 60, benefit: 'Giảm 10%' },
    { name: 'VIP', min_spent: 10000000, min_hours: 150, benefit: 'Giảm 15% + ưu tiên bàn VIP' },
  ];

  const raw = settings.membership_rank_rules;
  if (!raw || !String(raw).trim()) return defaults;

  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed
        .filter((r) => r && r.name && String(r.name).trim())
        .sort((a, b) => Number(a.min_spent) - Number(b.min_spent) || Number(a.min_hours) - Number(b.min_hours));
    }
  } catch {
    // Dùng mặc định nếu JSON lỗi
  }
  return defaults;
}

// Xác định hạng thành viên theo tổng chi hoặc tổng giờ chơi
function resolveMembershipRank(totalSpent, totalPlayMinutes, rules) {
  const totalHours = Number(totalPlayMinutes) / 60;
  const sortedDesc = [...rules].sort(
    (a, b) => Number(b.min_spent) - Number(a.min_spent) || Number(b.min_hours) - Number(a.min_hours)
  );

  for (const rule of sortedDesc) {
    if (Number(totalSpent) >= Number(rule.min_spent) || totalHours >= Number(rule.min_hours)) {
      return rule.name?.trim() || 'Bronze';
    }
  }
  return 'Bronze';
}

async function getSettingsDict(connection) {
  const [rows] = await connection.execute('SELECT * FROM settings');
  const dict = {};
  for (const r of rows) {
    dict[r.setting_key] = r.setting_value;
  }
  return dict;
}

// GET /api/surcharges - Lấy danh sách phụ thu đang hoạt động
async function getSurcharges(req, res) {
  try {
    const surcharges = await db.query('SELECT * FROM surcharges WHERE active = 1');
    return res.status(200).json(surcharges);
  } catch (err) {
    console.error('[PaymentsController.getSurcharges]', err);
    return res.status(500).json({ error: 'Lỗi lấy danh sách phụ thu' });
  }
}

// POST /api/payment - Thanh toán phiên chơi, tính giờ + món + phụ thu + giảm giá + tích điểm member
async function createPayment(req, res) {
  try {
    const {
      session_id,
      discount_percent,
      payment_method,
      surcharge_ids,
      note,
      customer_phone,
    } = req.body || {};

    if (!session_id) {
      return res.status(400).json({ error: 'session_id là bắt buộc' });
    }

    let responseData;
    let tableId;

    await db.withTransaction(async (connection) => {
      const [sessions] = await connection.execute(
        `SELECT s.*, t.name AS table_name, t.price_per_hour, t.type AS table_type
         FROM sessions s
         JOIN \`tables\` t ON s.table_id = t.id
         WHERE s.id = ? AND s.status = 'active'`,
        [Number(session_id)]
      );
      const session = sessions[0];
      if (!session) {
        const err = new Error('Session không tồn tại hoặc đã kết thúc');
        err.status = 400;
        throw err;
      }

      tableId = session.table_id;
      const now = new Date();
      const pricingBreakdown = await pricingService.calculatePlayPricing(
        connection,
        session.start_time,
        now,
        session.table_type,
        session.price_per_hour,
        session.combo_hours,
        session.combo_price
      );

      const [mergedRows] = await connection.execute(
        `SELECT COALESCE(SUM(s.total_minutes), 0) AS total_minutes,
                COALESCE(SUM(s.total_amount), 0) AS total_amount
         FROM session_merges sm
         JOIN sessions s ON sm.merged_session_id = s.id
         WHERE sm.primary_session_id = ?`,
        [Number(session_id)]
      );
      const mergedMinutes = Number(mergedRows[0]?.total_minutes || 0);
      const mergedAmount = Number(mergedRows[0]?.total_amount || 0);

      const finalPlayMinutes = pricingBreakdown.total_minutes + mergedMinutes;
      const finalPlayAmount = pricingBreakdown.total_amount + mergedAmount;

      await connection.execute(
        `UPDATE sessions
         SET end_time = ?, total_minutes = ?, total_amount = ?, status = 'completed'
         WHERE id = ?`,
        [now, finalPlayMinutes, finalPlayAmount, Number(session_id)]
      );

      const [orderSumRows] = await connection.execute(
        "SELECT COALESCE(SUM(total_amount), 0) AS total FROM orders WHERE session_id = ? AND status = 'active'",
        [Number(session_id)]
      );
      const orderAmount = Number(orderSumRows[0]?.total || 0);

      await connection.execute(
        "UPDATE orders SET status = 'completed' WHERE session_id = ? AND status = 'active'",
        [Number(session_id)]
      );

      await connection.execute(
        "UPDATE table_order_requests SET status = 'rejected', reviewed_at = NOW(), reviewed_by = ? WHERE session_id = ? AND status = 'pending'",
        [req.user.id, Number(session_id)]
      );

      // Tính phụ thu
      let surchargeAmount = 0;
      if (Array.isArray(surcharge_ids) && surcharge_ids.length > 0) {
        const cleanIds = surcharge_ids.map(Number).filter((x) => !Number.isNaN(x));
        if (cleanIds.length > 0) {
          const placeholders = cleanIds.map(() => '?').join(',');
          const [surcharges] = await connection.execute(
            `SELECT * FROM surcharges WHERE id IN (${placeholders}) AND active = 1`,
            cleanIds
          );

          for (const sc of surcharges) {
            const amount =
              sc.type === 'fixed'
                ? Number(sc.value)
                : Math.round(((finalPlayAmount + orderAmount) * Number(sc.value)) / 100);
            surchargeAmount += amount;

            await connection.execute(
              `INSERT INTO session_surcharges (session_id, surcharge_id, name, type, value, amount)
               VALUES (?, ?, ?, ?, ?, ?)`,
              [Number(session_id), sc.id, sc.name, sc.type, Number(sc.value), amount]
            );
          }
        }
      }

      const safeDiscountPercent = Number(discount_percent || 0);
      const subtotal = finalPlayAmount + orderAmount + surchargeAmount;
      const discountAmount = Math.round((subtotal * safeDiscountPercent) / 100);
      const totalAmount = subtotal - discountAmount;
      const safeMethod = payment_method?.trim() || 'cash';
      const normalizedPhone = normalizePhone(customer_phone);

      const settings = await getSettingsDict(connection);
      const membershipRules = parseMembershipRankRules(settings);

      // Xử lý khách hàng thành viên (Membership)
      let customer = null;
      let pointsEarned = 0;

      if (normalizedPhone) {
        const [custRows] = await connection.execute(
          'SELECT * FROM customers WHERE phone = ? AND active = 1 LIMIT 1',
          [normalizedPhone]
        );
        customer = custRows[0] || null;

        if (!customer) {
          const [insCust] = await connection.execute(
            `INSERT INTO customers (phone, rank_name, points, total_spent, total_play_minutes, total_visits, last_played_at, note)
             VALUES (?, 'Bronze', 0, 0, 0, 0, ?, NULL)`,
            [normalizedPhone, now]
          );
          const [newCustRows] = await connection.execute('SELECT * FROM customers WHERE id = ?', [
            insCust.insertId,
          ]);
          customer = newCustRows[0];
        }

        pointsEarned = calculateMembershipPoints(totalAmount);
        const updatedPoints = Number(customer.points || 0) + pointsEarned;
        const updatedVisits = Number(customer.total_visits || 0) + 1;
        const updatedSpent = Number(customer.total_spent || 0) + totalAmount;
        const updatedPlayMinutes = Number(customer.total_play_minutes || 0) + finalPlayMinutes;
        const updatedRank = resolveMembershipRank(updatedSpent, updatedPlayMinutes, membershipRules);

        await connection.execute(
          `UPDATE customers
           SET points = ?, total_spent = ?, total_play_minutes = ?, total_visits = ?,
               last_played_at = ?, rank_name = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          [
            updatedPoints,
            updatedSpent,
            updatedPlayMinutes,
            updatedVisits,
            now,
            updatedRank,
            customer.id,
          ]
        );

        customer = {
          ...customer,
          points: updatedPoints,
          total_spent: updatedSpent,
          total_play_minutes: updatedPlayMinutes,
          total_visits: updatedVisits,
          last_played_at: now,
          rank_name: updatedRank,
        };
      }

      const [insPay] = await connection.execute(
        `INSERT INTO payments (
           session_id, table_name, start_time, end_time, play_duration, play_amount,
           order_amount, surcharge_amount, discount_percent, discount_amount, total_amount,
           payment_method, note, customer_id, customer_phone, customer_rank,
           membership_points_earned, created_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          Number(session_id),
          session.table_name,
          session.start_time,
          now,
          finalPlayMinutes,
          finalPlayAmount,
          orderAmount,
          surchargeAmount,
          safeDiscountPercent,
          discountAmount,
          totalAmount,
          safeMethod,
          note || null,
          customer ? customer.id : null,
          normalizedPhone,
          customer ? customer.rank_name : null,
          pointsEarned,
          req.user.id,
        ]
      );
      const paymentId = insPay.insertId;

      if (customer) {
        await connection.execute(
          `INSERT INTO membership_points_history (customer_id, payment_id, points_delta, points_after, reason, note)
           VALUES (?, ?, ?, ?, 'payment', ?)`,
          [
            customer.id,
            paymentId,
            pointsEarned,
            customer.points,
            `Thanh toán bàn ${session.table_name}`,
          ]
        );
      }

      await connection.execute("UPDATE `tables` SET status = 'available' WHERE id = ?", [tableId]);

      const [appliedSurcharges] = await connection.execute(
        'SELECT * FROM session_surcharges WHERE session_id = ?',
        [Number(session_id)]
      );
      const [orderIdRows] = await connection.execute('SELECT id FROM orders WHERE session_id = ?', [
        Number(session_id),
      ]);
      const orderIds = orderIdRows.map((o) => o.id);

      let orderItems = [];
      if (orderIds.length > 0) {
        const ph = orderIds.map(() => '?').join(',');
        const [items] = await connection.execute(
          `SELECT * FROM order_items WHERE order_id IN (${ph})`,
          orderIds
        );
        orderItems = items;
      }

      responseData = {
        payment_id: paymentId,
        session_id: Number(session_id),
        table_name: session.table_name,
        start_time: session.start_time,
        end_time: now,
        play_duration: finalPlayMinutes,
        play_amount: finalPlayAmount,
        combo_name: session.combo_name,
        combo_hours: session.combo_hours,
        combo_price: session.combo_price,
        combo_gift_type: session.combo_gift_type,
        combo_gift_name: session.combo_gift_name,
        pricing_segments: pricingBreakdown.segments,
        combo_minutes: pricingBreakdown.combo_minutes,
        combo_amount: pricingBreakdown.combo_amount,
        time_based_amount: pricingBreakdown.time_based_amount,
        order_amount: orderAmount,
        order_items: orderItems,
        surcharges: appliedSurcharges,
        surcharge_amount: surchargeAmount,
        discount_percent: safeDiscountPercent,
        discount_amount: discountAmount,
        total_amount: totalAmount,
        payment_method: safeMethod,
        customer_phone: normalizedPhone,
        customer,
        membership_points_earned: pointsEarned,
        settings,
      };
    });

    realtime.emitTableUpdated(req, tableId);
    realtime.emitPaymentCompleted(req, Number(session_id), responseData.payment_id);
    return res.status(200).json(responseData);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[PaymentsController.createPayment]', err);
    return res.status(500).json({ error: 'Lỗi thanh toán' });
  }
}

// GET /api/payments?from=YYYY-MM-DD&to=YYYY-MM-DD - Lịch sử thanh toán
async function getPayments(req, res) {
  try {
    const { from, to } = req.query;
    let sql = `
      SELECT
        p.*,
        t.type AS table_type,
        (
          SELECT GROUP_CONCAT(CONCAT(oi.item_name, ' x', oi.quantity) ORDER BY oi.item_name SEPARATOR ', ')
          FROM orders o
          JOIN order_items oi ON oi.order_id = o.id
          WHERE o.session_id = p.session_id
        ) AS order_items_summary
      FROM payments p
      LEFT JOIN sessions s ON s.id = p.session_id
      LEFT JOIN \`tables\` t ON t.id = s.table_id
      WHERE 1=1
    `;
    const params = [];

    if (from && String(from).trim()) {
      sql += ' AND DATE(p.created_at) >= ?';
      params.push(String(from).trim());
    }
    if (to && String(to).trim()) {
      sql += ' AND DATE(p.created_at) <= ?';
      params.push(String(to).trim());
    }

    sql += ' ORDER BY p.created_at DESC LIMIT 100';
    const payments = await db.query(sql, params);
    return res.status(200).json(payments);
  } catch (err) {
    console.error('[PaymentsController.getPayments]', err);
    return res.status(500).json({ error: 'Lỗi lấy lịch sử thanh toán' });
  }
}

// DELETE /api/payments/:id - Xóa hóa đơn thanh toán (chỉ admin)
async function deletePayment(req, res) {
  try {
    const id = Number(req.params.id);

    await db.withTransaction(async (connection) => {
      const [rows] = await connection.execute('SELECT * FROM payments WHERE id = ?', [id]);
      const payment = rows[0];
      if (!payment) {
        const err = new Error('Không tìm thấy thanh toán');
        err.status = 404;
        throw err;
      }

      await connection.execute('DELETE FROM session_surcharges WHERE session_id = ?', [
        payment.session_id,
      ]);
      await connection.execute('DELETE FROM payments WHERE id = ?', [id]);
    });

    return res.status(200).json({ message: 'Đã xóa thanh toán' });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[PaymentsController.deletePayment]', err);
    return res.status(500).json({ error: 'Lỗi xóa thanh toán' });
  }
}

// GET /api/settings - Lấy toàn bộ cấu hình hệ thống dạng object { key: value }
async function getSettings(req, res) {
  try {
    const rows = await db.query('SELECT * FROM settings');
    const settings = {};
    for (const r of rows) {
      settings[r.setting_key] = r.setting_value;
    }
    return res.status(200).json(settings);
  } catch (err) {
    console.error('[PaymentsController.getSettings]', err);
    return res.status(500).json({ error: 'Lỗi lấy cấu hình' });
  }
}

// PUT /api/settings - Cập nhật cấu hình hệ thống (chỉ admin)
async function updateSettings(req, res) {
  try {
    const body = req.body || {};
    for (const [key, value] of Object.entries(body)) {
      let stringValue = null;
      if (typeof value === 'string') {
        stringValue = value;
      } else if (value !== null && value !== undefined) {
        stringValue = JSON.stringify(value);
      }

      await db.execute(
        `INSERT INTO settings (setting_key, setting_value)
         VALUES (?, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
        [key, stringValue]
      );
    }

    return res.status(200).json({ message: 'Cập nhật thành công' });
  } catch (err) {
    console.error('[PaymentsController.updateSettings]', err);
    return res.status(500).json({ error: 'Lỗi cập nhật cấu hình' });
  }
}

module.exports = {
  getSurcharges,
  createPayment,
  getPayments,
  deletePayment,
  getSettings,
  updateSettings,
};
