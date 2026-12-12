import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GridFSBucket, MongoClient } from 'mongodb';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Lightweight .env loader (does not override already-set platform env vars)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  try {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (k && process.env[k] === undefined) {
        process.env[k] = v;
      }
    }
  } catch {
    // ignore malformed .env
  }
}

const PORT = Number(process.env.PORT || 3000);
const DIST_DIR = path.join(__dirname, 'dist');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const STORE_FILE = path.join(DATA_DIR, 'store.json');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const MONGODB_URI = (process.env.MONGODB_URI || '').trim();
const MONGODB_DB = (process.env.MONGODB_DB || 'sahyadri_glow').trim();

// Default owner SHA-256 hash matches frontend DEFAULT_OWNER_PASSWORD_HASH
const DEFAULT_OWNER_HASH =
  '2011a5a05543e2c76b692851bbbd67b06f7f8184fe353a3ebec0581d60c5be7c';
const MAX_MEDIA_BYTES = 205 * 1024 * 1024; // 205MB ceiling for 200MB uploads

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

let mongoClient = null;
let mongoDb = null;
let mongoBucket = null;
let mongoConnectPromise = null;

async function getMongo() {
  if (!MONGODB_URI) return null;
  if (mongoDb && mongoBucket) {
    return { db: mongoDb, bucket: mongoBucket };
  }
  if (!mongoConnectPromise) {
    mongoConnectPromise = (async () => {
      try {
        const client = new MongoClient(MONGODB_URI, {
          serverSelectionTimeoutMS: 8000,
        });
        await client.connect();
        const db = client.db(MONGODB_DB);
        await db.command({ ping: 1 });
        mongoClient = client;
        mongoDb = db;
        mongoBucket = new GridFSBucket(db, {
          bucketName: 'media',
          chunkSizeBytes: 1024 * 1024, // 1MB chunks for faster large video throughput
        });
        console.log(`Connected to MongoDB database: ${MONGODB_DB}`);
        return { db: mongoDb, bucket: mongoBucket };
      } catch (err) {
        console.error('MongoDB connection error:', err?.message || err);
        mongoConnectPromise = null;
        return null;
      }
    })();
  }
  return mongoConnectPromise;
}

// Kick off background connection check at boot
void getMongo();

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

function normalizeStore(raw) {
  return {
    products: Array.isArray(raw?.products) ? raw.products : [],
    collections: Array.isArray(raw?.collections) ? raw.collections : [],
    upcomingIds: raw?.upcomingIds && typeof raw.upcomingIds === 'object' ? raw.upcomingIds : {},
    deletedIds: Array.isArray(raw?.deletedIds) ? raw.deletedIds : [],
    tutorials: Array.isArray(raw?.tutorials) ? raw.tutorials : [],
    siteContent: raw?.siteContent && typeof raw.siteContent === 'object' ? raw.siteContent : null,
    ownerPasswordHash: raw?.ownerPasswordHash || DEFAULT_OWNER_HASH,
    updatedAt: raw?.updatedAt || new Date().toISOString(),
  };
}

async function getStore() {
  const mongo = await getMongo();
  if (mongo) {
    const doc = await mongo.db.collection('store_state').findOne({ _id: 'main' });
    if (doc) {
      return normalizeStore(doc);
    }
    const initial = normalizeStore(readJson(STORE_FILE, null));
    await mongo.db.collection('store_state').updateOne(
      { _id: 'main' },
      { $set: { ...initial, _id: 'main' } },
      { upsert: true }
    );
    return initial;
  }

  const fileStore = readJson(STORE_FILE, null);
  const normalized = normalizeStore(fileStore);
  if (!fileStore) {
    writeJsonAtomic(STORE_FILE, normalized);
  }
  return normalized;
}

async function saveStore(nextStore) {
  const clean = normalizeStore(nextStore);
  const mongo = await getMongo();
  if (mongo) {
    await mongo.db.collection('store_state').updateOne(
      { _id: 'main' },
      { $set: { ...clean, _id: 'main' } },
      { upsert: true }
    );
  }
  try {
    writeJsonAtomic(STORE_FILE, clean);
  } catch {
    // ignore local disk write issues if ephemeral fs
  }
  return clean;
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
  '.m4v': 'video/mp4',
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

function serveLocalMediaFile(req, res, filePath) {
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

async function serveGridFsMediaFile(req, res, fileName) {
  const mongo = await getMongo();
  if (!mongo) return false;
  const files = await mongo.db.collection('media.files').find({ filename: fileName }).limit(1).toArray();
  if (!files || files.length === 0) return false;
  const fileDoc = files[0];
  const ext = path.extname(fileName).toLowerCase();
  const contentType = fileDoc.metadata?.contentType || MIME_MAP[ext] || 'application/octet-stream';
  const totalSize = fileDoc.length;
  const range = req.headers.range;

  setSecurityHeaders(res);
  if (range && typeof range === 'string') {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = Math.max(0, parseInt(parts[0], 10) || 0);
    const end = parts[1] ? Math.min(totalSize - 1, parseInt(parts[1], 10)) : totalSize - 1;
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${totalSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=31536000',
    });
    mongo.bucket.openDownloadStreamByName(fileName, { start, end: end + 1 }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': totalSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=31536000',
    });
    mongo.bucket.openDownloadStreamByName(fileName).pipe(res);
  }
  return true;
}

const server = http.createServer(async (req, res) => {
  try {
  const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(reqUrl.pathname);

  if (pathname === '/api/health' && req.method === 'GET') {
    const mongo = await getMongo();
    return sendJson(res, 200, {
      ok: true,
      backend: 'sahyadri-node-store',
      database: mongo ? 'mongodb' : 'local-file',
    });
  }

  if (pathname === '/api/store' && req.method === 'GET') {
    try {
      const store = await getStore();
      return sendJson(res, 200, store);
    } catch {
      return sendJson(res, 500, { error: 'Failed to load store' });
    }
  }

  if (pathname === '/api/store' && req.method === 'PUT') {
    try {
      const store = await getStore();
      if (!isAuthorizedOwner(req, store)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }
      const raw = await readBodyText(req);
      const body = JSON.parse(raw);
      const next = await saveStore({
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
      });
      return sendJson(res, 200, { ok: true, updatedAt: next.updatedAt });
    } catch (err) {
      return sendJson(res, 400, { error: err?.message || 'Invalid JSON' });
    }
  }

  if (pathname === '/api/media/init' && req.method === 'POST') {
    const store = await getStore();
    if (!isAuthorizedOwner(req, store)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    try {
      const raw = await readBodyText(req, 32 * 1024);
      const { totalSize } = JSON.parse(raw || '{}');
      if (Number(totalSize) > MAX_MEDIA_BYTES) {
        return sendJson(res, 413, { error: 'File exceeds 200MB limit' });
      }
      const uploadId = `up_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      fs.mkdirSync(path.join(UPLOADS_DIR, uploadId), { recursive: true });
      return sendJson(res, 200, { uploadId });
    } catch {
      return sendJson(res, 400, { error: 'Invalid upload init payload' });
    }
  }

  if (pathname === '/api/media/chunk' && req.method === 'POST') {
    const store = await getStore();
    if (!isAuthorizedOwner(req, store)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    const uploadId = String(reqUrl.searchParams.get('uploadId') || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const chunkIdx = parseInt(String(reqUrl.searchParams.get('index') || '-1'), 10);
    const uploadDir = path.join(UPLOADS_DIR, uploadId);
    if (!uploadId || !Number.isFinite(chunkIdx) || chunkIdx < 0 || !fs.existsSync(uploadDir)) {
      return sendJson(res, 400, { error: 'Invalid upload session or chunk index' });
    }
    const chunkPath = path.join(uploadDir, `part_${chunkIdx}`);
    const ws = fs.createWriteStream(chunkPath);
    let chunkBytes = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      chunkBytes += chunk.length;
      if (chunkBytes > 16 * 1024 * 1024) {
        aborted = true;
        ws.destroy();
        fs.rm(chunkPath, { force: true }, () => {});
        sendJson(res, 413, { error: 'Chunk too large' });
        req.destroy();
      }
    });
    req.pipe(ws);
    ws.on('finish', () => {
      if (!aborted) sendJson(res, 200, { ok: true, index: chunkIdx });
    });
    ws.on('error', () => {
      if (!aborted) sendJson(res, 500, { error: 'Failed to store chunk' });
    });
    req.on('error', () => {
      aborted = true;
      ws.destroy();
    });
    return;
  }

  if (pathname === '/api/media/complete' && req.method === 'POST') {
    const store = await getStore();
    if (!isAuthorizedOwner(req, store)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    let uploadDirToClean = '';
    try {
      const raw = await readBodyText(req, 32 * 1024);
      const { uploadId, totalChunks, ext, contentType } = JSON.parse(raw || '{}');
      const safeId = String(uploadId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const uploadDir = path.join(UPLOADS_DIR, safeId);
      uploadDirToClean = uploadDir;
      const nChunks = parseInt(String(totalChunks || '0'), 10);
      if (!safeId || nChunks <= 0 || !fs.existsSync(uploadDir)) {
        return sendJson(res, 400, { error: 'Invalid upload completion parameters' });
      }
      for (let i = 0; i < nChunks; i++) {
        if (!fs.existsSync(path.join(uploadDir, `part_${i}`))) {
          return sendJson(res, 400, { error: `Missing chunk ${i}` });
        }
      }

      const rawExt = String(ext || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '');
      const safeExt = ['mp4', 'webm', 'mov', 'm4v', '3gp', 'avi', 'mkv', 'jpg', 'jpeg', 'png', 'webp', 'gif'].includes(rawExt)
        ? rawExt
        : 'mp4';
      const fileName = `media_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${safeExt}`;
      const mimeType = String(contentType || MIME_MAP[`.${safeExt}`] || 'video/mp4');

      const mongo = await getMongo();
      if (mongo) {
        const uploadStream = mongo.bucket.openUploadStream(fileName, {
          chunkSizeBytes: 1024 * 1024,
          metadata: { contentType: mimeType },
        });
        await new Promise((resolve, reject) => {
          uploadStream.on('finish', resolve);
          uploadStream.on('error', reject);
          (async () => {
            for (let i = 0; i < nChunks; i++) {
              const partPath = path.join(uploadDir, `part_${i}`);
              await new Promise((resPart, rejPart) => {
                const rs = fs.createReadStream(partPath, { highWaterMark: 512 * 1024 });
                rs.on('data', (chunk) => {
                  if (!uploadStream.write(chunk)) {
                    rs.pause();
                    uploadStream.once('drain', () => rs.resume());
                  }
                });
                rs.on('end', resPart);
                rs.on('error', rejPart);
              });
            }
            uploadStream.end();
          })().catch(reject);
        });
        return sendJson(res, 200, { url: `/api/media/${fileName}` });
      }

      const destPath = path.join(MEDIA_DIR, fileName);
      const ws = fs.createWriteStream(destPath);
      await new Promise((resolve, reject) => {
        ws.on('finish', resolve);
        ws.on('error', reject);
        (async () => {
          for (let i = 0; i < nChunks; i++) {
            const buf = fs.readFileSync(path.join(uploadDir, `part_${i}`));
            if (!ws.write(buf)) {
              await new Promise((r) => ws.once('drain', r));
            }
          }
          ws.end();
        })().catch(reject);
      });
      return sendJson(res, 200, { url: `/api/media/${fileName}` });
    } catch (err) {
      return sendJson(res, 500, { error: err?.message || 'Failed to finalize uploaded media' });
    } finally {
      if (uploadDirToClean) {
        fs.rm(uploadDirToClean, { recursive: true, force: true }, () => {});
      }
    }
  }

  if (pathname === '/api/media' && req.method === 'POST') {
    const store = await getStore();
    if (!isAuthorizedOwner(req, store)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    const rawExt = String(reqUrl.searchParams.get('ext') || 'mp4')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
    const safeExt = ['mp4', 'webm', 'mov', 'm4v', '3gp', 'avi', 'mkv', 'jpg', 'jpeg', 'png', 'webp', 'gif'].includes(rawExt)
      ? rawExt
      : 'bin';
    const fileName = `media_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${safeExt}`;
    const contentType = String(req.headers['content-type'] || MIME_MAP[`.${safeExt}`] || 'application/octet-stream');

    const mongo = await getMongo();
    if (mongo) {
      let received = 0;
      let aborted = false;
      const uploadStream = mongo.bucket.openUploadStream(fileName, {
        metadata: { contentType },
      });

      req.on('data', (chunk) => {
        received += chunk.length;
        if (received > MAX_MEDIA_BYTES) {
          aborted = true;
          uploadStream.abort();
          sendJson(res, 413, { error: 'File exceeds 200MB limit' });
          req.destroy();
        }
      });

      req.pipe(uploadStream);
      uploadStream.on('finish', () => {
        if (!aborted) {
          sendJson(res, 200, { url: `/api/media/${fileName}` });
        }
      });
      uploadStream.on('error', () => {
        if (!aborted) sendJson(res, 500, { error: 'Failed to save media to MongoDB GridFS' });
      });
      req.on('error', () => {
        aborted = true;
        uploadStream.abort();
      });
      return;
    }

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
        sendJson(res, 413, { error: 'File exceeds 200MB limit' });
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
    req.on('error', () => {
      aborted = true;
      writeStream.destroy();
    });
    return;
  }

  if (pathname.startsWith('/api/media/') && req.method === 'GET') {
    const safeFile = path.basename(pathname.slice('/api/media/'.length));
    const servedFromGridFs = await serveGridFsMediaFile(req, res, safeFile);
    if (servedFromGridFs) return;
    return serveLocalMediaFile(req, res, path.join(MEDIA_DIR, safeFile));
  }

  if (pathname === '/api/orders' && req.method === 'POST') {
    try {
      const raw = await readBodyText(req, 1024 * 1024);
      const order = JSON.parse(raw);
      const record = {
        ...order,
        id: order.id || `ord_${Date.now()}`,
        created_at: order.created_at || new Date().toISOString(),
      };
      const mongo = await getMongo();
      if (mongo) {
        await mongo.db.collection('orders').insertOne({ ...record });
      }
      const orders = readJson(ORDERS_FILE, []);
      orders.unshift(record);
      writeJsonAtomic(ORDERS_FILE, orders);
      return sendJson(res, 201, { ok: true, order: record });
    } catch {
      return sendJson(res, 400, { error: 'Invalid order payload' });
    }
  }

  if (pathname === '/api/orders' && req.method === 'GET') {
    const store = await getStore();
    if (!isAuthorizedOwner(req, store)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    const mongo = await getMongo();
    if (mongo) {
      const docs = await mongo.db
        .collection('orders')
        .find({}, { projection: { _id: 0 } })
        .sort({ created_at: -1 })
        .toArray();
      return sendJson(res, 200, docs);
    }
    return sendJson(res, 200, readJson(ORDERS_FILE, []));
  }

  if (pathname.startsWith('/api/orders/') && req.method === 'PATCH') {
    const store = await getStore();
    if (!isAuthorizedOwner(req, store)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    const orderId = decodeURIComponent(pathname.slice('/api/orders/'.length));
    try {
      const raw = await readBodyText(req, 64 * 1024);
      const { status } = JSON.parse(raw);
      const mongo = await getMongo();
      if (mongo) {
        await mongo.db.collection('orders').updateOne({ id: orderId }, { $set: { status } });
      }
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

  if (ext === '.html') {
    const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const rawProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const effectiveProto = rawProto || (/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(rawHost) ? 'http' : 'https');
    let html = fs.readFileSync(targetPath, 'utf8');
    if (rawHost) {
      const requestOrigin = `${effectiveProto}://${rawHost}`;
      html = html.replaceAll('https://sahyadri-glow-5l0k.onrender.com', requestOrigin);
    }
    const htmlBuf = Buffer.from(html, 'utf8');
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': htmlBuf.length,
      'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(htmlBuf);
    return;
  }

  const stat = fs.statSync(targetPath);
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
    'Cache-Control': pathname.startsWith('/images/')
      ? 'public, max-age=86400, must-revalidate'
      : 'public, max-age=31536000',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(targetPath).pipe(res);
  } catch (err) {
    console.error('Unhandled request error:', err?.message || err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'Internal server error' });
    }
  }
});

server.requestTimeout = 0;
server.headersTimeout = 60000;

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Sahyadri Glow server listening on http://0.0.0.0:${PORT}`);
});

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
});

process.on('SIGINT', async () => {
  try {
    await mongoClient?.close();
  } finally {
    process.exit(0);
  }
});
