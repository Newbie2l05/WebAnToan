const db = require('../config/db');
const realtime = require('../services/realtimeService');

// GET /api/tables - Lấy danh sách bàn kèm phiên chơi, order đang mở và đặt bàn chờ
async function getTables(req, res) {
  try {
    const [tables, sessions, activeOrders, pendingReservations] = await Promise.all([
      db.query('SELECT * FROM `tables` WHERE active = 1 ORDER BY position_order, id'),
      db.query(`
        SELECT id, table_id, start_time, status, combo_id, combo_name, combo_hours,
               combo_price, combo_gift_type, combo_gift_name, qr_token
        FROM sessions
        WHERE status = 'active'
      `),
      db.query(`
        SELECT
          s.table_id,
          GROUP_CONCAT(CONCAT(oi.item_name, ' x', oi.quantity) ORDER BY oi.item_name SEPARATOR ', ') AS active_order_summary,
          COALESCE(SUM(oi.quantity), 0) AS active_order_count
        FROM orders o
        JOIN sessions s ON o.session_id = s.id
        JOIN order_items oi ON oi.order_id = o.id
        WHERE o.status = 'active' AND s.status = 'active'
        GROUP BY s.table_id
      `),
      db.query(`
        SELECT table_id, customer_name, customer_phone, note, reserved_time, id AS reservation_id
        FROM reservations
        WHERE status = 'pending'
        ORDER BY created_at DESC
      `),
    ]);

    const sessionMap = new Map(sessions.map((s) => [s.table_id, s]));
    const orderMap = new Map(activeOrders.map((o) => [o.table_id, o]));
    const reservationMap = new Map();
    for (const r of pendingReservations) {
      if (!reservationMap.has(r.table_id)) {
        reservationMap.set(r.table_id, r);
      }
    }

    const result = tables.map((table) => {
      const s = sessionMap.get(table.id);
      const o = orderMap.get(table.id);
      const r = reservationMap.get(table.id);

      return {
        ...table,
        session_id: s ? s.id : null,
        start_time: s ? s.start_time : null,
        session_status: s ? s.status : null,
        combo_id: s ? s.combo_id : null,
        combo_name: s ? s.combo_name : null,
        combo_hours: s ? s.combo_hours : null,
        combo_price: s ? s.combo_price : null,
        combo_gift_type: s ? s.combo_gift_type : null,
        combo_gift_name: s ? s.combo_gift_name : null,
        qr_token: s ? s.qr_token : null,
        active_order_summary: o ? o.active_order_summary : null,
        active_order_count: o ? Number(o.active_order_count || 0) : 0,
        reservation_id: r ? r.reservation_id : null,
        reservation_customer_name: r ? r.customer_name : null,
        reservation_customer_phone: r ? r.customer_phone : null,
        reservation_note: r ? r.note : null,
        reservation_time: r ? r.reserved_time : null,
      };
    });

    return res.status(200).json(result);
  } catch (err) {
    console.error('[TablesController.getTables]', err);
    return res.status(500).json({ error: 'Lỗi lấy danh sách bàn' });
  }
}

// POST /api/tables - Tạo bàn mới (chỉ admin)
async function createTable(req, res) {
  try {
    const { name, type, price_per_hour, position_order } = req.body || {};
    if (!name?.trim() || price_per_hour === undefined || price_per_hour === null) {
      return res.status(400).json({ error: 'name va price_per_hour la bat buoc' });
    }

    const safeType = type?.trim() ? type.trim() : 'standard';
    const result = await db.execute(
      `INSERT INTO \`tables\` (name, type, price_per_hour, position_order)
       VALUES (?, ?, ?, ?)`,
      [name.trim(), safeType, Number(price_per_hour), Number(position_order || 0)]
    );

    const table = await db.queryOne('SELECT * FROM `tables` WHERE id = ?', [result.insertId]);
    realtime.emitTableUpdated(req, result.insertId);
    return res.status(201).json(table);
  } catch (err) {
    console.error('[TablesController.createTable]', err);
    return res.status(500).json({ error: 'Lỗi tạo bàn' });
  }
}

// PUT /api/tables/:id - Cập nhật bàn (chỉ admin)
async function updateTable(req, res) {
  try {
    const id = Number(req.params.id);
    const { name, type, price_per_hour, position_order } = req.body || {};
    if (!name?.trim() || price_per_hour === undefined || price_per_hour === null) {
      return res.status(400).json({ error: 'name va price_per_hour la bat buoc' });
    }

    const safeType = type?.trim() ? type.trim() : 'standard';
    await db.execute(
      `UPDATE \`tables\`
       SET name = ?, type = ?, price_per_hour = ?, position_order = ?
       WHERE id = ? AND active = 1`,
      [name.trim(), safeType, Number(price_per_hour), Number(position_order || 0), id]
    );

    const table = await db.queryOne('SELECT * FROM `tables` WHERE id = ?', [id]);
    if (!table) {
      return res.status(404).json({ error: 'Ban khong ton tai' });
    }

    realtime.emitTableUpdated(req, id);
    return res.status(200).json(table);
  } catch (err) {
    console.error('[TablesController.updateTable]', err);
    return res.status(500).json({ error: 'Lỗi cập nhật bàn' });
  }
}

// DELETE /api/tables/:id - Xóa mềm bàn đang trống (chỉ admin)
async function deleteTable(req, res) {
  try {
    const id = Number(req.params.id);
    const table = await db.queryOne('SELECT * FROM `tables` WHERE id = ? AND active = 1', [id]);
    if (!table) {
      return res.status(404).json({ error: 'Ban khong ton tai' });
    }
    if (String(table.status).toLowerCase() !== 'available') {
      return res.status(400).json({ error: 'Chi xoa duoc ban dang trong' });
    }

    await db.execute('UPDATE `tables` SET active = 0 WHERE id = ?', [id]);
    realtime.emitTableUpdated(req, id);
    return res.status(200).json({ message: 'Da xoa ban' });
  } catch (err) {
    console.error('[TablesController.deleteTable]', err);
    return res.status(500).json({ error: 'Lỗi xóa bàn' });
  }
}

// POST /api/tables/import - Import danh sách bàn từ file CSV (chỉ admin)
async function importTablesCsv(req, res) {
  try {
    if (!req.file || !req.file.buffer || req.file.size === 0) {
      return res.status(400).json({ error: 'Khong tim thay file' });
    }

    const content = req.file.buffer.toString('utf8').replace(/^\uFEFF/, '');
    const lines = content.split(/\r?\n/).slice(1); // Bỏ dòng tiêu đề

    const importedIds = [];
    let successCount = 0;

    await db.withTransaction(async (connection) => {
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;

        const delimiter = line.includes(';') ? ';' : ',';
        const values = line.split(delimiter);
        if (values.length < 3) continue;

        const name = values[0].trim();
        if (!name) continue;

        const type = values[1].trim().toLowerCase() === 'vip' ? 'vip' : 'standard';
        const pricePerHour = Number(values[2].trim().replace(',', '.'));
        if (Number.isNaN(pricePerHour)) continue;

        const positionOrder = values.length >= 4 ? parseInt(values[3].trim(), 10) || 0 : 0;

        const [existingRows] = await connection.execute(
          'SELECT id FROM `tables` WHERE name = ? LIMIT 1',
          [name]
        );

        if (existingRows.length > 0) {
          const existingId = existingRows[0].id;
          await connection.execute(
            `UPDATE \`tables\`
             SET type = ?, price_per_hour = ?, position_order = ?, active = 1
             WHERE id = ?`,
            [type, pricePerHour, positionOrder, existingId]
          );
          importedIds.push(existingId);
        } else {
          const [insertResult] = await connection.execute(
            `INSERT INTO \`tables\` (name, type, price_per_hour, position_order)
             VALUES (?, ?, ?, ?)`,
            [name, type, pricePerHour, positionOrder]
          );
          importedIds.push(insertResult.insertId);
        }
        successCount++;
      }

      if (successCount === 0) {
        const err = new Error(
          'Khong co dong hop le de import. Hay dung file CSV mau va giu dung 4 cot: name,type,price_per_hour,position_order'
        );
        err.status = 400;
        throw err;
      }
    });

    realtime.emitTablesUpdated(req, importedIds);
    return res.status(200).json({ message: `Da import ${successCount} ban thanh cong` });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[TablesController.importTablesCsv]', err);
    return res.status(500).json({ error: 'Loi khi doc file CSV: ' + err.message });
  }
}

module.exports = {
  getTables,
  createTable,
  updateTable,
  deleteTable,
  importTablesCsv,
};
