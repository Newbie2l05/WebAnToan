// Cấu hình PM2 chạy ứng dụng BidaNode ở môi trường Production
module.exports = {
  apps: [
    {
      name: 'bida-node-prod',
      cwd: '../BidaNode',
      script: 'server.js',
      instances: 1, // Giữ 1 instance để Socket.IO & in-memory WAF cache đồng bộ nhất quán
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      env_production: {
        NODE_ENV: 'production',
        PORT: 5289,
        ENABLE_HTTPS: 'false', // Nginx đảm nhận SSL/TLS Let's Encrypt ở cổng 443
        TRUST_PROXY: 1,
      },
      error_file: '../BidaNode/logs/pm2-error.log',
      out_file: '../BidaNode/logs/pm2-out.log',
      merge_logs: true,
      time: true,
    },
  ],
};
