const db = require('../config/db');

async function getHealth(req, res) {
  try {
    await db.testConnection();
    res.json({ status: 'ok', database: 'connected' });
  } catch (err) {
    res.status(503).json({
      status: 'degraded',
      database: 'disconnected',
      error: err.message,
    });
  }
}

module.exports = {
  getHealth,
};
