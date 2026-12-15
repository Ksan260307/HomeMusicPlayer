// ハッシュルーティングの小さなヘルパー
export function go(hash) {
  if (location.hash !== hash) location.hash = hash;
}

export function parseRoute() {
  const raw = location.hash.replace(/^#/, '') || '';
  const [pathPart, query = ''] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
  return { name: parts[0] || '', arg: parts[1] || '', params: new URLSearchParams(query), raw };
}

export const enc = encodeURIComponent;
