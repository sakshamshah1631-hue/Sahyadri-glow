export type ServerStoreData = {
  products?: any[];
  collections?: any[];
  upcomingIds?: Record<string, boolean>;
  deletedIds?: string[];
  tutorials?: any[];
  siteContent?: Record<string, any> | null;
  ownerPasswordHash?: string;
  updatedAt?: string;
};

let serverBackendDetected: boolean | null = null;

export async function checkServerBackendAvailable(force = false): Promise<boolean> {
  if (!force && serverBackendDetected !== null) return serverBackendDetected;
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    const contentType = res.headers.get('content-type') || '';
    if (!res.ok || !contentType.includes('application/json')) {
      serverBackendDetected = false;
      return false;
    }
    const json = await res.json();
    serverBackendDetected = json?.backend === 'sahyadri-node-store';
    return serverBackendDetected;
  } catch {
    serverBackendDetected = false;
    return false;
  }
}

export async function fetchSharedStoreFromServer(): Promise<ServerStoreData | null> {
  try {
    const res = await fetch('/api/store', { cache: 'no-store' });
    const contentType = res.headers.get('content-type') || '';
    if (!res.ok || !contentType.includes('application/json')) {
      serverBackendDetected = false;
      return null;
    }
    const json = (await res.json()) as ServerStoreData;
    serverBackendDetected = true;
    return json;
  } catch {
    return null;
  }
}

export async function saveSharedStoreToServer(
  payload: ServerStoreData,
  ownerHash: string
): Promise<boolean> {
  try {
    const available = await checkServerBackendAvailable();
    if (!available) return false;
    const res = await fetch('/api/store', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-owner-hash': ownerHash,
      },
      body: JSON.stringify(payload),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function uploadChunkWithXhr(
  url: string,
  body: Blob,
  contentType: string,
  ownerHash: string,
  onChunkProgress?: (loaded: number) => void
): Promise<{ ok: boolean; text: string }> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.setRequestHeader('Content-Type', contentType);
    xhr.setRequestHeader('x-owner-hash', ownerHash);
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && onChunkProgress) {
        onChunkProgress(ev.loaded);
      }
    };
    xhr.onload = () => {
      resolve({ ok: xhr.status >= 200 && xhr.status < 300, text: xhr.responseText || '' });
    };
    xhr.onerror = () => resolve({ ok: false, text: '' });
    xhr.onabort = () => resolve({ ok: false, text: '' });
    xhr.send(body);
  });
}

export async function uploadMediaFileToServer(
  file: File,
  ownerHash: string,
  onProgress?: (percent: number, loadedBytes: number, totalBytes: number) => void
): Promise<string | null> {
  try {
    const available = await checkServerBackendAvailable();
    if (!available) return null;
    const ext = (file.name.split('.').pop() || 'mp4').toLowerCase();
    const contentType = file.type || 'application/octet-stream';
    const CHUNK_SIZE = 4 * 1024 * 1024; // 4MB per chunk bypasses Cloudflare 100MB single-request limit

    if (file.size <= CHUNK_SIZE) {
      onProgress?.(5, 0, file.size);
      const res = await uploadChunkWithXhr(
        `/api/media?ext=${encodeURIComponent(ext)}`,
        file,
        contentType,
        ownerHash,
        (loaded) => {
          const pct = Math.min(98, Math.max(5, Math.round((loaded / Math.max(1, file.size)) * 100)));
          onProgress?.(pct, loaded, file.size);
        }
      );
      if (!res.ok) return null;
      const data = JSON.parse(res.text || '{}');
      onProgress?.(100, file.size, file.size);
      return typeof data?.url === 'string' ? data.url : null;
    }

    // Large file (up to 200MB): parallel 4-stream chunked upload
    onProgress?.(2, 0, file.size);
    const initRes = await fetch('/api/media/init', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-owner-hash': ownerHash,
      },
      body: JSON.stringify({ ext, contentType, totalSize: file.size }),
    });
    if (!initRes.ok) return null;
    const initData = await initRes.json();
    const uploadId = String(initData?.uploadId || '');
    if (!uploadId) return null;

    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
    const chunkLoaded = new Array<number>(totalChunks).fill(0);
    const reportAllProgress = () => {
      const totalLoaded = Math.min(file.size, chunkLoaded.reduce((a, b) => a + b, 0));
      const pct = Math.min(94, Math.max(2, Math.round((totalLoaded / file.size) * 94)));
      onProgress?.(pct, totalLoaded, file.size);
    };

    let nextIndex = 0;
    let failed = false;
    const CONCURRENCY = Math.min(4, totalChunks);

    const worker = async () => {
      while (!failed) {
        const idx = nextIndex++;
        if (idx >= totalChunks) return;
        const start = idx * CHUNK_SIZE;
        const end = Math.min(file.size, start + CHUNK_SIZE);
        const slice = file.slice(start, end);

        let chunkOk = false;
        for (let attempt = 0; attempt < 3 && !chunkOk; attempt++) {
          const res = await uploadChunkWithXhr(
            `/api/media/chunk?uploadId=${encodeURIComponent(uploadId)}&index=${idx}`,
            slice,
            'application/octet-stream',
            ownerHash,
            (loaded) => {
              chunkLoaded[idx] = Math.min(end - start, loaded);
              reportAllProgress();
            }
          );
          if (res.ok) {
            chunkLoaded[idx] = end - start;
            reportAllProgress();
            chunkOk = true;
          }
        }
        if (!chunkOk) {
          failed = true;
          return;
        }
      }
    };

    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
    if (failed) return null;

    onProgress?.(96, file.size, file.size);
    const completeRes = await fetch('/api/media/complete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-owner-hash': ownerHash,
      },
      body: JSON.stringify({ uploadId, totalChunks, ext, contentType }),
    });
    if (!completeRes.ok) return null;
    const finalData = await completeRes.json();
    onProgress?.(100, file.size, file.size);
    return typeof finalData?.url === 'string' ? finalData.url : null;
  } catch {
    return null;
  }
}

export async function postOrderToServer(order: any): Promise<boolean> {
  try {
    const available = await checkServerBackendAvailable();
    if (!available) return false;
    const res = await fetch('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(order),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function fetchOrdersFromServer(ownerHash: string): Promise<any[] | null> {
  try {
    const available = await checkServerBackendAvailable();
    if (!available) return null;
    const res = await fetch('/api/orders', {
      headers: { 'x-owner-hash': ownerHash },
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

export async function patchOrderStatusOnServer(
  orderId: string,
  status: string,
  ownerHash: string
): Promise<boolean> {
  try {
    const available = await checkServerBackendAvailable();
    if (!available) return false;
    const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'x-owner-hash': ownerHash,
      },
      body: JSON.stringify({ status }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
