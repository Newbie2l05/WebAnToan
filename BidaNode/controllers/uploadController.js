const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const FRONTEND_DIR = path.resolve(
  __dirname,
  '..',
  process.env.FRONTEND_DIR || './public'
);
const ALLOWED_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];

/**
 * Kiểm tra Magic Bytes thực tế của file ảnh để chống giả mạo đuôi file (upload webshell/script)
 */
function hasValidImageMagicBytes(buffer, ext) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;

  // JPEG: FF D8 FF
  if (ext === '.jpg' || ext === '.jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (ext === '.png') {
    return (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    );
  }
  // GIF: 47 49 46 38 ("GIF8")
  if (ext === '.gif') {
    return buffer.subarray(0, 4).toString('ascii') === 'GIF8';
  }
  // WEBP: "RIFF" .... "WEBP"
  if (ext === '.webp') {
    return (
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

// POST /api/upload/image - Upload ảnh món ăn vào public/images/uploads
async function uploadImage(req, res) {
  try {
    if (!req.file || !req.file.buffer || req.file.size === 0) {
      return res.status(400).json({ error: 'Vui lòng chọn một file' });
    }

    const ext = path.extname(req.file.originalname || '').toLowerCase();
    if (!ALLOWED_EXTS.includes(ext)) {
      return res.status(400).json({
        error: `Định dạng không được hỗ trợ. Chỉ cho phép: ${ALLOWED_EXTS.join(', ')}`,
      });
    }

    if (req.file.size > 5 * 1024 * 1024) {
      return res.status(400).json({ error: 'Dung lượng file không được vượt quá 5MB' });
    }

    if (!hasValidImageMagicBytes(req.file.buffer, ext)) {
      return res.status(400).json({
        error: 'Nội dung file không khớp với định dạng ảnh hợp lệ (từ chối file giả mạo).',
      });
    }

    const uploadDir = path.join(FRONTEND_DIR, 'images', 'uploads');
    fs.mkdirSync(uploadDir, { recursive: true });

    const fileName = `${crypto.randomUUID().replace(/-/g, '')}${ext}`;
    const filePath = path.join(uploadDir, fileName);
    await fs.promises.writeFile(filePath, req.file.buffer);

    return res.status(200).json({ url: `/images/uploads/${fileName}` });
  } catch (err) {
    console.error('[UploadController.uploadImage]', err);
    return res.status(500).json({ error: 'Lỗi upload ảnh' });
  }
}

module.exports = {
  uploadImage,
};
