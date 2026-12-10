const db = require('../config/db');

function normalizePhone(value) {
  if (!value || !String(value).trim()) return null;
  const digits = String(value).replace(/[^0-9]/g, '');
  return digits.length >= 9 && digits.length <= 15 ? digits : null;
}

// GET /api/customers?search=... - Lấy danh sách khách hàng thành viên
async function getCustomers(req, res) {
  try {
    const search = req.query.search ? String(req.query.search).trim() : '';
    let sql = 'SELECT * FROM customers WHERE active = 1';
    const params = [];

    if (search) {
      const keyword = `%${search}%`;
      const normalizedPhone = normalizePhone(search);
      sql += `
        AND (
          phone LIKE ?
          OR COALESCE(full_name, '') LIKE ?
          OR COALESCE(rank_name, '') LIKE ?
          OR (? IS NOT NULL AND phone LIKE CONCAT('%', ?, '%'))
        )
      `;
      params.push(keyword, keyword, keyword, normalizedPhone, normalizedPhone);
    }

    sql += ' ORDER BY points DESC, total_spent DESC, updated_at DESC LIMIT 300';
    const customers = await db.query(sql, params);
    return res.status(200).json(customers);
  } catch (err) {
    console.error('[CustomersController.getCustomers]', err);
    return res.status(500).json({ error: 'Lỗi lấy danh sách khách hàng' });
  }
}

// GET /api/customers/lookup?phone=... - Tìm nhanh thành viên theo SĐT khi thanh toán
async function lookupCustomer(req, res) {
  try {
    const normalizedPhone = normalizePhone(req.query.phone);
    if (!normalizedPhone) {
      return res.status(200).json(null);
    }

    const customer = await db.queryOne(
      'SELECT * FROM customers WHERE phone = ? AND active = 1 LIMIT 1',
      [normalizedPhone]
    );
    return res.status(200).json(customer);
  } catch (err) {
    console.error('[CustomersController.lookupCustomer]', err);
    return res.status(500).json({ error: 'Lỗi tìm kiếm khách hàng' });
  }
}

// GET /api/customers/:id - Chi tiết 1 khách hàng
async function getCustomer(req, res) {
  try {
    const id = Number(req.params.id);
    const customer = await db.queryOne('SELECT * FROM customers WHERE id = ? AND active = 1', [id]);
    if (!customer) {
      return res.status(404).json({ error: 'Không tìm thấy khách hàng' });
    }
    return res.status(200).json(customer);
  } catch (err) {
    console.error('[CustomersController.getCustomer]', err);
    return res.status(500).json({ error: 'Lỗi lấy thông tin khách hàng' });
  }
}

// GET /api/customers/:id/payments - Lịch sử thanh toán của khách hàng
async function getCustomerPayments(req, res) {
  try {
    const id = Number(req.params.id);
    const payments = await db.query(
      `SELECT
         p.*,
         (
           SELECT GROUP_CONCAT(CONCAT(oi.item_name, ' x', oi.quantity) ORDER BY oi.item_name SEPARATOR ', ')
           FROM orders o
           JOIN order_items oi ON oi.order_id = o.id
           WHERE o.session_id = p.session_id
         ) AS order_items_summary
       FROM payments p
       WHERE p.customer_id = ?
       ORDER BY p.created_at DESC
       LIMIT 100`,
      [id]
    );
    return res.status(200).json(payments);
  } catch (err) {
    console.error('[CustomersController.getCustomerPayments]', err);
    return res.status(500).json({ error: 'Lỗi lấy lịch sử thanh toán khách hàng' });
  }
}

// GET /api/customers/:id/points-history - Lịch sử tích điểm
async function getPointsHistory(req, res) {
  try {
    const id = Number(req.params.id);
    const history = await db.query(
      `SELECT * FROM membership_points_history
       WHERE customer_id = ?
       ORDER BY created_at DESC
       LIMIT 100`,
      [id]
    );
    return res.status(200).json(history);
  } catch (err) {
    console.error('[CustomersController.getPointsHistory]', err);
    return res.status(500).json({ error: 'Lỗi lấy lịch sử điểm' });
  }
}

// PUT /api/customers/:id - Cập nhật thông tin khách hàng
async function updateCustomer(req, res) {
  try {
    const id = Number(req.params.id);
    const { phone, full_name, rank_name, points, note } = req.body || {};

    const existing = await db.queryOne('SELECT * FROM customers WHERE id = ? AND active = 1', [id]);
    if (!existing) {
      return res.status(404).json({ error: 'Không tìm thấy khách hàng' });
    }

    const normalizedPhone = normalizePhone(phone) || existing.phone;
    if (normalizedPhone !== existing.phone) {
      const dup = await db.queryOne(
        'SELECT COUNT(*) AS cnt FROM customers WHERE phone = ? AND id <> ? AND active = 1',
        [normalizedPhone, id]
      );
      if (Number(dup?.cnt || 0) > 0) {
        return res.status(400).json({ error: 'Số điện thoại đã tồn tại' });
      }
    }

    await db.execute(
      `UPDATE customers
       SET phone = ?, full_name = ?, rank_name = ?, points = ?, note = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        normalizedPhone,
        full_name?.trim() || null,
        rank_name?.trim() || existing.rank_name,
        points !== undefined && points !== null ? Number(points) : existing.points,
        note?.trim() || null,
        id,
      ]
    );

    const updated = await db.queryOne('SELECT * FROM customers WHERE id = ?', [id]);
    return res.status(200).json(updated);
  } catch (err) {
    console.error('[CustomersController.updateCustomer]', err);
    return res.status(500).json({ error: 'Lỗi cập nhật khách hàng' });
  }
}

module.exports = {
  getCustomers,
  lookupCustomer,
  getCustomer,
  getCustomerPayments,
  getPointsHistory,
  updateCustomer,
};
