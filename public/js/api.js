// サーバー API 呼び出し
async function request(method, url, body) {
  const opts = { method, headers: { 'x-hmp': '1' }, credentials: 'same-origin' };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  if (res.status === 401) {
    location.reload();
    throw new Error('unauthorized');
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

export const api = {
  get: (url) => request('GET', url),
  post: (url, body = {}) => request('POST', url, body),
  put: (url, body = {}) => request('PUT', url, body),
  del: (url) => request('DELETE', url),
  streamUrl: (id) => `/api/stream/${encodeURIComponent(id)}`,
  artUrl: (albumId, size = 'sm') => `/api/art/${encodeURIComponent(albumId)}?s=${size}`,
};
