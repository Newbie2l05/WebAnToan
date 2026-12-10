const db = require('../config/db');

// GET /api/inventory-items - Lấy danh sách nguyên liệu kho (ưu tiên sắp hết lên đầu)
async function getInventoryItems(req, res) {
  try {
    const items = await db.query(`
      SELECT *
      FROM inventory_items
      WHERE active = 1
      ORDER BY
        CASE WHEN current_stock <= min_stock THEN 0 ELSE 1 END,
        name ASC
    `);
    return res.status(200).json(items);
  } catch (err) {
    console.error('[InventoryController.getInventoryItems]', err);
    return res.status(500).json({ error: 'Lỗi lấy danh sách kho' });
  }
}

// POST /api/inventory-items - Thêm nguyên liệu mới (chỉ admin)
async function createInventoryItem(req, res) {
  try {
    const { name, unit, current_stock, min_stock } = req.body || {};
    if (!name?.trim() || !unit?.trim()) {
      return res.status(400).json({ error: 'name và unit là bắt buộc' });
    }

    const result = await db.execute(
      `INSERT INTO inventory_items (name, unit, current_stock, min_stock)
       VALUES (?, ?, ?, ?)`,
      [name.trim(), unit.trim(), Number(current_stock || 0), Number(min_stock || 0)]
    );

    const item = await db.queryOne('SELECT * FROM inventory_items WHERE id = ?', [result.insertId]);
    return res.status(201).json(item);
  } catch (err) {
    console.error('[InventoryController.createInventoryItem]', err);
    return res.status(500).json({ error: 'Lỗi thêm nguyên liệu' });
  }
}

// PUT /api/inventory-items/:id - Cập nhật nguyên liệu (chỉ admin)
async function updateInventoryItem(req, res) {
  try {
    const id = Number(req.params.id);
    const { name, unit, current_stock, min_stock } = req.body || {};
    if (!name?.trim() || !unit?.trim()) {
      return res.status(400).json({ error: 'name và unit là bắt buộc' });
    }

    await db.execute(
      `UPDATE inventory_items
       SET name = ?, unit = ?, current_stock = ?, min_stock = ?
       WHERE id = ?`,
      [name.trim(), unit.trim(), Number(current_stock || 0), Number(min_stock || 0), id]
    );

    const item = await db.queryOne('SELECT * FROM inventory_items WHERE id = ?', [id]);
    if (!item) {
      return res.status(404).json({ error: 'Không tìm thấy nguyên liệu' });
    }
    return res.status(200).json(item);
  } catch (err) {
    console.error('[InventoryController.updateInventoryItem]', err);
    return res.status(500).json({ error: 'Lỗi cập nhật nguyên liệu' });
  }
}

// POST /api/inventory-items/:id/adjust - Nhập/xuất điều chỉnh tồn kho thủ công (chỉ admin)
async function adjustInventory(req, res) {
  try {
    const id = Number(req.params.id);
    const quantityChange = Number(req.body?.quantity_change || 0);
    const note = req.body?.note || null;

    if (quantityChange === 0) {
      return res.status(400).json({ error: 'quantity_change phải khác 0' });
    }

    let afterStock = 0;

    await db.withTransaction(async (connection) => {
      const [rows] = await connection.execute(
        'SELECT * FROM inventory_items WHERE id = ? AND active = 1',
        [id]
      );
      const item = rows[0];
      if (!item) {
        const err = new Error('Không tìm thấy nguyên liệu');
        err.status = 404;
        throw err;
      }

      const beforeStock = Number(item.current_stock);
      afterStock = beforeStock + quantityChange;
      if (afterStock < 0) {
        const err = new Error('Tồn kho không đủ để trừ');
        err.status = 400;
        throw err;
      }

      await connection.execute('UPDATE inventory_items SET current_stock = ? WHERE id = ?', [
        afterStock,
        id,
      ]);

      await connection.execute(
        `INSERT INTO inventory_transactions (
           inventory_item_id, transaction_type, quantity_change, stock_before, stock_after, note, created_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          quantityChange > 0 ? 'import' : 'manual_adjustment',
          quantityChange,
          beforeStock,
          afterStock,
          note,
          req.user.id,
        ]
      );
    });

    return res.status(200).json({ message: 'Đã cập nhật tồn kho', current_stock: afterStock });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[InventoryController.adjustInventory]', err);
    return res.status(500).json({ error: 'Lỗi điều chỉnh tồn kho' });
  }
}

// DELETE /api/inventory-items/:id - Ẩn nguyên liệu khỏi kho (chỉ admin)
async function deleteInventoryItem(req, res) {
  try {
    const id = Number(req.params.id);
    await db.execute('UPDATE inventory_items SET active = 0 WHERE id = ?', [id]);
    return res.status(200).json({ message: 'Đã ẩn nguyên liệu khỏi kho' });
  } catch (err) {
    console.error('[InventoryController.deleteInventoryItem]', err);
    return res.status(500).json({ error: 'Lỗi xóa nguyên liệu' });
  }
}

// POST /api/inventory-items/import - Import kho từ file CSV (chỉ admin)
async function importInventoryCsv(req, res) {
  try {
    if (!req.file || !req.file.buffer || req.file.size === 0) {
      return res.status(400).json({ error: 'Không tìm thấy file' });
    }

    const content = req.file.buffer.toString('utf8').replace(/^\uFEFF/, '');
    const lines = content.split(/\r?\n/).slice(1);
    let successCount = 0;

    await db.withTransaction(async (connection) => {
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;

        const values = line.split(',');
        if (values.length < 4) continue;

        const name = values[0].trim();
        const unit = values[1].trim();
        const currentStock = Number(values[2].trim()) || 0;
        const minStock = Number(values[3].trim()) || 0;

        if (!name || !unit) continue;

        const [existingRows] = await connection.execute(
          'SELECT id FROM inventory_items WHERE name = ? LIMIT 1',
          [name]
        );

        if (existingRows.length > 0) {
          await connection.execute(
            `UPDATE inventory_items
             SET unit = ?, current_stock = current_stock + ?, min_stock = ?, active = 1
             WHERE id = ?`,
            [unit, currentStock, minStock, existingRows[0].id]
          );
        } else {
          await connection.execute(
            `INSERT INTO inventory_items (name, unit, current_stock, min_stock)
             VALUES (?, ?, ?, ?)`,
            [name, unit, currentStock, minStock]
          );
        }
        successCount++;
      }
    });

    return res.status(200).json({ message: `Đã import ${successCount} nguyên liệu thành công` });
  } catch (err) {
    console.error('[InventoryController.importInventoryCsv]', err);
    return res.status(500).json({ error: 'Lỗi khi đọc file CSV: ' + err.message });
  }
}

module.exports = {
  getInventoryItems,
  createInventoryItem,
  updateInventoryItem,
  adjustInventory,
  deleteInventoryItem,
  importInventoryCsv,
};
