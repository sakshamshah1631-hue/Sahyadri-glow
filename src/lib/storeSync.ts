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

export async function uploadMediaFileToServer(
  file: File,
  ownerHash: string
): Promise<string | null> {
  try {
    const available = await checkServerBackendAvailable();
    if (!available) return null;
    const ext = (file.name.split('.').pop() || 'mp4').toLowerCase();
    const res = await fetch(`/api/media?ext=${encodeURIComponent(ext)}`, {
      method: 'POST',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'x-owner-hash': ownerHash,
      },
      body: file,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data?.url === 'string' ? data.url : null;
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
