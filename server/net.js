// LAN アドレスの検出とアクセス元の判定
import os from 'node:os';

function isPrivateV4(ip) {
  return /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
}

const VIRTUAL_IF = /(vEthernet|VirtualBox|VMware|Hyper-V|WSL|Docker|Loopback|Tailscale|ZeroTier|vpn|utun|tun|tap)/i;

/** スマホから到達できそうな IPv4 アドレス（優先度順） */
export function lanAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || a.address.startsWith('169.254.')) continue;
      let score = 0;
      if (isPrivateV4(a.address)) score += 10;
      if (/^192\.168\./.test(a.address)) score += 5;
      if (VIRTUAL_IF.test(name)) score -= 20;
      if (/wi-?fi|wlan|wireless|ethernet|イーサネット/i.test(name)) score += 3;
      out.push({ address: a.address, name, score });
    }
  }
  return out.sort((x, y) => y.score - x.score);
}

export function isLoopback(addr = '') {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr.startsWith('127.');
}

/** DNS リバインディング対策: 想定しているホスト名だけを受け付ける */
export function isAllowedHost(hostHeader = '') {
  let host = hostHeader.toLowerCase();
  if (host.startsWith('[')) host = host.slice(1, host.indexOf(']'));
  else host = host.replace(/:\d+$/, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1') return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true; // IP 直打ち
  const hn = os.hostname().toLowerCase();
  return host === hn || host === `${hn}.local` || host === `${hn}.lan` || host === `${hn}.home`;
}
