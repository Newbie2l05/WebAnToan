const db = require('../config/db');
const inventoryService = require('../services/inventoryService');
const realtime = require('../services/realtimeService');

// POST /api/order - Gọi thêm món cho phiên chơi đang mở (có tự động trừ kho)
async function addToOrder(req, res) {
  try {
    const { session_id, menu_item_id, quantity } = req.body || {};
    if (!session_id || !menu_item_id) {
      return res.status(400).json({ error: 'session_id và menu_item_id là bắt buộc' });
    }

    const qty = Number(quantity) || 1;
    let responsePayload;

    await db.withTransaction(async (connection) => {
      const [sessions] = await connection.execute(
        "SELECT * FROM sessions WHERE id = ? AND status = 'active'",
        [Number(session_id)]
      );
      const session = sessions[0];
      if (!session) {
        const err = new Error('Session không hoạt động');
        err.status = 400;
        throw err;
      }

      const [menuItems] = await connection.execute(
        'SELECT * FROM menu_items WHERE id = ? AND active = 1',
        [Number(menu_item_id)]
      );
      const menuItem = menuItems[0];
      if (!menuItem) {
        const err = new Error('Món không tồn tại');
        err.status = 400;
        throw err;
      }

      const [orders] = await connection.execute(
        "SELECT * FROM orders WHERE session_id = ? AND status = 'active'",
        [Number(session_id)]
      );

      let orderId;
      if (orders.length === 0) {
        const [ins] = await connection.execute(
          'INSERT INTO orders (session_id, created_by) VALUES (?, ?)',
          [Number(session_id), req.user.id]
        );
        orderId = ins.insertId;
      } else {
        orderId = orders[0].id;
      }

      const [existingItems] = await connection.execute(
        'SELECT * FROM order_items WHERE order_id = ? AND menu_item_id = ?',
        [orderId, Number(menu_item_id)]
      );

      if (existingItems.length === 0) {
        await connection.execute(
          `INSERT INTO order_items (order_id, menu_item_id, item_name, item_price, quantity, subtotal)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            orderId,
            Number(menu_item_id),
            menuItem.name,
            Number(menuItem.price),
            qty,
            Number(menuItem.price) * qty,
          ]
        );
      } else {
        const existing = existingItems[0];
        const newQty = Number(existing.quantity) + qty;
        await connection.execute(
          'UPDATE order_items SET quantity = ?, subtotal = ? WHERE id = ?',
          [newQty, Number(menuItem.price) * newQty, existing.id]
        );
      }

      await inventoryService.applyOrderDelta(
        connection,
        Number(menu_item_id),
        qty,
        req.user.id,
        'order',
        orderId,
        `Gọi món cho bàn #${session.table_id}`
      );

      const [totalRows] = await connection.execute(
        'SELECT COALESCE(SUM(subtotal), 0) AS total FROM order_items WHERE order_id = ?',
        [orderId]
      );
      const total = Number(totalRows[0]?.total || 0);

      await connection.execute('UPDATE orders SET total_amount = ? WHERE id = ?', [total, orderId]);

      const [items] = await connection.execute(
        'SELECT * FROM order_items WHERE order_id = ? ORDER BY created_at',
        [orderId]
      );

      responsePayload = { order_id: orderId, items, total };
    });

    realtime.emitOrderUpdated(req, Number(session_id), responsePayload.order_id);
    return res.status(200).json(responsePayload);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[OrdersController.addToOrder]', err);
    return res.status(500).json({ error: 'Lỗi gọi món' });
  }
}

// GET /api/order/:session_id - Lấy danh sách món đã gọi của phiên chơi
async function getOrder(req, res) {
  try {
    const sessionId = Number(req.params.session_id);
    const order = await db.queryOne(
      "SELECT * FROM orders WHERE session_id = ? AND status = 'active'",
      [sessionId]
    );

    if (!order) {
      return res.status(200).json({ order_id: null, items: [], total: 0 });
    }

    const items = await db.query(
      'SELECT * FROM order_items WHERE order_id = ? ORDER BY created_at',
      [order.id]
    );

    return res.status(200).json({
      order_id: order.id,
      items,
      total: Number(order.total_amount || 0),
    });
  } catch (err) {
    console.error('[OrdersController.getOrder]', err);
    return res.status(500).json({ error: 'Lỗi lấy đơn hàng' });
  }
}

// PUT /api/order-item/:id - Cập nhật số lượng 1 món trong đơn (hoặc xóa nếu <= 0)
async function updateOrderItem(req, res) {
  try {
    const id = Number(req.params.id);
    const newQty = Number(req.body?.quantity || 0);
    let sessionId;
    let orderId;
    let total = 0;

    await db.withTransaction(async (connection) => {
      const [items] = await connection.execute('SELECT * FROM order_items WHERE id = ?', [id]);
      const item = items[0];
      if (!item) {
        const err = new Error('Item không tồn tại');
        err.status = 404;
        throw err;
      }

      orderId = item.order_id;
      const [orderRows] = await connection.execute('SELECT session_id FROM orders WHERE id = ?', [
        orderId,
      ]);
      sessionId = orderRows[0]?.session_id;

      if (newQty <= 0) {
        await connection.execute('DELETE FROM order_items WHERE id = ?', [id]);
        await inventoryService.applyOrderDelta(
          connection,
          item.menu_item_id,
          -Number(item.quantity),
          req.user.id,
          'order-item-delete',
          id,
          'Hoàn kho do xóa món'
        );
      } else {
        const delta = newQty - Number(item.quantity);
        await connection.execute(
          'UPDATE order_items SET quantity = ?, subtotal = ? WHERE id = ?',
          [newQty, Number(item.item_price) * newQty, id]
        );
        await inventoryService.applyOrderDelta(
          connection,
          item.menu_item_id,
          delta,
          req.user.id,
          'order-item-update',
          id,
          'Điều chỉnh số lượng món'
        );
      }

      const [totalRows] = await connection.execute(
        'SELECT COALESCE(SUM(subtotal), 0) AS total FROM order_items WHERE order_id = ?',
        [orderId]
      );
      total = Number(totalRows[0]?.total || 0);
      await connection.execute('UPDATE orders SET total_amount = ? WHERE id = ?', [total, orderId]);
    });

    realtime.emitOrderUpdated(req, sessionId, orderId);
    return res.status(200).json({ message: 'Cập nhật thành công', total });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[OrdersController.updateOrderItem]', err);
    return res.status(500).json({ error: 'Lỗi cập nhật món' });
  }
}

// DELETE /api/order-item/:id - Xóa món khỏi đơn và hoàn kho
async function deleteOrderItem(req, res) {
  try {
    const id = Number(req.params.id);
    let sessionId;
    let orderId;
    let total = 0;

    await db.withTransaction(async (connection) => {
      const [items] = await connection.execute('SELECT * FROM order_items WHERE id = ?', [id]);
      const item = items[0];
      if (!item) {
        const err = new Error('Item không tồn tại');
        err.status = 404;
        throw err;
      }

      orderId = item.order_id;
      const [orderRows] = await connection.execute('SELECT session_id FROM orders WHERE id = ?', [
        orderId,
      ]);
      sessionId = orderRows[0]?.session_id;

      await connection.execute('DELETE FROM order_items WHERE id = ?', [id]);
      await inventoryService.applyOrderDelta(
        connection,
        item.menu_item_id,
        -Number(item.quantity),
        req.user.id,
        'order-item-delete',
        id,
        'Hoàn kho do xóa món'
      );

      const [totalRows] = await connection.execute(
        'SELECT COALESCE(SUM(subtotal), 0) AS total FROM order_items WHERE order_id = ?',
        [orderId]
      );
      total = Number(totalRows[0]?.total || 0);
      await connection.execute('UPDATE orders SET total_amount = ? WHERE id = ?', [total, orderId]);
    });

    realtime.emitOrderUpdated(req, sessionId, orderId);
    return res.status(200).json({ message: 'Đã xóa món', total });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[OrdersController.deleteOrderItem]', err);
    return res.status(500).json({ error: 'Lỗi xóa món' });
  }
}

module.exports = {
  addToOrder,
  getOrder,
  updateOrderItem,
  deleteOrderItem,
};
