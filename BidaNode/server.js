require('dotenv').config();

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const selfsigned = require('selfsigned');
const { Server } = require('socket.io');

const db = require('./config/db');
const apiRoutes = require('./routes');
const securityService = require('./services/securityService');
const backupService = require('./services/backupService');
const {
  accessLogger,
  inputSanitizer,
  ddosProtection,
  wafMiddleware,
} = require('./middlewares/securityWaf');

const app = express();

const IS_PROD = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT) || 5289;
const ENABLE_HTTPS = process.env.ENABLE_HTTPS !== 'false';
const HTTPS_PORT = Number(process.env.HTTPS_PORT) || 5443;
const HTTPS_REDIRECT = process.env.HTTPS_REDIRECT !== 'false';
const TRUST_PROXY = process.env.TRUST_PROXY !== undefined ? Number(process.env.TRUST_PROXY) : 1;
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const JWT_SECRET =
  process.env.JWT_SECRET || 'billiard_club_secret_key_2024_node_express_32bytes';
const FRONTEND_DIR = path.resolve(
  __dirname,
  process.env.FRONTEND_DIR || './public'
);
const CERTS_DIR = path.resolve(__dirname, 'certs');

// Kiểm tra an toàn cấu hình khi chạy Production thực tế
if (IS_PROD) {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    console.error('[FATAL][Security] Trong NODE_ENV=production, bắt buộc đặt JWT_SECRET dài tối thiểu 32 ký tự trong .env!');
    process.exit(1);
  }
  if (!process.env.CORS_ORIGIN || process.env.CORS_ORIGIN === '*') {
    console.warn('[WARN][Security] Không nên để CORS_ORIGIN=* ở Production. Hãy đặt tên miền thật (VD: https://bida.example.com).');
  }
} else if (!process.env.JWT_SECRET) {
  console.warn('[Security] Đang dùng JWT_SECRET mặc định (chế độ dev). Hãy đặt JWT_SECRET mạnh trong .env khi lên Production.');
}

// Tin cậy Reverse Proxy (Nginx / Cloudflare) để lấy đúng IP thật của khách truy cập
app.set('trust proxy', TRUST_PROXY);

// 1. Security Headers chuẩn Production (Helmet + CSP + HSTS + ẩn X-Powered-By)
app.disable('x-powered-by');
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net'],
        scriptSrcAttr: ["'unsafe-inline'"], // Giữ tương thích với onclick trong HTML hiện có
        styleSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net', 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://cdn.jsdelivr.net', 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https://img.vietqr.io', 'https://images.unsplash.com'],
        connectSrc: ["'self'", 'ws:', 'wss:', 'https://cdn.jsdelivr.net'],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    hsts: ENABLE_HTTPS || TRUST_PROXY > 0
      ? { maxAge: 31536000, includeSubDomains: true, preload: true }
      : false,
  })
);

// 2. CORS Whitelist
const allowedOrigins =
  CORS_ORIGIN === '*'
    ? true
    : CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean);

app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  })
);

// 3. Body parser (giới hạn kích thước chống payload flood)
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));

// 4. Access Log chuẩn Apache + Input Sanitization + Anti-DDoS + WAF / IDS / IPS Middleware
app.use(accessLogger);
app.use(inputSanitizer);
app.use(ddosProtection);
app.use(wafMiddleware);

// 5. Rate limit toàn cục cho API (300 req / phút / IP)
app.use(
  '/api',
  rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Quá nhiều yêu cầu trong 1 phút. Vui lòng thử lại sau.' },
  })
);

// 6. Phục vụ file tĩnh Frontend
app.use(
  express.static(FRONTEND_DIR, {
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    },
  })
);

app.get('/', (req, res) => {
  res.redirect('/index.html');
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    env: IS_PROD ? 'production' : 'development',
    https: ENABLE_HTTPS,
    wafMode: securityService.getWafMode(),
  });
});

app.get('/table/:tableId', (req, res) => {
  res.sendFile(path.join(FRONTEND_DIR, 'table-order.html'));
});

app.get('/display/table/:tableId', (req, res) => {
  res.sendFile(path.join(FRONTEND_DIR, 'table-display.html'));
});

// API Routes
app.use('/api', apiRoutes);

// 404 cho API chưa khai báo
app.use('/api', (req, res) => {
  res.status(404).json({ error: `Không tìm thấy endpoint ${req.method} ${req.originalUrl}` });
});

// Global error handler (không rò rỉ chi tiết nội bộ ở Production)
app.use((err, req, res, next) => {
  console.error('[Server Error]', err);
  const status = err.status || 500;
  res.status(status).json({
    error: IS_PROD && status >= 500 ? 'Lỗi máy chủ nội bộ.' : err.message || 'Lỗi máy chủ nội bộ.',
  });
});

/**
 * Tải chứng chỉ SSL thật (Let's Encrypt / CA thương mại) qua SSL_CERT_PATH & SSL_KEY_PATH,
 * hoặc tự sinh chứng chỉ self-signed khi chạy thử nghiệm localhost.
 */
async function loadTlsCredentials() {
  const envCert = process.env.SSL_CERT_PATH;
  const envKey = process.env.SSL_KEY_PATH;

  if (envCert && envKey && fs.existsSync(envCert) && fs.existsSync(envKey)) {
    console.log(`[HTTPS] Đang sử dụng chứng chỉ SSL thực tế từ ${envCert}`);
    return {
      cert: fs.readFileSync(envCert),
      key: fs.readFileSync(envKey),
    };
  }

  if (!fs.existsSync(CERTS_DIR)) {
    fs.mkdirSync(CERTS_DIR, { recursive: true });
  }
  const keyPath = path.join(CERTS_DIR, 'server.key');
  const certPath = path.join(CERTS_DIR, 'server.cert');

  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    return {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
    };
  }

  const attrs = [{ name: 'commonName', value: process.env.APP_DOMAIN || 'localhost' }];
  const pems = await selfsigned.generate(attrs, {
    days: 365,
    keySize: 2048,
    extensions: [
      {
        name: 'subjectAltName',
        altNames: [
          { type: 2, value: 'localhost' },
          { type: 7, ip: '127.0.0.1' },
        ],
      },
    ],
  });

  fs.writeFileSync(keyPath, pems.private, 'utf8');
  fs.writeFileSync(certPath, pems.cert, 'utf8');
  console.log(`[HTTPS] Đã tự động tạo chứng chỉ SSL self-signed tại ${CERTS_DIR}`);

  return {
    key: pems.private,
    cert: pems.cert,
  };
}

function attachSocketIO(serverInstance) {
  const io = new Server(serverInstance, {
    cors: {
      origin: allowedOrigins,
      credentials: true,
    },
  });

  io.use(async (socket, next) => {
    const authHeader = socket.handshake.headers?.authorization || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const token =
      socket.handshake.auth?.token ||
      socket.handshake.query?.access_token ||
      bearerToken;

    if (!token) {
      return next(new Error('Unauthorized: Thiếu JWT token'));
    }

    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      if (decoded.jti) {
        const revoked = await db.queryOne(
          'SELECT id FROM revoked_tokens WHERE jti = ? LIMIT 1',
          [decoded.jti]
        );
        if (revoked) return next(new Error('Unauthorized: Phiên đã bị thu hồi'));
      }
      socket.user = {
        id: Number(decoded.id),
        username: decoded.username,
        full_name: decoded.full_name,
        role: decoded.role,
      };
      return next();
    } catch (err) {
      return next(new Error('Unauthorized: Token không hợp lệ hoặc đã hết hạn'));
    }
  });

  io.on('connection', (socket) => {
    console.log(`[Socket.IO] Connected: ${socket.user?.username} (${socket.id})`);
    socket.on('disconnect', (reason) => {
      console.log(`[Socket.IO] Disconnected: ${socket.user?.username} (${reason})`);
    });
  });

  app.set('io', io);
  securityService.setSocketIO(io);
  return io;
}

const activeServers = [];

async function start() {
  try {
    await db.testConnection();
    console.log(
      `[MySQL] Kết nối thành công tới ${process.env.DB_HOST}:${process.env.DB_PORT}/${process.env.DB_NAME}`
    );
    await securityService.initSecurityTables();
    await backupService.initAutoBackupFromDb();
    console.log(`[Security] Đã sẵn sàng bảng bảo mật & WAF chế độ ${securityService.getWafMode()}`);
  } catch (err) {
    console.warn(
      `[MySQL] Chưa kết nối được MySQL (${err.message}). Hãy bật MySQL trước khi gọi API.`
    );
  }

  if (ENABLE_HTTPS) {
    const creds = await loadTlsCredentials();
    const httpsServer = https.createServer(creds, app);
    const io = attachSocketIO(httpsServer);
    activeServers.push(httpsServer);

    httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
      console.log(`[HTTPS] Đang chạy an toàn tại https://localhost:${HTTPS_PORT}`);
      console.log(`[Static] Phục vụ Frontend từ: ${FRONTEND_DIR}`);
    });

    const httpServer = http.createServer((req, res) => {
      const forwardedProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
      // Nếu request đã đi qua Cloudflare Tunnel / Nginx HTTPS thì phục vụ thẳng, không redirect sang :5443
      if (HTTPS_REDIRECT && forwardedProto !== 'https') {
        const host = (req.headers.host || 'localhost').split(':')[0];
        const portSuffix = HTTPS_PORT === 443 ? '' : `:${HTTPS_PORT}`;
        res.writeHead(301, { Location: `https://${host}${portSuffix}${req.url}` });
        res.end();
      } else {
        app(req, res);
      }
    });
    activeServers.push(httpServer);

    if (!HTTPS_REDIRECT) {
      io.attach(httpServer);
    }

    httpServer.listen(PORT, '0.0.0.0', () => {
      if (HTTPS_REDIRECT) {
        console.log(`[HTTP] http://localhost:${PORT} -> tự động chuyển hướng sang HTTPS (${HTTPS_PORT})`);
      } else {
        console.log(`[HTTP] Đang chạy song song tại http://localhost:${PORT}`);
      }
    });
  } else {
    // Chế độ chạy sau Reverse Proxy Nginx (Nginx lo SSL/TLS Let's Encrypt, Node lắng nghe nội bộ)
    const httpServer = http.createServer(app);
    attachSocketIO(httpServer);
    activeServers.push(httpServer);
    httpServer.listen(PORT, '0.0.0.0', () => {
      console.log(`[Server] Đang chạy tại http://localhost:${PORT} (Proxy TLS mode)`);
    });
  }
}

// Graceful Shutdown chuẩn Production (đóng kết nối gọn gàng khi PM2/Docker restart)
function shutdown(signal) {
  console.log(`[Server] Nhận tín hiệu ${signal}, đang đóng kết nối an toàn...`);
  Promise.all(
    activeServers.map(
      (srv) => new Promise((resolve) => srv.close(() => resolve()))
    )
  ).finally(async () => {
    try {
      await db.pool.end();
    } catch {}
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

start();
