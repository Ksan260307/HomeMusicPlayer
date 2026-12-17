// 画面崩れチェック: 複数ブラウザ（Chromium / Firefox / WebKit=Safari）× 画面サイズで主要画面を開き、
// はみ出し・コンソールエラー・文字の切れを自動検査してスクリーンショットを保存します。
//   npm run test:ui                         （サーバー起動中に実行）
//   node test/ui-check.mjs --url http://localhost:8686 --browsers chromium,webkit --out screenshots
import fs from 'node:fs';
import path from 'node:path';
import { chromium, firefox, webkit, devices } from 'playwright';

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const BASE = arg('url', 'http://localhost:8686').replace(/\/$/, '');
const OUT = path.resolve(arg('out', 'screenshots'));
const BROWSERS = arg('browsers', 'chromium,firefox,webkit').split(',');
fs.mkdirSync(OUT, { recursive: true });

const ENGINES = { chromium, firefox, webkit };

const VIEWPORTS = [
  { name: 'pc-1920', viewport: { width: 1920, height: 1080 } },
  { name: 'pc-1366', viewport: { width: 1366, height: 768 }, dark: true },
  { name: 'pc-1024', viewport: { width: 1024, height: 768 } },
  { name: 'tablet-768', ...devices['iPad (gen 7)'] },
  { name: 'tablet-landscape', ...devices['iPad (gen 7) landscape'] },
  { name: 'iphone-se', ...devices['iPhone SE'] },
  { name: 'iphone-14', ...devices['iPhone 13'], dark: true },
  { name: 'android-360', ...devices['Galaxy S9+'], viewport: { width: 360, height: 740 } },
  { name: 'phone-landscape', ...devices['iPhone 13 landscape'] },
];

async function pickIds(page) {
  return page.evaluate(() => {
    const { lib } = window.hmp;
    const album = lib.albums.find((a) => a.tracks.length >= 8 && a.t.length > 12) || lib.albums[0];
    const artist = lib.artists.find((a) => a.albums.length >= 3) || lib.artists[0];
    const genre = lib.genres[0];
    return { album: album.id, artist: artist.name, genre: genre?.name, tracks: album.tracks.map((t) => t.id) };
  });
}

/** レイアウト崩れの検査（ブラウザ内で実行） */
function inspect() {
  const issues = [];
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const doc = document.documentElement;
  if (doc.scrollWidth > vw + 1) issues.push(`ページ全体が横にはみ出し (${doc.scrollWidth} > ${vw})`);
  const main = document.getElementById('main');
  if (main && main.scrollWidth > main.clientWidth + 1) issues.push(`メイン領域が横にはみ出し (${main.scrollWidth} > ${main.clientWidth})`);
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05;
  };
  // 固定バー類（ツールバー・上部バー・タブ・ミニプレイヤー）の子要素が画面内に収まっているか
  for (const sel of ['#toolbar', '#topbar', '#tabbar', '#miniplayer', '.fp-head', '.fp-controls', '.fp-foot']) {
    const bar = document.querySelector(sel);
    if (!bar || !visible(bar)) continue;
    for (const el of bar.querySelectorAll('button, input, a, .lcd')) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.right > vw + 1 || r.left < -1) issues.push(`${sel} の要素が画面外: ${el.className || el.tagName} (${Math.round(r.left)}-${Math.round(r.right)})`);
    }
  }
  // ボタンの文字が切れていないか
  for (const b of document.querySelectorAll('.btn, .chip-btn, .tab span, .segmented button')) {
    if (!visible(b)) continue;
    if (b.scrollWidth > b.clientWidth + 2) issues.push(`ボタンの文字が切れている: "${b.textContent.trim().slice(0, 20)}"`);
  }
  // タップしやすさ（タッチ端末での主要ボタン）
  if (matchMedia('(pointer: coarse)').matches) {
    for (const b of document.querySelectorAll('#tabbar .tab, #miniplayer .mini-btn, .fp-btn, .sheet .menu-item')) {
      if (!visible(b)) continue;
      const r = b.getBoundingClientRect();
      if (r.height < 40 || r.width < 40) issues.push(`タップ領域が小さい: ${b.className} (${Math.round(r.width)}x${Math.round(r.height)})`);
    }
  }
  // 重なり: 画面下部の固定バーがコンテンツを隠していないか（メインの下端がミニプレイヤーより下に潜り込まない）
  const mini = document.getElementById('miniplayer');
  if (main && mini && visible(mini)) {
    const mr = main.getBoundingClientRect();
    const pr = mini.getBoundingClientRect();
    if (mr.bottom > pr.top + 1) issues.push('メイン領域がミニプレイヤーの下に潜り込んでいる');
  }
  // フル画面プレイヤー: 中身が上部バー・下部ボタンと重ならず、画面内に収まっているか
  const fp = document.getElementById('fullplayer');
  if (fp && fp.classList.contains('open') && visible(fp)) {
    const head = fp.querySelector('.fp-head')?.getBoundingClientRect();
    const foot = fp.querySelector('.fp-foot')?.getBoundingClientRect();
    for (const el of fp.querySelectorAll('.fp-art, .fp-meta, .fp-progress, .fp-controls, .fp-volume')) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      const name = el.className.split(' ')[0];
      if (foot && r.bottom > foot.top + 1) issues.push(`フル画面プレイヤー: ${name} が下部ボタンと重なっている`);
      if (head && r.top < head.bottom - 1) issues.push(`フル画面プレイヤー: ${name} が上部バーと重なっている`);
      if (r.bottom > vh + 1) issues.push(`フル画面プレイヤー: ${name} が画面外`);
    }
  }
  if (vh < 300) issues.push('画面の高さが小さすぎる');
  return issues;
}

const results = [];
let failed = 0;

for (const bName of BROWSERS) {
  const engine = ENGINES[bName];
  if (!engine) continue;
  let browser;
  try {
    browser = await engine.launch();
  } catch (e) {
    console.log(`⚠ ${bName} を起動できません: ${e.message.split('\n')[0]}`);
    continue;
  }
  for (const vp of VIEWPORTS) {
    const { name, dark, defaultBrowserType, ...opts } = vp;
    if (bName === 'firefox') delete opts.isMobile; // Firefox は isMobile 非対応
    const context = await browser.newContext({ ...opts, colorScheme: dark ? 'dark' : 'light', locale: 'ja-JP' });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`console: ${m.text()}`);
    });
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.hmp?.lib?.loaded, null, { timeout: 30000 });
    const ids = await pickIds(page);
    // ミニプレイヤーなどを表示するため、再生せずに曲を読み込んでおく
    await page.evaluate((trackIds) => {
      window.hmp.player.setVolume(0);
      window.hmp.player.loadSession({ queue: trackIds, index: 1, position: 42, play: false });
    }, ids.tracks);
    const layout = await page.evaluate(() => document.documentElement.dataset.layout);
    const mobile = layout === 'mobile';
    const routes = [
      [mobile ? 'library' : 'albums', mobile ? '#/library' : '#/albums'],
      ['albums', '#/albums'],
      ['album', `#/album/${encodeURIComponent(ids.album)}`],
      ['artist', `#/artist/${encodeURIComponent(ids.artist)}`],
      ['songs', '#/songs'],
      ['genres', '#/genres'],
      ['search', `#/search?q=${encodeURIComponent('love')}`],
      ['settings', '#/settings'],
      ['connect', '#/connect'],
      ['lyrics-edit', `#/lyrics/${encodeURIComponent(ids.tracks[1])}`],
      ['lyrics-timing', `#/lyrics/${encodeURIComponent(ids.tracks[1])}?tab=timing`],
      ['lyrics-review', '#/lyrics-review'],
      ['spotify', '#/spotify'],
    ];
    if (mobile) routes.push(['playlists', '#/playlists']);
    const seen = new Set();
    for (const [rName, hash] of routes) {
      if (seen.has(rName)) continue;
      seen.add(rName);
      await page.evaluate((hsh) => {
        location.hash = hsh;
      }, hash);
      await page.waitForTimeout(rName === 'songs' || rName === 'artist' ? 900 : 600);
      const issues = await page.evaluate(inspect);
      const file = `${bName}-${name}-${rName}.png`;
      await page.screenshot({ path: path.join(OUT, file) });
      results.push({ browser: bName, device: name, layout, route: rName, issues: [...issues] });
      if (issues.length) failed++;
    }
    // 操作系の画面: メニュー（PC は右クリック、スマホはアクションシート）とフル画面プレイヤー
    await page.evaluate((hsh) => {
      location.hash = hsh;
    }, `#/album/${encodeURIComponent(ids.album)}`);
    await page.waitForTimeout(500);
    if (mobile) {
      await page.locator('.trow .more-btn').first().click();
      await page.waitForTimeout(400);
      let issues = await page.evaluate(inspect);
      await page.screenshot({ path: path.join(OUT, `${bName}-${name}-sheet.png`) });
      results.push({ browser: bName, device: name, layout, route: 'action-sheet', issues });
      if (issues.length) failed++;
      await page.locator('.sheet-cancel').click();
      await page.waitForTimeout(300);
      await page.locator('#miniplayer').click({ position: { x: 120, y: 20 } });
      await page.waitForTimeout(600);
      issues = await page.evaluate(inspect);
      await page.screenshot({ path: path.join(OUT, `${bName}-${name}-nowplaying.png`) });
      results.push({ browser: bName, device: name, layout, route: 'nowplaying', issues });
      if (issues.length) failed++;
      // フル画面プレイヤーの歌詞
      await page.locator('.fp-foot .fp-foot-btn').first().click();
      await page.waitForTimeout(800);
      issues = await page.evaluate(inspect);
      await page.screenshot({ path: path.join(OUT, `${bName}-${name}-np-lyrics.png`) });
      results.push({ browser: bName, device: name, layout, route: 'np-lyrics', issues });
      if (issues.length) failed++;
    } else {
      await page.locator('.trow').nth(2).click({ button: 'right' });
      await page.waitForTimeout(300);
      const issues = await page.evaluate(inspect);
      await page.screenshot({ path: path.join(OUT, `${bName}-${name}-menu.png`) });
      results.push({ browser: bName, device: name, layout, route: 'context-menu', issues });
      if (issues.length) failed++;
      await page.keyboard.press('Escape');
      await page.locator('.tb-queue').click();
      await page.waitForTimeout(400);
      const qIssues = await page.evaluate(inspect);
      await page.screenshot({ path: path.join(OUT, `${bName}-${name}-queue.png`) });
      results.push({ browser: bName, device: name, layout, route: 'queue', issues: qIssues });
      if (qIssues.length) failed++;
      await page.locator('.tb-lyrics').click();
      await page.waitForTimeout(800);
      const lIssues = await page.evaluate(inspect);
      await page.screenshot({ path: path.join(OUT, `${bName}-${name}-lyrics.png`) });
      results.push({ browser: bName, device: name, layout, route: 'lyrics-panel', issues: lIssues });
      if (lIssues.length) failed++;
    }
    if (errors.length) {
      results.push({ browser: bName, device: name, layout, route: '(console)', issues: [...new Set(errors)] });
      failed++;
    }
    await context.close();
  }
  await browser.close();
}

// 結果表示
const byDevice = new Map();
for (const r of results) {
  const key = `${r.browser.padEnd(8)} ${r.device.padEnd(17)} ${r.layout.padEnd(7)}`;
  if (!byDevice.has(key)) byDevice.set(key, []);
  byDevice.get(key).push(r);
}
for (const [key, list] of byDevice) {
  const bad = list.filter((r) => r.issues.length);
  console.log(`${bad.length ? '✗' : '✓'} ${key} ${list.length - bad.length}/${list.length} 画面 OK`);
  for (const r of bad) for (const i of r.issues) console.log(`    - [${r.route}] ${i}`);
}
console.log(`\nスクリーンショット: ${OUT}`);
console.log(failed ? `\n${failed} 件の問題があります` : '\nすべての画面で問題は見つかりませんでした');
process.exit(failed ? 1 : 0);
