const crypto = require('crypto');
const db = require('../config/db');
const realtime = require('../services/realtimeService');

// POST /api/reservations - Đặt bàn trước
async function createReservation(req, res) {
  try {
    const { table_id, customer_name, customer_phone, reserved_time, note } = req.body || {};

    if (!table_id || !customer_name?.trim() || !reserved_time?.trim()) {
      return res.status(400).json({ error: 'Thiếu thông tin đặt bàn' });
    }

    const parsedTime = new Date(reserved_time);
    if (Number.isNaN(parsedTime.getTime())) {
      return res.status(400).json({ error: 'Thời gian đặt bàn không hợp lệ' });
    }

    await db.withTransaction(async (connection) => {
      const [tables] = await connection.execute('SELECT * FROM `tables` WHERE id = ?', [
        Number(table_id),
      ]);
      const table = tables[0];
      if (!table) {
        const err = new Error('Bàn không tồn tại');
        err.status = 404;
        throw err;
      }
      if (String(table.status).toLowerCase() !== 'available') {
        const err = new Error('Bàn này đang không trống để đặt trước');
        err.status = 400;
        throw err;
      }

      await connection.execute(
        `INSERT INTO reservations (table_id, customer_name, customer_phone, reserved_time, note, created_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          Number(table_id),
          customer_name.trim(),
          customer_phone?.trim() || null,
          parsedTime,
          note || null,
          req.user.id,
        ]
      );

      await connection.execute("UPDATE `tables` SET status = 'reserved' WHERE id = ?", [
        Number(table_id),
      ]);
    });

    realtime.emitTableUpdated(req, Number(table_id));
    return res.status(201).json({ message: 'Đặt bàn thành công' });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[ReservationsController.createReservation]', err);
    return res.status(500).json({ error: 'Lỗi đặt bàn' });
  }
}

// GET /api/reservations/table/:id - Xem thông tin đặt bàn đang chờ của 1 bàn
async function getTableReservation(req, res) {
  try {
    const tableId = Number(req.params.id);
    const reservation = await db.queryOne(
      `SELECT * FROM reservations
       WHERE table_id = ? AND status = 'pending'
       ORDER BY created_at DESC
       LIMIT 1`,
      [tableId]
    );

    if (!reservation) {
      return res.status(404).json({ error: 'Không tìm thấy thông tin đặt bàn' });
    }

    return res.status(200).json(reservation);
  } catch (err) {
    console.error('[ReservationsController.getTableReservation]', err);
    return res.status(500).json({ error: 'Lỗi lấy thông tin đặt bàn' });
  }
}

// POST /api/reservations/:id/cancel - Hủy đặt bàn
async function cancelReservation(req, res) {
  try {
    const id = Number(req.params.id);
    let tableId;

    await db.withTransaction(async (connection) => {
      const [rows] = await connection.execute('SELECT * FROM reservations WHERE id = ?', [id]);
      const reservation = rows[0];
      if (!reservation) {
        const err = new Error('Không tìm thấy');
        err.status = 404;
        throw err;
      }
      if (String(reservation.status).toLowerCase() !== 'pending') {
        const err = new Error('Không thể hủy');
        err.status = 400;
        throw err;
      }

      tableId = reservation.table_id;
      await connection.execute("UPDATE reservations SET status = 'cancelled' WHERE id = ?", [id]);
      await connection.execute("UPDATE `tables` SET status = 'available' WHERE id = ?", [tableId]);
    });

    realtime.emitTableUpdated(req, tableId);
    return res.status(200).json({ message: 'Đã hủy đặt bàn' });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[ReservationsController.cancelReservation]', err);
    return res.status(500).json({ error: 'Lỗi hủy đặt bàn' });
  }
}

// POST /api/reservations/:id/start - Khách đến nhận bàn, chuyển từ đặt trước sang đang chơi
async function startReservation(req, res) {
  try {
    const id = Number(req.params.id);
    let tableId;

    await db.withTransaction(async (connection) => {
      const [rows] = await connection.execute('SELECT * FROM reservations WHERE id = ?', [id]);
      const reservation = rows[0];
      if (!reservation) {
        const err = new Error('Không tìm thấy');
        err.status = 404;
        throw err;
      }
      if (String(reservation.status).toLowerCase() !== 'pending') {
        const err = new Error('Phiên đặt bàn này không còn hiệu lực');
        err.status = 400;
        throw err;
      }

      tableId = reservation.table_id;
      await connection.execute("UPDATE reservations SET status = 'completed' WHERE id = ?", [id]);
      const qrToken = crypto.randomBytes(16).toString('hex');
      await connection.execute(
        'INSERT INTO sessions (table_id, start_time, created_by, qr_token) VALUES (?, ?, ?, ?)',
        [tableId, new Date(), req.user.id, qrToken]
      );
      await connection.execute("UPDATE `tables` SET status = 'playing' WHERE id = ?", [tableId]);
    });

    realtime.emitTableUpdated(req, tableId);
    return res.status(200).json({ message: 'Mở bàn thành công từ trạng thái đặt trước' });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[ReservationsController.startReservation]', err);
    return res.status(500).json({ error: 'Lỗi mở bàn từ đặt trước' });
  }
}

module.exports = {
  createReservation,
  getTableReservation,
  cancelReservation,
  startReservation,
};
