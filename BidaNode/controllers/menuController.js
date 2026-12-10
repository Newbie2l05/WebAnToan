const db = require('../config/db');
const { MENU_LISTING_SQL } = require('./tableQrOrdersController');

// GET /api/menu - Lấy danh sách danh mục kèm món ăn & trạng thái tồn kho
async function getMenu(req, res) {
  try {
    const [categories, items] = await Promise.all([
      db.query('SELECT * FROM menu_categories WHERE active = 1 ORDER BY sort_order'),
      db.query(MENU_LISTING_SQL),
    ]);

    const menu = categories.map((cat) => ({
      id: cat.id,
      name: cat.name,
      icon: cat.icon,
      sort_order: cat.sort_order,
      active: cat.active,
      items: items.filter((item) => item.category_id === cat.id),
    }));

    return res.status(200).json(menu);
  } catch (err) {
    console.error('[MenuController.getMenu]', err);
    return res.status(500).json({ error: 'Lỗi lấy danh sách menu' });
  }
}

// GET /api/menu-categories - Lấy danh sách danh mục món
async function getCategories(req, res) {
  try {
    const categories = await db.query(
      'SELECT * FROM menu_categories WHERE active = 1 ORDER BY sort_order'
    );
    return res.status(200).json(categories);
  } catch (err) {
    console.error('[MenuController.getCategories]', err);
    return res.status(500).json({ error: 'Lỗi lấy danh mục menu' });
  }
}

// POST /api/menu - Thêm món mới (chỉ admin)
async function createMenuItem(req, res) {
  try {
    const { category_id, name, price, unit, description, image_url } = req.body || {};
    if (!category_id || !name?.trim() || price === undefined || price === null) {
      return res.status(400).json({ error: 'category_id, name, price là bắt buộc' });
    }

    const result = await db.execute(
      `INSERT INTO menu_items (category_id, name, price, unit, description, image_url)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        Number(category_id),
        name.trim(),
        Number(price),
        unit?.trim() || 'cái',
        description?.trim() || null,
        image_url?.trim() || null,
      ]
    );

    const item = await db.queryOne('SELECT * FROM menu_items WHERE id = ?', [result.insertId]);
    return res.status(201).json(item);
  } catch (err) {
    console.error('[MenuController.createMenuItem]', err);
    return res.status(500).json({ error: 'Lỗi thêm món' });
  }
}

// PUT /api/menu/:id - Cập nhật thông tin món (chỉ admin)
async function updateMenuItem(req, res) {
  try {
    const id = Number(req.params.id);
    const { category_id, name, price, unit, description, image_url } = req.body || {};

    await db.execute(
      `UPDATE menu_items
       SET category_id = ?, name = ?, price = ?, unit = ?, description = ?, image_url = ?
       WHERE id = ?`,
      [
        Number(category_id),
        name?.trim() || '',
        Number(price),
        unit?.trim() || 'cái',
        description?.trim() || null,
        image_url?.trim() || null,
        id,
      ]
    );

    const item = await db.queryOne('SELECT * FROM menu_items WHERE id = ?', [id]);
    if (!item) {
      return res.status(404).json({ error: 'Món không tồn tại' });
    }
    return res.status(200).json(item);
  } catch (err) {
    console.error('[MenuController.updateMenuItem]', err);
    return res.status(500).json({ error: 'Lỗi cập nhật món' });
  }
}

// DELETE /api/menu/:id - Ẩn món khỏi menu (chỉ admin)
async function deleteMenuItem(req, res) {
  try {
    const id = Number(req.params.id);
    await db.execute('UPDATE menu_items SET active = 0 WHERE id = ?', [id]);
    return res.status(200).json({ message: 'Đã xóa món' });
  } catch (err) {
    console.error('[MenuController.deleteMenuItem]', err);
    return res.status(500).json({ error: 'Lỗi xóa món' });
  }
}

// GET /api/menu/:id/recipe - Lấy công thức nguyên liệu của 1 món (chỉ admin)
async function getMenuRecipe(req, res) {
  try {
    const id = Number(req.params.id);
    const ingredients = await db.query(
      `SELECT
         mii.*,
         ii.name AS inventory_item_name,
         ii.unit AS inventory_unit,
         ii.current_stock,
         ii.min_stock,
         ii.active
       FROM menu_item_inventory mii
       JOIN inventory_items ii ON ii.id = mii.inventory_item_id
       WHERE mii.menu_item_id = ?
       ORDER BY ii.name`,
      [id]
    );

    return res.status(200).json({ menu_item_id: id, ingredients });
  } catch (err) {
    console.error('[MenuController.getMenuRecipe]', err);
    return res.status(500).json({ error: 'Lỗi lấy công thức kho' });
  }
}

// PUT /api/menu/:id/recipe - Lưu công thức nguyên liệu cho món (chỉ admin)
async function updateMenuRecipe(req, res) {
  try {
    const id = Number(req.params.id);
    const rawIngredients = Array.isArray(req.body?.ingredients) ? req.body.ingredients : [];

    // Lọc hợp lệ và loại trùng inventory_item_id
    const seen = new Set();
    const normalized = [];
    for (const item of rawIngredients) {
      const invId = Number(item.inventory_item_id);
      const qty = Number(item.quantity_required);
      if (!invId || !qty || qty <= 0 || seen.has(invId)) continue;
      seen.add(invId);
      normalized.push({ inventory_item_id: invId, quantity_required: qty });
    }

    await db.withTransaction(async (connection) => {
      const [existsRows] = await connection.execute(
        'SELECT COUNT(*) AS cnt FROM menu_items WHERE id = ? AND active = 1',
        [id]
      );
      if (Number(existsRows[0]?.cnt || 0) === 0) {
        const err = new Error('Món không tồn tại');
        err.status = 404;
        throw err;
      }

      await connection.execute('DELETE FROM menu_item_inventory WHERE menu_item_id = ?', [id]);

      for (const ing of normalized) {
        await connection.execute(
          `INSERT INTO menu_item_inventory (menu_item_id, inventory_item_id, quantity_required)
           VALUES (?, ?, ?)`,
          [id, ing.inventory_item_id, ing.quantity_required]
        );
      }
    });

    return res.status(200).json({
      message: 'Đã cập nhật công thức kho',
      ingredients: normalized,
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[MenuController.updateMenuRecipe]', err);
    return res.status(500).json({ error: 'Lỗi cập nhật công thức kho' });
  }
}

module.exports = {
  getMenu,
  getCategories,
  createMenuItem,
  updateMenuItem,
  deleteMenuItem,
  getMenuRecipe,
  updateMenuRecipe,
};
