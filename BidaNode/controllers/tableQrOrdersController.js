const os = require('os');
const crypto = require('crypto');
const db = require('../config/db');
const inventoryService = require('../services/inventoryService');
const realtime = require('../services/realtimeService');
const securityService = require('../services/securityService');

async function ensureSessionQrToken(session) {
  if (!session) return null;
  if (session.qr_token) return session.qr_token;
  const newToken = crypto.randomBytes(16).toString('hex');
  await db.execute('UPDATE sessions SET qr_token = ? WHERE id = ?', [newToken, session.id]);
  session.qr_token = newToken;
  return newToken;
}

function isValidQrToken(expected, provided) {
  const a = String(expected || '').trim();
  const b = String(provided || '').trim();
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  } catch {
    return false;
  }
}

// GET /api/public/tables/:tableId/display - API cho Màn hình phụ tại bàn (tự cập nhật QR động theo từng phiên)
async function getTableDisplayStatus(req, res) {
  try {
    const tableId = Number(req.params.tableId);
    const table = await db.queryOne('SELECT * FROM `tables` WHERE id = ? AND active = 1', [
      tableId,
    ]);
    if (!table) {
      return res.status(404).json({ error: 'Bàn không tồn tại' });
    }

    const [session, settingRows] = await Promise.all([
      db.queryOne(
        `SELECT id, table_id, start_time, combo_name, combo_hours, qr_token
         FROM sessions
         WHERE table_id = ? AND status = 'active'
         ORDER BY id DESC
         LIMIT 1`,
        [tableId]
      ),
      db.query('SELECT setting_key, setting_value FROM settings'),
    ]);

    const settings = {};
    for (const s of settingRows) {
      settings[s.setting_key] = s.setting_value;
    }

    const isPlaying = Boolean(session && String(table.status).toLowerCase() === 'playing');
    const qrToken = isPlaying ? await ensureSessionQrToken(session) : null;

    return res.status(200).json({
      club_name: settings.club_name || '99 Billiard Club',
      table: {
        id: table.id,
        name: table.name,
        type: table.type,
        status: table.status,
        price_per_hour: Number(table.price_per_hour || 0),
      },
      session: isPlaying
        ? {
            id: session.id,
            start_time: session.start_time,
            combo_name: session.combo_name,
            combo_hours: session.combo_hours,
            qr_token: qrToken,
          }
        : null,
    });
  } catch (err) {
    console.error('[TableQrOrdersController.getTableDisplayStatus]', err);
    return res.status(500).json({ error: 'Lỗi tải màn hình phụ bàn' });
  }
}

// SQL dùng chung để lấy menu kèm trạng thái tồn kho (ok / low / out / none)
const MENU_LISTING_SQL = `
  SELECT
    mi.*,
    mc.name AS category_name,
    COUNT(mii.id) AS recipe_count,
    CASE WHEN COUNT(mii.id) > 0 THEN 1 ELSE 0 END AS has_inventory_recipe,
    MIN(
      CASE
        WHEN mii.quantity_required IS NULL OR mii.quantity_required <= 0 THEN NULL
        ELSE FLOOR(ii.current_stock / mii.quantity_required)
      END
    ) AS available_stock_estimate,
    CASE
      WHEN COUNT(mii.id) = 0 THEN 'none'
      WHEN MIN(
        CASE
          WHEN mii.quantity_required IS NULL OR mii.quantity_required <= 0 THEN NULL
          ELSE FLOOR(ii.current_stock / mii.quantity_required)
        END
      ) <= 0 THEN 'out'
      WHEN MIN(
        CASE
          WHEN mii.quantity_required IS NULL OR mii.quantity_required <= 0 THEN NULL
          ELSE FLOOR(ii.current_stock / mii.quantity_required)
        END
      ) <= 5 THEN 'low'
      ELSE 'ok'
    END AS inventory_status
  FROM menu_items mi
  JOIN menu_categories mc ON mi.category_id = mc.id
  LEFT JOIN menu_item_inventory mii ON mi.id = mii.menu_item_id
  LEFT JOIN inventory_items ii ON ii.id = mii.inventory_item_id
  WHERE mi.active = 1
  GROUP BY mi.id
  ORDER BY mi.category_id, mi.name
`;

// GET /api/public/tables/:tableId/order - Trang gọi món QR công khai cho khách tại bàn
async function getTableOrderPage(req, res) {
  try {
    const tableId = Number(req.params.tableId);
    const table = await db.queryOne('SELECT * FROM `tables` WHERE id = ? AND active = 1', [
      tableId,
    ]);
    if (!table) {
      return res.status(404).json({ error: 'Bàn không tồn tại' });
    }

    const [session, categories, items, settingRows] = await Promise.all([
      db.queryOne(
        `SELECT s.*, t.name AS table_name, t.type AS table_type, t.price_per_hour
         FROM sessions s
         JOIN \`tables\` t ON t.id = s.table_id
         WHERE s.table_id = ? AND s.status = 'active'
         ORDER BY s.id DESC
         LIMIT 1`,
        [tableId]
      ),
      db.query('SELECT * FROM menu_categories WHERE active = 1 ORDER BY sort_order'),
      db.query(MENU_LISTING_SQL),
      db.query('SELECT * FROM settings'),
    ]);

    const settings = {};
    for (const s of settingRows) {
      settings[s.setting_key] = s.setting_value;
    }

    const isTablePlaying = Boolean(session && String(table.status).toLowerCase() === 'playing');
    const expectedToken = isTablePlaying ? await ensureSessionQrToken(session) : null;
    const providedToken = String(req.query.token || '').trim();
    const tokenValid = isTablePlaying && isValidQrToken(expectedToken, providedToken);
    const canOrder = isTablePlaying && tokenValid;

    let reason = null;
    if (!isTablePlaying) {
      reason = 'Bàn này chưa mở phiên chơi nên chưa thể gọi món.';
    } else if (!tokenValid) {
      reason = 'Mã QR này đã hết hiệu lực hoặc không thuộc phiên chơi hiện tại. Vui lòng quét mã QR mới trên màn hình tại bàn!';
    }
    const menu = categories.map((cat) => ({
      id: cat.id,
      name: cat.name,
      icon: cat.icon,
      items: items.filter((item) => item.category_id === cat.id),
    }));

    return res.status(200).json({
      table: {
        id: table.id,
        name: table.name,
        type: table.type,
        status: table.status,
      },
      session: session
        ? {
            id: session.id,
            start_time: session.start_time,
            combo_name: session.combo_name,
            combo_hours: session.combo_hours,
          }
        : null,
      can_order: canOrder,
      reason,
      menu,
      settings: {
        club_name: settings.club_name || 'Billiard Club',
        club_phone: settings.club_phone || null,
        club_address: settings.club_address || null,
      },
    });
  } catch (err) {
    console.error('[TableQrOrdersController.getTableOrderPage]', err);
    return res.status(500).json({ error: 'Lỗi tải trang gọi món QR' });
  }
}

// POST /api/public/tables/:tableId/order-requests - Khách gửi yêu cầu gọi món từ QR (chờ duyệt)
async function createTableOrderRequest(req, res) {
  try {
    const tableId = Number(req.params.tableId);
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];

    // Gom nhóm các món trùng menu_item_id + note và giới hạn số lượng
    const groupedMap = new Map();
    for (const item of rawItems) {
      const menuItemId = Number(item.menu_item_id);
      const qty = Math.min(20, Number(item.quantity || 0));
      if (!menuItemId || qty <= 0) continue;

      const note = item.note?.trim() ? item.note.trim() : null;
      const key = `${menuItemId}::${note || ''}`;
      if (!groupedMap.has(key)) {
        groupedMap.set(key, { menu_item_id: menuItemId, note, quantity: 0 });
      }
      groupedMap.get(key).quantity += qty;
    }

    const normalizedItems = [...groupedMap.values()].filter((i) => i.quantity > 0);
    if (normalizedItems.length === 0) {
      return res.status(400).json({ error: 'Giỏ hàng đang trống' });
    }

    const totalQuantity = normalizedItems.reduce((sum, i) => sum + i.quantity, 0);
    if (totalQuantity > 50) {
      return res.status(400).json({ error: 'Số lượng món trong một lần gửi quá lớn' });
    }

    const customerIp = req.ip || req.socket?.remoteAddress || null;
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 255);
    let requestId;
    let sessionId;

    await db.withTransaction(async (connection) => {
      const [tables] = await connection.execute(
        'SELECT * FROM `tables` WHERE id = ? AND active = 1',
        [tableId]
      );
      const table = tables[0];
      if (!table) {
        const err = new Error('Bàn không tồn tại');
        err.status = 404;
        throw err;
      }

      const [sessions] = await connection.execute(
        "SELECT * FROM sessions WHERE table_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1",
        [tableId]
      );
      const session = sessions[0];
      if (!session || String(table.status).toLowerCase() !== 'playing') {
        const err = new Error('Bàn chưa active, chưa thể gửi order');
        err.status = 400;
        throw err;
      }

      const expectedToken = session.qr_token;
      const providedToken = String(req.body?.qr_token || req.query?.token || '').trim();
      if (expectedToken && !isValidQrToken(expectedToken, providedToken)) {
        await securityService.logSecurityEvent({
          ip: securityService.getClientIp(req),
          method: 'POST',
          path: req.originalUrl,
          attackType: 'INVALID_QR_TOKEN',
          payload: `Bàn #${tableId} phiên #${session.id}: token QR không hợp lệ hoặc đã hết hạn`,
          action: 'BLOCKED',
          userAgent,
        });
        const err = new Error('Mã QR đã hết hiệu lực hoặc không thuộc phiên chơi hiện tại. Vui lòng quét lại mã QR mới trên màn hình bàn!');
        err.status = 403;
        throw err;
      }
      sessionId = session.id;

      // Chống spam gửi liên tiếp trong 20 giây
      const [spamRows] = await connection.execute(
        `SELECT COUNT(*) AS cnt
         FROM table_order_requests
         WHERE table_id = ?
           AND session_id = ?
           AND COALESCE(customer_ip, '') = COALESCE(?, '')
           AND created_at >= DATE_SUB(NOW(), INTERVAL 20 SECOND)`,
        [tableId, session.id, customerIp]
      );
      if (Number(spamRows[0]?.cnt || 0) > 0) {
        const err = new Error('Bạn vừa gửi order. Vui lòng đợi khoảng 20 giây rồi thử lại.');
        err.status = 429;
        throw err;
      }

      const [menuRows] = await connection.execute(MENU_LISTING_SQL);
      const menuMap = new Map(menuRows.map((m) => [m.id, m]));

      for (const item of normalizedItems) {
        const menuItem = menuMap.get(item.menu_item_id);
        if (!menuItem) {
          const err = new Error('Có món không còn tồn tại trong menu');
          err.status = 400;
          throw err;
        }
        if (String(menuItem.inventory_status).toLowerCase() === 'out') {
          const err = new Error(`Món ${menuItem.name} đang tạm hết`);
          err.status = 400;
          throw err;
        }
      }

      const [insReq] = await connection.execute(
        `INSERT INTO table_order_requests (table_id, session_id, status, total_quantity, request_note, customer_ip, user_agent)
         VALUES (?, ?, 'pending', ?, ?, ?, ?)`,
        [tableId, session.id, totalQuantity, req.body?.note?.trim() || null, customerIp, userAgent]
      );
      requestId = insReq.insertId;

      for (const item of normalizedItems) {
        const menuItem = menuMap.get(item.menu_item_id);
        await connection.execute(
          `INSERT INTO table_order_request_items (request_id, menu_item_id, item_name, item_price, quantity, note, subtotal)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            requestId,
            item.menu_item_id,
            menuItem.name,
            Number(menuItem.price),
            item.quantity,
            item.note,
            Number(menuItem.price) * item.quantity,
          ]
        );
      }
    });

    realtime.emitOrderUpdated(req, sessionId, null);
    return res.status(201).json({
      request_id: requestId,
      status: 'pending',
      message: 'Đã gửi order. Nhân viên sẽ xác nhận và cộng vào bill.',
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[TableQrOrdersController.createTableOrderRequest]', err);
    return res.status(500).json({ error: 'Lỗi gửi order QR' });
  }
}

// GET /api/table-order-requests/session/:sessionId - Lấy danh sách QR order chờ duyệt của 1 phiên
async function getPendingBySession(req, res) {
  try {
    const sessionId = Number(req.params.sessionId);
    const requests = await db.query(
      `SELECT * FROM table_order_requests
       WHERE session_id = ? AND status = 'pending'
       ORDER BY created_at ASC`,
      [sessionId]
    );

    if (requests.length === 0) {
      return res.status(200).json([]);
    }

    const ids = requests.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(',');
    const items = await db.query(
      `SELECT * FROM table_order_request_items WHERE request_id IN (${placeholders}) ORDER BY id`,
      ids
    );

    const itemsByReq = new Map();
    for (const item of items) {
      if (!itemsByReq.has(item.request_id)) itemsByReq.set(item.request_id, []);
      itemsByReq.get(item.request_id).push(item);
    }

    return res.status(200).json(
      requests.map((r) => ({
        id: r.id,
        table_id: r.table_id,
        session_id: r.session_id,
        total_quantity: r.total_quantity,
        request_note: r.request_note,
        created_at: r.created_at,
        items: itemsByReq.get(r.id) || [],
      }))
    );
  } catch (err) {
    console.error('[TableQrOrdersController.getPendingBySession]', err);
    return res.status(500).json({ error: 'Lỗi lấy danh sách QR order' });
  }
}

// GET /api/table-order-requests/pending-summary - Tóm tắt tất cả QR order đang chờ duyệt
async function getPendingSummary(req, res) {
  try {
    const rows = await db.query(`
      SELECT
        r.id,
        r.table_id,
        r.session_id,
        r.total_quantity,
        r.request_note,
        r.created_at,
        t.name AS table_name,
        (
          SELECT GROUP_CONCAT(CONCAT(i.item_name, ' x', i.quantity) ORDER BY i.id SEPARATOR ', ')
          FROM table_order_request_items i
          WHERE i.request_id = r.id
        ) AS items_summary
      FROM table_order_requests r
      JOIN \`tables\` t ON t.id = r.table_id
      WHERE r.status = 'pending'
      ORDER BY r.created_at DESC
      LIMIT 20
    `);

    return res.status(200).json(rows);
  } catch (err) {
    console.error('[TableQrOrdersController.getPendingSummary]', err);
    return res.status(500).json({ error: 'Lỗi lấy danh sách QR order chờ duyệt' });
  }
}

// GET /api/network-info - Trả danh sách IP LAN để tạo mã QR cho điện thoại truy cập
function getNetworkInfo(req, res) {
  const interfaces = os.networkInterfaces();
  const localIps = [];

  for (const list of Object.values(interfaces)) {
    for (const addr of list || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        localIps.push(addr.address);
      }
    }
  }

  return res.status(200).json({
    local_ips: [...new Set(localIps)].sort(),
  });
}

// POST /api/table-order-requests/:id/approve - Duyệt QR order và cộng vào bill + trừ kho
async function approveRequest(req, res) {
  try {
    const id = Number(req.params.id);
    let sessionId;
    let orderId;

    await db.withTransaction(async (connection) => {
      const [reqRows] = await connection.execute(
        "SELECT * FROM table_order_requests WHERE id = ? AND status = 'pending'",
        [id]
      );
      const qrReq = reqRows[0];
      if (!qrReq) {
        const err = new Error('Không tìm thấy order QR đang chờ duyệt');
        err.status = 404;
        throw err;
      }

      const [sessions] = await connection.execute(
        "SELECT * FROM sessions WHERE id = ? AND status = 'active'",
        [qrReq.session_id]
      );
      const session = sessions[0];
      if (!session) {
        const err = new Error('Phiên chơi không còn hoạt động');
        err.status = 400;
        throw err;
      }
      sessionId = session.id;

      const [requestItems] = await connection.execute(
        'SELECT * FROM table_order_request_items WHERE request_id = ? ORDER BY id',
        [id]
      );
      if (requestItems.length === 0) {
        const err = new Error('Order QR không có món hợp lệ');
        err.status = 400;
        throw err;
      }

      const [orders] = await connection.execute(
        "SELECT * FROM orders WHERE session_id = ? AND status = 'active'",
        [session.id]
      );

      if (orders.length > 0) {
        orderId = orders[0].id;
      } else {
        const [insOrder] = await connection.execute(
          'INSERT INTO orders (session_id, created_by) VALUES (?, ?)',
          [session.id, req.user.id]
        );
        orderId = insOrder.insertId;
      }

      for (const item of requestItems) {
        const [existingItems] = await connection.execute(
          `SELECT * FROM order_items
           WHERE order_id = ?
             AND menu_item_id = ?
             AND COALESCE(note, '') = COALESCE(?, '')
           LIMIT 1`,
          [orderId, item.menu_item_id, item.note]
        );

        if (existingItems.length === 0) {
          await connection.execute(
            `INSERT INTO order_items (order_id, menu_item_id, item_name, item_price, quantity, note, subtotal)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              orderId,
              item.menu_item_id,
              item.item_name,
              Number(item.item_price),
              Number(item.quantity),
              item.note,
              Number(item.item_price) * Number(item.quantity),
            ]
          );
        } else {
          const existing = existingItems[0];
          const newQty = Number(existing.quantity) + Number(item.quantity);
          await connection.execute(
            'UPDATE order_items SET quantity = ?, subtotal = ? WHERE id = ?',
            [newQty, Number(existing.item_price) * newQty, existing.id]
          );
        }

        await inventoryService.applyOrderDelta(
          connection,
          item.menu_item_id,
          Number(item.quantity),
          req.user.id,
          'table-qr-order',
          id,
          `Duyet QR order #${id} cho ban #${qrReq.table_id}`
        );
      }

      const [totalRows] = await connection.execute(
        'SELECT COALESCE(SUM(subtotal), 0) AS total FROM order_items WHERE order_id = ?',
        [orderId]
      );
      await connection.execute('UPDATE orders SET total_amount = ? WHERE id = ?', [
        Number(totalRows[0]?.total || 0),
        orderId,
      ]);

      await connection.execute(
        `UPDATE table_order_requests
         SET status = 'approved', reviewed_at = NOW(), reviewed_by = ?
         WHERE id = ?`,
        [req.user.id, id]
      );
    });

    realtime.emitOrderUpdated(req, sessionId, orderId);
    return res.status(200).json({ message: 'Đã duyệt order QR và cộng vào bill.' });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[TableQrOrdersController.approveRequest]', err);
    return res.status(500).json({ error: 'Lỗi duyệt order QR' });
  }
}

// POST /api/table-order-requests/:id/reject - Từ chối QR order
async function rejectRequest(req, res) {
  try {
    const id = Number(req.params.id);
    const qrReq = await db.queryOne(
      "SELECT * FROM table_order_requests WHERE id = ? AND status = 'pending'",
      [id]
    );
    if (!qrReq) {
      return res.status(404).json({ error: 'Không tìm thấy order QR đang chờ duyệt' });
    }

    await db.execute(
      `UPDATE table_order_requests
       SET status = 'rejected', reviewed_at = NOW(), reviewed_by = ?
       WHERE id = ?`,
      [req.user.id, id]
    );

    realtime.emitOrderUpdated(req, qrReq.session_id, null);
    return res.status(200).json({ message: 'Đã từ chối order QR.' });
  } catch (err) {
    console.error('[TableQrOrdersController.rejectRequest]', err);
    return res.status(500).json({ error: 'Lỗi từ chối order QR' });
  }
}

module.exports = {
  MENU_LISTING_SQL,
  getTableDisplayStatus,
  getTableOrderPage,
  createTableOrderRequest,
  getPendingBySession,
  getPendingSummary,
  getNetworkInfo,
  approveRequest,
  rejectRequest,
};
