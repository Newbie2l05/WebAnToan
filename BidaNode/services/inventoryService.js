// Dịch vụ tự động trừ/hoàn kho nguyên liệu theo công thức món ăn

/**
 * Trừ kho (quantityDelta > 0) hoặc hoàn kho (quantityDelta < 0) trong transaction
 */
async function applyOrderDelta(
  connection,
  menuItemId,
  quantityDelta,
  createdBy,
  referenceType,
  referenceId,
  note = null
) {
  if (!quantityDelta) return;

  const [recipes] = await connection.execute(
    `SELECT
        mii.id,
        mii.menu_item_id,
        mii.inventory_item_id,
        mii.quantity_required,
        ii.name AS inventory_item_name,
        ii.unit AS inventory_unit,
        ii.current_stock,
        ii.min_stock,
        ii.active
     FROM menu_item_inventory mii
     JOIN inventory_items ii ON ii.id = mii.inventory_item_id
     WHERE mii.menu_item_id = ? AND ii.active = 1`,
    [menuItemId]
  );

  for (const recipe of recipes) {
    const requiredQty = Number(recipe.quantity_required) * Number(quantityDelta);
    const beforeStock = Number(recipe.current_stock);
    const afterStock = beforeStock - requiredQty;

    if (quantityDelta > 0 && afterStock < 0) {
      const err = new Error(`Kho không đủ cho nguyên liệu "${recipe.inventory_item_name}".`);
      err.status = 400;
      throw err;
    }

    await connection.execute('UPDATE inventory_items SET current_stock = ? WHERE id = ?', [
      afterStock,
      recipe.inventory_item_id,
    ]);

    await connection.execute(
      `INSERT INTO inventory_transactions (
          inventory_item_id, transaction_type, quantity_change, stock_before, stock_after,
          reference_type, reference_id, note, created_by
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        recipe.inventory_item_id,
        quantityDelta > 0 ? 'sale' : 'order_revert',
        -requiredQty,
        beforeStock,
        afterStock,
        referenceType,
        referenceId ?? null,
        note ?? null,
        createdBy ?? null,
      ]
    );
  }
}

/**
 * Hoàn kho toàn bộ các món của 1 order (khi hủy phiên chơi)
 */
async function restockOrder(connection, orderId, createdBy, referenceType, referenceId, note = null) {
  const [items] = await connection.execute('SELECT * FROM order_items WHERE order_id = ?', [
    orderId,
  ]);

  for (const item of items) {
    await applyOrderDelta(
      connection,
      item.menu_item_id,
      -Number(item.quantity),
      createdBy,
      referenceType,
      referenceId,
      note
    );
  }
}

module.exports = {
  applyOrderDelta,
  restockOrder,
};
