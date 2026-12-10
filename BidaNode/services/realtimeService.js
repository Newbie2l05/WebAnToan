// Helper phát sự kiện Realtime qua Socket.IO cho toàn bộ client đang kết nối

function emitTableUpdated(req, tableId = null) {
  const io = req.app.get('io');
  if (!io) return;
  io.emit('table-updated', {
    table_id: tableId,
    updated_at: new Date().toISOString(),
  });
}

function emitTablesUpdated(req, tableIds = []) {
  const io = req.app.get('io');
  if (!io) return;
  const uniqueIds = [...new Set(tableIds.map(Number))].sort((a, b) => a - b);
  io.emit('table-updated', {
    table_ids: uniqueIds,
    updated_at: new Date().toISOString(),
  });
}

function emitOrderUpdated(req, sessionId, orderId = null) {
  const io = req.app.get('io');
  if (!io) return;
  io.emit('order-updated', {
    session_id: Number(sessionId),
    order_id: orderId ? Number(orderId) : null,
    updated_at: new Date().toISOString(),
  });
}

function emitPaymentCompleted(req, sessionId, paymentId) {
  const io = req.app.get('io');
  if (!io) return;
  io.emit('payment-completed', {
    session_id: Number(sessionId),
    payment_id: Number(paymentId),
    updated_at: new Date().toISOString(),
  });
}

module.exports = {
  emitTableUpdated,
  emitTablesUpdated,
  emitOrderUpdated,
  emitPaymentCompleted,
};
