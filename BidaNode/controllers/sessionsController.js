const crypto = require('crypto');
const db = require('../config/db');
const pricingService = require('../services/pricingService');
const inventoryService = require('../services/inventoryService');
const realtime = require('../services/realtimeService');

// POST /api/start-session - Mở bàn chơi mới (có hỗ trợ gói combo)
async function startSession(req, res) {
  try {
    const {
      table_id,
      combo_id,
      combo_name,
      combo_hours,
      combo_gift_type,
      combo_gift_item_id,
      combo_gift_name,
    } = req.body || {};

    if (!table_id) {
      return res.status(400).json({ error: 'table_id là bắt buộc' });
    }

    const table = await db.queryOne(
      "SELECT * FROM `tables` WHERE id = ? AND status = 'available' AND active = 1",
      [Number(table_id)]
    );
    if (!table) {
      return res.status(400).json({ error: 'Bàn không khả dụng' });
    }

    let effectiveComboPrice = null;
    const normalizedComboId = combo_id ? Number(combo_id) : null;

    if (normalizedComboId) {
      const settingRow = await db.queryOne(
        "SELECT setting_value FROM settings WHERE setting_key = 'combo_configs' LIMIT 1"
      );
      if (settingRow?.setting_value) {
        try {
          const combos = JSON.parse(settingRow.setting_value);
          if (Array.isArray(combos)) {
            const matched = combos.find((c) => Number(c.id) === normalizedComboId);
            if (matched?.prices && matched.prices[table.type] !== undefined) {
              effectiveComboPrice = Number(matched.prices[table.type]);
            }
          }
        } catch {
          effectiveComboPrice = null;
        }
      }

      if (!effectiveComboPrice || effectiveComboPrice <= 0) {
        return res.status(400).json({ error: 'Combo chưa được cấu hình giá cho loại bàn này' });
      }
    }

    const now = new Date();
    const qrToken = crypto.randomBytes(16).toString('hex');
    const insertResult = await db.execute(
      `INSERT INTO sessions (
          table_id, start_time, combo_id, combo_name, combo_hours, combo_price,
          combo_gift_type, combo_gift_item_id, combo_gift_name, created_by, qr_token
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(table_id),
        now,
        normalizedComboId,
        combo_name || null,
        combo_hours ? Number(combo_hours) : null,
        effectiveComboPrice,
        combo_gift_type || null,
        combo_gift_item_id ? Number(combo_gift_item_id) : null,
        combo_gift_name || null,
        req.user.id,
        qrToken,
      ]
    );

    await db.execute("UPDATE `tables` SET status = 'playing' WHERE id = ?", [Number(table_id)]);

    const session = await db.queryOne('SELECT * FROM sessions WHERE id = ?', [
      insertResult.insertId,
    ]);
    realtime.emitTableUpdated(req, Number(table_id));
    return res.status(201).json(session);
  } catch (err) {
    console.error('[SessionsController.startSession]', err);
    return res.status(500).json({ error: 'Lỗi mở bàn' });
  }
}

// GET /api/session/:id - Lấy chi tiết 1 phiên chơi
async function getSession(req, res) {
  try {
    const id = Number(req.params.id);
    const session = await db.queryOne(
      `SELECT s.*, t.name AS table_name, t.price_per_hour, t.type AS table_type
       FROM sessions s
       JOIN \`tables\` t ON s.table_id = t.id
       WHERE s.id = ?`,
      [id]
    );

    if (!session) {
      return res.status(404).json({ error: 'Session không tồn tại' });
    }

    return res.status(200).json(session);
  } catch (err) {
    console.error('[SessionsController.getSession]', err);
    return res.status(500).json({ error: 'Lỗi lấy thông tin phiên chơi' });
  }
}

// POST /api/sessions/:id/cancel - Hủy phiên chơi đang hoạt động và hoàn kho
async function cancelSession(req, res) {
  try {
    const id = Number(req.params.id);
    let tableId;
    let activeOrderCount = 0;

    await db.withTransaction(async (connection) => {
      const [sessions] = await connection.execute(
        "SELECT * FROM sessions WHERE id = ? AND status = 'active'",
        [id]
      );
      const session = sessions[0];
      if (!session) {
        const err = new Error('Session không tồn tại hoặc đã kết thúc');
        err.status = 400;
        throw err;
      }

      tableId = session.table_id;

      const [orderCountRows] = await connection.execute(
        "SELECT COUNT(*) AS cnt FROM orders WHERE session_id = ? AND status = 'active'",
        [id]
      );
      activeOrderCount = Number(orderCountRows[0]?.cnt || 0);

      await connection.execute(
        `UPDATE sessions
         SET end_time = ?, total_minutes = 0, total_amount = 0, status = 'cancelled'
         WHERE id = ?`,
        [new Date(), id]
      );

      await connection.execute(
        "UPDATE orders SET status = 'cancelled' WHERE session_id = ? AND status = 'active'",
        [id]
      );

      await connection.execute(
        "UPDATE table_order_requests SET status = 'rejected', reviewed_at = NOW(), reviewed_by = ? WHERE session_id = ? AND status = 'pending'",
        [req.user.id, id]
      );

      const [orders] = await connection.execute('SELECT id FROM orders WHERE session_id = ?', [id]);
      for (const order of orders) {
        await inventoryService.restockOrder(
          connection,
          order.id,
          req.user.id,
          'session-cancel',
          id,
          'Hoàn kho do hủy phiên chơi'
        );
      }

      await connection.execute("UPDATE `tables` SET status = 'available' WHERE id = ?", [tableId]);
    });

    realtime.emitTableUpdated(req, tableId);
    realtime.emitOrderUpdated(req, id);

    return res.status(200).json({
      message:
        activeOrderCount > 0
          ? 'Đã hủy phiên chơi và hủy luôn đơn hàng chưa thanh toán'
          : 'Đã hủy phiên chơi và trả bàn về trạng thái trống',
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[SessionsController.cancelSession]', err);
    return res.status(500).json({ error: 'Lỗi hủy phiên chơi' });
  }
}

// POST /api/transfer-table - Chuyển phiên chơi sang bàn trống khác
async function transferTable(req, res) {
  try {
    const { session_id, to_table_id } = req.body || {};
    if (!session_id || !to_table_id) {
      return res.status(400).json({ error: 'Thiếu thông tin chuyển bàn' });
    }

    let fromTableId;

    await db.withTransaction(async (connection) => {
      const [sessions] = await connection.execute(
        "SELECT * FROM sessions WHERE id = ? AND status = 'active'",
        [Number(session_id)]
      );
      const session = sessions[0];
      if (!session) {
        const err = new Error('Session không tồn tại hoặc đã kết thúc');
        err.status = 400;
        throw err;
      }

      const [targets] = await connection.execute(
        "SELECT * FROM `tables` WHERE id = ? AND status = 'available' AND active = 1",
        [Number(to_table_id)]
      );
      if (targets.length === 0) {
        const err = new Error('Bàn đích không khả dụng');
        err.status = 400;
        throw err;
      }

      fromTableId = session.table_id;

      await connection.execute(
        `INSERT INTO table_transfers (session_id, from_table_id, to_table_id, transferred_at, transferred_by)
         VALUES (?, ?, ?, ?, ?)`,
        [Number(session_id), fromTableId, Number(to_table_id), new Date(), req.user.id]
      );

      await connection.execute("UPDATE `tables` SET status = 'available' WHERE id = ?", [
        fromTableId,
      ]);
      await connection.execute("UPDATE `tables` SET status = 'playing' WHERE id = ?", [
        Number(to_table_id),
      ]);
      await connection.execute('UPDATE sessions SET table_id = ? WHERE id = ?', [
        Number(to_table_id),
        Number(session_id),
      ]);
    });

    realtime.emitTablesUpdated(req, [fromTableId, Number(to_table_id)]);
    return res.status(200).json({
      message: 'Chuyển bàn thành công',
      from: fromTableId,
      to: Number(to_table_id),
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[SessionsController.transferTable]', err);
    return res.status(500).json({ error: 'Lỗi chuyển bàn' });
  }
}

// POST /api/merge-tables - Gộp các phiên chơi khác vào 1 phiên chính
async function mergeTables(req, res) {
  try {
    const { primary_session_id, merge_session_ids } = req.body || {};
    if (
      !primary_session_id ||
      !Array.isArray(merge_session_ids) ||
      merge_session_ids.length === 0
    ) {
      return res.status(400).json({ error: 'Cần chọn session chính và session để gộp' });
    }

    const now = new Date();
    const mergedTableIds = [];

    await db.withTransaction(async (connection) => {
      for (const mergeSessionId of merge_session_ids) {
        await connection.execute(
          `INSERT INTO session_merges (primary_session_id, merged_session_id, merged_at, merged_by)
           VALUES (?, ?, ?, ?)`,
          [Number(primary_session_id), Number(mergeSessionId), now, req.user.id]
        );

        const [mergedRows] = await connection.execute(
          `SELECT s.*, t.price_per_hour, t.type AS table_type
           FROM sessions s
           JOIN \`tables\` t ON s.table_id = t.id
           WHERE s.id = ? AND s.status = 'active'`,
          [Number(mergeSessionId)]
        );
        const mergedSession = mergedRows[0];
        if (!mergedSession) continue;

        await connection.execute('UPDATE orders SET session_id = ? WHERE session_id = ?', [
          Number(primary_session_id),
          Number(mergeSessionId),
        ]);

        const pricing = await pricingService.calculatePlayPricing(
          connection,
          mergedSession.start_time,
          now,
          mergedSession.table_type,
          mergedSession.price_per_hour,
          mergedSession.combo_hours,
          mergedSession.combo_price
        );

        await connection.execute(
          `UPDATE sessions
           SET end_time = ?, total_minutes = ?, total_amount = ?, status = 'completed'
           WHERE id = ?`,
          [now, pricing.total_minutes, pricing.total_amount, Number(mergeSessionId)]
        );

        await connection.execute("UPDATE `tables` SET status = 'available' WHERE id = ?", [
          mergedSession.table_id,
        ]);

        mergedTableIds.push(mergedSession.table_id);
      }
    });

    if (mergedTableIds.length > 0) {
      realtime.emitTablesUpdated(req, mergedTableIds);
    }
    realtime.emitOrderUpdated(req, Number(primary_session_id));

    return res.status(200).json({ message: 'Gộp bàn thành công' });
  } catch (err) {
    console.error('[SessionsController.mergeTables]', err);
    return res.status(500).json({ error: 'Lỗi gộp bàn' });
  }
}

module.exports = {
  startSession,
  getSession,
  cancelSession,
  transferTable,
  mergeTables,
};
