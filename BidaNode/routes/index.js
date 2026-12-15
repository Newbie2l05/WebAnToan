const express = require('express');
const multer = require('multer');
const rateLimit = require('express-rate-limit');

const { verifyToken, requireRole } = require('../middlewares/auth');
const securityService = require('../services/securityService');

const healthController = require('../controllers/healthController');
const authController = require('../controllers/authController');
const usersController = require('../controllers/usersController');
const dashboardController = require('../controllers/dashboardController');
const tablesController = require('../controllers/tablesController');
const sessionsController = require('../controllers/sessionsController');
const reservationsController = require('../controllers/reservationsController');
const ordersController = require('../controllers/ordersController');
const tableQrOrdersController = require('../controllers/tableQrOrdersController');
const menuController = require('../controllers/menuController');
const inventoryController = require('../controllers/inventoryController');
const paymentsController = require('../controllers/paymentsController');
const customersController = require('../controllers/customersController');
const uploadController = require('../controllers/uploadController');
const chatbotController = require('../controllers/chatbotController');
const securityController = require('../controllers/securityController');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
});

// Rate Limiter chống Brute-Force đăng nhập (tối đa 20 lượt/15 phút/IP)
const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler: async (req, res) => {
    const ip = securityService.getClientIp(req);
    await securityService.logSecurityEvent({
      ip,
      method: req.method,
      path: req.originalUrl,
      attackType: 'RATE_LIMIT_LOGIN',
      payload: 'Vượt ngưỡng yêu cầu đăng nhập (20 req / 15 phút)',
      action: 'BLOCKED',
      userAgent: req.headers['user-agent'] || '',
    });
    res.status(429).json({
      error: 'Bạn gửi quá nhiều yêu cầu đăng nhập. Vui lòng thử lại sau 15 phút.',
    });
  },
});

// Rate Limiter chống spam/DDoS gọi món QR công khai (tối đa 30 lượt/5 phút/IP)
const publicQrRateLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: async (req, res) => {
    const ip = securityService.getClientIp(req);
    await securityService.logSecurityEvent({
      ip,
      method: req.method,
      path: req.originalUrl,
      attackType: 'DDOS_FLOOD',
      payload: 'Spam API gọi món QR công khai (>30 req / 5 phút)',
      action: 'BLOCKED',
      userAgent: req.headers['user-agent'] || '',
    });
    res.status(429).json({
      error: 'Quá nhiều yêu cầu gọi món từ thiết bị này. Vui lòng chờ vài phút.',
    });
  },
});

const requireAdmin = requireRole('admin');

// ==================== PUBLIC ROUTES ====================
router.get('/health', healthController.getHealth);
router.post('/login', loginRateLimiter, authController.login);

// QR Order công khai & Màn hình phụ hiển thị QR động theo từng phiên tại bàn
router.get('/public/tables/:tableId/display', tableQrOrdersController.getTableDisplayStatus);
router.get('/public/tables/:tableId/order', tableQrOrdersController.getTableOrderPage);
router.post('/public/tables/:tableId/order-requests', publicQrRateLimiter, tableQrOrdersController.createTableOrderRequest);

// ==================== PROTECTED ROUTES (JWT) ====================
router.use(verifyToken);

// Tự động ghi Audit Log cho các thao tác ghi/sửa/xóa dữ liệu quan trọng
router.use((req, res, next) => {
  const isMutation = ['POST', 'PUT', 'DELETE'].includes(req.method);
  const skipAudit =
    req.path.startsWith('/security') ||
    req.path.startsWith('/staff-users') ||
    req.path === '/me';

  if (isMutation && !skipAudit) {
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 400 && req.user) {
        securityService.logAudit({
          req,
          action: `${req.method} ${req.path}`,
          target: req.params?.id ? `id=${req.params.id}` : req.path,
          details: { statusCode: res.statusCode },
        });
      }
    });
  }
  next();
});

// Auth
router.get('/me', authController.me);
router.post('/logout', authController.logout);

// Dashboard & Báo cáo hiệu suất bàn
router.get('/dashboard', dashboardController.getDashboard);
router.get('/reports/table-efficiency', dashboardController.getTableEfficiency);

// Quản lý bàn
router.get('/tables', tablesController.getTables);
router.post('/tables', requireAdmin, tablesController.createTable);
router.put('/tables/:id', requireAdmin, tablesController.updateTable);
router.delete('/tables/:id', requireAdmin, tablesController.deleteTable);
router.post('/tables/import', requireAdmin, upload.single('file'), tablesController.importTablesCsv);

// Phiên chơi (Sessions)
router.post('/start-session', sessionsController.startSession);
router.get('/session/:id', sessionsController.getSession);
router.post('/sessions/:id/cancel', sessionsController.cancelSession);
router.post('/transfer-table', sessionsController.transferTable);
router.post('/merge-tables', sessionsController.mergeTables);

// Đặt bàn (Reservations)
router.post('/reservations', reservationsController.createReservation);
router.get('/reservations/table/:id', reservationsController.getTableReservation);
router.post('/reservations/:id/cancel', reservationsController.cancelReservation);
router.post('/reservations/:id/start', reservationsController.startReservation);

// Gọi món (Orders)
router.post('/order', ordersController.addToOrder);
router.get('/order/:session_id', ordersController.getOrder);
router.put('/order-item/:id', ordersController.updateOrderItem);
router.delete('/order-item/:id', ordersController.deleteOrderItem);

// QR Order chờ duyệt (phía nhân viên) & Network Info
router.get('/table-order-requests/session/:sessionId', tableQrOrdersController.getPendingBySession);
router.get('/table-order-requests/pending-summary', tableQrOrdersController.getPendingSummary);
router.post('/table-order-requests/:id/approve', tableQrOrdersController.approveRequest);
router.post('/table-order-requests/:id/reject', tableQrOrdersController.rejectRequest);
router.get('/network-info', tableQrOrdersController.getNetworkInfo);

// Menu & Công thức kho
router.get('/menu', menuController.getMenu);
router.get('/menu-categories', menuController.getCategories);
router.post('/menu', requireAdmin, menuController.createMenuItem);
router.put('/menu/:id', requireAdmin, menuController.updateMenuItem);
router.delete('/menu/:id', requireAdmin, menuController.deleteMenuItem);
router.get('/menu/:id/recipe', requireAdmin, menuController.getMenuRecipe);
router.put('/menu/:id/recipe', requireAdmin, menuController.updateMenuRecipe);

// Upload ảnh (Admin)
router.post('/upload/image', requireAdmin, upload.single('file'), uploadController.uploadImage);

// Kho nguyên liệu (Inventory)
router.get('/inventory-items', inventoryController.getInventoryItems);
router.post('/inventory-items', requireAdmin, inventoryController.createInventoryItem);
router.put('/inventory-items/:id', requireAdmin, inventoryController.updateInventoryItem);
router.post('/inventory-items/:id/adjust', requireAdmin, inventoryController.adjustInventory);
router.delete('/inventory-items/:id', requireAdmin, inventoryController.deleteInventoryItem);
router.post(
  '/inventory-items/import',
  requireAdmin,
  upload.single('file'),
  inventoryController.importInventoryCsv
);

// Thanh toán, Phụ thu & Cài đặt hệ thống
router.get('/surcharges', paymentsController.getSurcharges);
router.post('/payment', paymentsController.createPayment);
router.get('/payments', paymentsController.getPayments);
router.delete('/payments/:id', requireAdmin, paymentsController.deletePayment);
router.get('/settings', paymentsController.getSettings);
router.put('/settings', requireAdmin, paymentsController.updateSettings);

// Khách hàng thành viên (Membership)
router.get('/customers', customersController.getCustomers);
router.get('/customers/lookup', customersController.lookupCustomer);
router.get('/customers/:id', customersController.getCustomer);
router.get('/customers/:id/payments', customersController.getCustomerPayments);
router.get('/customers/:id/points-history', customersController.getPointsHistory);
router.put('/customers/:id', customersController.updateCustomer);

// Quản lý tài khoản nhân viên (Admin)
router.get('/staff-users', requireAdmin, usersController.getStaffUsers);
router.post('/staff-users', requireAdmin, usersController.createStaffUser);
router.put('/staff-users/:id', requireAdmin, usersController.updateStaffUser);
router.delete('/staff-users/:id', requireAdmin, usersController.deleteStaffUser);

// Chatbot
router.get('/check-availability', chatbotController.checkAvailability);
router.post('/book-table', chatbotController.bookTable);
router.get('/chatbot/prices', chatbotController.getPrices);
router.get('/chatbot/status', chatbotController.getStatus);
router.get('/chatbot/revenue', chatbotController.getRevenue);
router.get('/chatbot/menu', chatbotController.getMenu);

// ==================== SECURITY, IDS/IPS, 2FA & BACKUP (ADMIN) ====================
router.get('/security/overview', requireAdmin, securityController.getOverview);
router.put('/security/waf-mode', requireAdmin, securityController.updateWafMode);
router.get('/security/logs/export.csv', requireAdmin, securityController.exportSecurityLogsCsv);
router.post('/security/revoke-sessions', requireAdmin, securityController.revokeAllMySessions);
router.post('/security/block-ip', requireAdmin, securityController.blockIp);
router.delete('/security/block-ip/:ip', requireAdmin, securityController.unblockIp);
router.delete('/security/logs', requireAdmin, securityController.clearSecurityLogs);
router.get('/security/raw-logs/:type', requireAdmin, securityController.getRawLogs);

router.post('/security/2fa/setup', requireAdmin, securityController.setup2FA);
router.post('/security/2fa/enable', requireAdmin, securityController.enable2FA);
router.post('/security/2fa/disable', requireAdmin, securityController.disable2FA);
router.post('/security/change-password', requireAdmin, securityController.changePassword);
router.put('/security/access-review/:userId/toggle', requireAdmin, securityController.toggleUserAccess);
router.put('/security/access-review/:userId/role', requireAdmin, securityController.updateUserRole);
router.post('/security/access-review/:userId/2fa/setup', requireAdmin, securityController.setupUser2FA);
router.post('/security/access-review/:userId/2fa/enable', requireAdmin, securityController.enableUser2FA);
router.post('/security/access-review/:userId/2fa/disable', requireAdmin, securityController.disableUser2FA);

router.post('/security/dependency-audit', requireAdmin, securityController.runDependencyAudit);
router.post('/security/incidents', requireAdmin, securityController.createIncident);
router.put('/security/incidents/:id', requireAdmin, securityController.updateIncident);

router.post('/security/backups', requireAdmin, securityController.createBackup);
router.put('/security/backups/schedule', requireAdmin, securityController.updateBackupSchedule);
router.post('/security/backups/verify-all', requireAdmin, securityController.verifyAllBackups);
router.get('/security/backups/:fileName/download', requireAdmin, securityController.downloadBackup);
router.post('/security/backups/:fileName/restore', requireAdmin, securityController.restoreBackup);
router.delete('/security/backups/:fileName', requireAdmin, securityController.deleteBackup);

module.exports = router;
