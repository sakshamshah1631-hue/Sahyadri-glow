import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const DIST_DIR = path.join(__dirname, 'dist');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const STORE_FILE = path.join(DATA_DIR, 'store.json');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');

// Default owner SHA-256 hash matches frontend DEFAULT_OWNER_PASSWORD_HASH
const DEFAULT_OWNER_HASH =
  '2011a5a05543e2c76b692851bbbd67b06f7f8184fe353a3ebec0581d60c5be7c';
const MAX_MEDIA_BYTES = 105 * 1024 * 1024; // 105MB ceiling for 100MB uploads

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function getStore() {
  const store = readJson(STORE_FILE, null);
  if (store && typeof store === 'object') {
    return {
      products: Array.isArray(store.products) ? store.products : [],
      collections: Array.isArray(store.collections) ? store.collections : [],
      upcomingIds: store.upcomingIds && typeof store.upcomingIds === 'object' ? store.upcomingIds : {},
      deletedIds: Array.isArray(store.deletedIds) ? store.deletedIds : [],
      tutorials: Array.isArray(store.tutorials) ? store.tutorials : [],
      siteContent: store.siteContent && typeof store.siteContent === 'object' ? store.siteContent : null,
      ownerPasswordHash: store.ownerPasswordHash || DEFAULT_OWNER_HASH,
      updatedAt: store.updatedAt || new Date().toISOString(),
    };
  }
  const initial = {
    products: [],
    collections: [],
    upcomingIds: {},
    deletedIds: [],
    tutorials: [],
    siteContent: null,
    ownerPasswordHash: DEFAULT_OWNER_HASH,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(STORE_FILE, initial);
  return initial;
}

function isAuthorizedOwner(req, store) {
  const provided = String(req.headers['x-owner-hash'] || '').trim().toLowerCase();
  if (!provided) return false;
  return (
    provided === String(store.ownerPasswordHash || DEFAULT_OWNER_HASH).toLowerCase() ||
    provided === DEFAULT_OWNER_HASH.toLowerCase()
  );
}

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.ico': 'image/x-icon',
};

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
}

function sendJson(res, status, data) {
  setSecurityHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function readBodyText(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveMediaFile(req, res, filePath) {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end('Media not found');
    return;
  }
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_MAP[ext] || 'application/octet-stream';
  const range = req.headers.range;

  setSecurityHeaders(res);
  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=31536000',
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': stat.size,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=31536000',
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(reqUrl.pathname);

  if (pathname === '/api/health' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, backend: 'sahyadri-node-store' });
  }

  if (pathname === '/api/store' && req.method === 'GET') {
    const store = getStore();
    return sendJson(res, 200, {
      products: store.products,
      collections: store.collections,
      upcomingIds: store.upcomingIds,
      deletedIds: store.deletedIds,
      tutorials: store.tutorials,
      siteContent: store.siteContent,
      ownerPasswordHash: store.ownerPasswordHash,
      updatedAt: store.updatedAt,
    });
  }

  if (pathname === '/api/store' && req.method === 'PUT') {
    const store = getStore();
    if (!isAuthorizedOwner(req, store)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    try {
      const raw = await readBodyText(req);
      const body = JSON.parse(raw);
      const next = {
        ...store,
        ...(Array.isArray(body.products) ? { products: body.products } : {}),
        ...(Array.isArray(body.collections) ? { collections: body.collections } : {}),
        ...(body.upcomingIds && typeof body.upcomingIds === 'object' ? { upcomingIds: body.upcomingIds } : {}),
        ...(Array.isArray(body.deletedIds) ? { deletedIds: body.deletedIds } : {}),
        ...(Array.isArray(body.tutorials) ? { tutorials: body.tutorials } : {}),
        ...(body.siteContent && typeof body.siteContent === 'object' ? { siteContent: body.siteContent } : {}),
        ...(typeof body.ownerPasswordHash === 'string' && body.ownerPasswordHash.length === 64
          ? { ownerPasswordHash: body.ownerPasswordHash }
          : {}),
        updatedAt: new Date().toISOString(),
      };
      writeJsonAtomic(STORE_FILE, next);
      return sendJson(res, 200, { ok: true, updatedAt: next.updatedAt });
    } catch (err) {
      return sendJson(res, 400, { error: err?.message || 'Invalid JSON' });
    }
  }

  if (pathname === '/api/media' && req.method === 'POST') {
    const store = getStore();
    if (!isAuthorizedOwner(req, store)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    const rawExt = String(reqUrl.searchParams.get('ext') || 'mp4')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
    const safeExt = ['mp4', 'webm', 'mov', 'm4v', 'jpg', 'jpeg', 'png', 'webp', 'gif'].includes(rawExt)
      ? rawExt
      : 'bin';
    const fileName = `media_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${safeExt}`;
    const destPath = path.join(MEDIA_DIR, fileName);

    let received = 0;
    let aborted = false;
    const writeStream = fs.createWriteStream(destPath);

    req.on('data', (chunk) => {
      received += chunk.length;
      if (received > MAX_MEDIA_BYTES) {
        aborted = true;
        writeStream.destroy();
        fs.rm(destPath, { force: true }, () => {});
        sendJson(res, 413, { error: 'File exceeds 100MB limit' });
        req.destroy();
      }
    });

    req.pipe(writeStream);
    writeStream.on('finish', () => {
      if (!aborted) {
        sendJson(res, 200, { url: `/api/media/${fileName}` });
      }
    });
    writeStream.on('error', () => {
      if (!aborted) sendJson(res, 500, { error: 'Failed to save media file' });
    });
    return;
  }

  if (pathname.startsWith('/api/media/') && req.method === 'GET') {
    const safeFile = path.basename(pathname.slice('/api/media/'.length));
    return serveMediaFile(req, res, path.join(MEDIA_DIR, safeFile));
  }

  if (pathname === '/api/orders' && req.method === 'POST') {
    try {
      const raw = await readBodyText(req, 1024 * 1024);
      const order = JSON.parse(raw);
      const orders = readJson(ORDERS_FILE, []);
      const record = {
        ...order,
        id: order.id || `ord_${Date.now()}`,
        created_at: order.created_at || new Date().toISOString(),
      };
      orders.unshift(record);
      writeJsonAtomic(ORDERS_FILE, orders);
      return sendJson(res, 201, { ok: true, order: record });
    } catch {
      return sendJson(res, 400, { error: 'Invalid order payload' });
    }
  }

  if (pathname === '/api/orders' && req.method === 'GET') {
    const store = getStore();
    if (!isAuthorizedOwner(req, store)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    return sendJson(res, 200, readJson(ORDERS_FILE, []));
  }

  if (pathname.startsWith('/api/orders/') && req.method === 'PATCH') {
    const store = getStore();
    if (!isAuthorizedOwner(req, store)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    const orderId = decodeURIComponent(pathname.slice('/api/orders/'.length));
    try {
      const raw = await readBodyText(req, 64 * 1024);
      const { status } = JSON.parse(raw);
      const orders = readJson(ORDERS_FILE, []);
      const updated = orders.map((o) => (o.id === orderId ? { ...o, status } : o));
      writeJsonAtomic(ORDERS_FILE, updated);
      return sendJson(res, 200, { ok: true });
    } catch {
      return sendJson(res, 400, { error: 'Invalid update' });
    }
  }

  // Static files + SPA fallback from dist/
  let targetPath = path.join(DIST_DIR, pathname === '/' ? 'index.html' : pathname);
  if (!targetPath.startsWith(DIST_DIR) || !fs.existsSync(targetPath) || fs.statSync(targetPath).isDirectory()) {
    targetPath = path.join(DIST_DIR, 'index.html');
  }
  if (!fs.existsSync(targetPath)) {
    res.writeHead(404);
    res.end('Not built yet. Run npm run build.');
    return;
  }
  const ext = path.extname(targetPath).toLowerCase();
  const mime = MIME_MAP[ext] || 'application/octet-stream';
  setSecurityHeaders(res);
  res.writeHead(200, {
    'Content-Type': mime,
    'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=31536000',
  });
  fs.createReadStream(targetPath).pipe(res);
});

server.listen(PORT, () => {
  console.log(`Sahyadri Glow server listening on port ${PORT}`);
});
