// 設定画面・スマホ接続（QR コード）画面・フォルダ選択
import { api } from './api.js';
import { conn, ctl } from './connect.js';
import { lib } from './library.js';
import { h, icon, toast } from './util.js';
import { modal, confirmDialog } from './ui.js';

export const THEMES = [['auto', '自動'], ['light', 'ライト'], ['dark', 'ダーク']];
export const ACCENTS = [
  ['red', '#e8384f', 'レッド'],
  ['pink', '#e0457b', 'ピンク'],
  ['orange', '#ef7d22', 'オレンジ'],
  ['green', '#2f9e57', 'グリーン'],
  ['blue', '#2f7cf6', 'ブルー'],
  ['purple', '#8a4fe0', 'パープル'],
];

export function applyAppearance() {
  const root = document.documentElement;
  root.dataset.theme = localStorage.getItem('hmp-theme') || 'auto';
  const accent = ACCENTS.find((a) => a[0] === (localStorage.getItem('hmp-accent') || 'red')) || ACCENTS[0];
  root.style.setProperty('--accent', accent[1]);
  const dark = root.dataset.theme === 'dark' || (root.dataset.theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#1c1c1e' : '#f6f6f8');
}

export function section(title, ...children) {
  return h('section.settings-section', h('h2.settings-title', title), h('div.settings-card', ...children));
}

export function settingRow(label, control, desc) {
  return h('div.setting-row', h('div.setting-label', h('div', label), desc ? h('div.setting-desc', desc) : null), h('div.setting-control', control));
}

// ------------------------------------------------------------ フォルダ選択ダイアログ（PC のみ）
export function pickFolder(start = '') {
  return new Promise((resolve) => {
    const pathLabel = h('div.fb-path');
    const list = h('div.fb-list', { role: 'listbox' });
    const shortcuts = h('div.fb-shortcuts');
    let current = '';
    const load = async (p) => {
      list.replaceChildren(h('div.empty.small', '読み込み中…'));
      try {
        const res = await api.get(`/api/fs?path=${encodeURIComponent(p)}`);
        current = res.path;
        pathLabel.textContent = res.path || 'ドライブを選択';
        list.replaceChildren();
        if (res.parent !== null && res.parent !== undefined) {
          list.append(h('button.fb-item.up', { type: 'button', onclick: () => load(res.parent) }, icon('chevron-left'), h('span', '上のフォルダへ')));
        }
        if (res.shortcuts) {
          shortcuts.replaceChildren(...res.shortcuts.map((s) => h('button.chip-btn', { type: 'button', onclick: () => load(s.path) }, icon('folder', 'ic-sm'), s.name)));
        }
        for (const d of res.dirs) {
          list.append(h('button.fb-item', { type: 'button', ondblclick: () => load(d.path), onclick: () => load(d.path) }, icon('folder'), h('span.ellip', d.name)));
        }
        if (!res.dirs.length) list.append(h('div.empty.small', 'サブフォルダはありません'));
        okBtn.disabled = !current;
      } catch (e) {
        list.replaceChildren(h('div.empty.small', e.message));
      }
    };
    const okBtn = h('button.btn.primary', { type: 'button' }, 'このフォルダを選択');
    const body = h('div.folder-browser', shortcuts, pathLabel, list);
    const m = modal({
      title: '音楽フォルダを選択',
      body,
      wide: true,
      actions: [{ label: 'キャンセル', value: null }],
      onClose: (r) => resolve(r || null),
    });
    m.el.querySelector('.modal-foot').append(okBtn);
    okBtn.addEventListener('click', () => {
      resolve(current);
      m.close(current);
    });
    load(start);
  });
}

// ------------------------------------------------------------ 設定画面
export function settingsView() {
  const el = h('div.view.settings-view', h('header.view-head', h('div.vh-main', h('h1.vh-title', '設定'))));
  const cleanups = [];

  // 音楽フォルダ
  const folderList = h('div.folder-list');
  const folderSection = section('音楽フォルダ', folderList);
  const status = h('div.lib-status');
  const progress = h('div.progress', h('i'));
  const rescanBtn = h('button.btn', { type: 'button', onclick: async () => { await api.post('/api/rescan'); toast('再スキャンを開始しました'); } }, icon('refresh'), h('span', '今すぐ再スキャン'));
  let cfg = null;

  const saveFolders = async (folders) => {
    try {
      cfg = await api.put('/api/config', { musicFolders: folders });
      renderFolders();
      toast('音楽フォルダを保存しました。読み込みを開始します');
    } catch (e) {
      toast(e.message);
    }
  };

  const renderFolders = () => {
    folderList.replaceChildren();
    const host = cfg?.isHost;
    if (!cfg?.musicFolders.length) folderList.append(h('div.setting-desc.pad', 'フォルダが設定されていません。'));
    for (const f of cfg?.musicFolders || []) {
      folderList.append(h('div.folder-row', icon('folder', 'dim'), h('span.folder-path', f),
        host ? h('button.btn.small', { type: 'button', onclick: async () => {
          if (await confirmDialog('フォルダを外す', `「${f}」をライブラリから外しますか？（ファイルは削除されません）`, { okLabel: '外す', danger: true })) {
            saveFolders(cfg.musicFolders.filter((x) => x !== f));
          }
        } }, '外す') : null));
    }
    if (host) {
      const input = h('input.input', { type: 'text', placeholder: '例: E:\\music', 'aria-label': 'フォルダのパス' });
      const addPath = async (p) => {
        p = (p || '').trim();
        if (!p) return;
        await saveFolders([...cfg.musicFolders, p]);
        input.value = '';
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) addPath(input.value);
      });
      folderList.append(
        h('div.folder-add',
          input,
          h('button.btn', { type: 'button', onclick: () => addPath(input.value) }, '追加'),
          h('button.btn.primary', { type: 'button', onclick: async () => { const p = await pickFolder(cfg.musicFolders[0] || ''); if (p) addPath(p); } }, icon('folder'), h('span', '参照…')),
        ),
      );
    } else {
      folderList.append(h('div.setting-desc.pad', '音楽フォルダの変更はサーバーの PC から行えます。'));
    }
  };

  const renderStatus = (p) => {
    status.textContent = `${lib.tracks.length.toLocaleString('ja-JP')} 曲 · ${lib.albums.length.toLocaleString('ja-JP')} 枚のアルバム · ${lib.artists.length.toLocaleString('ja-JP')} 人のアーティスト`;
    progress.hidden = !p;
    if (p) {
      const pct = p.total ? (p.done / p.total) * 100 : 5;
      progress.firstChild.style.width = `${pct}%`;
      status.textContent += p.phase === 'listing' ? `（ファイルを確認中… ${p.done}）` : `（読み込み中… ${p.done} / ${p.total}）`;
    }
  };
  cleanups.push(conn.on('scan', renderStatus), lib.on('change', () => renderStatus(null)));
  el.append(folderSection, section('ライブラリ', settingRow(status, rescanBtn), progress));
  renderStatus(null);

  // この端末
  const nameInput = h('input.input', { type: 'text', value: localStorage.getItem('hmp-device-name') || '', placeholder: conn.defaultName, 'aria-label': 'この端末の名前' });
  nameInput.addEventListener('change', () => {
    conn.setName(nameInput.value);
    toast('端末名を保存しました');
  });
  el.append(section('この端末', settingRow('端末の名前', nameInput, '他の端末から操作するときに表示される名前です')));

  // 表示
  const themeSeg = h('div.segmented', { role: 'radiogroup', 'aria-label': 'テーマ' });
  const curTheme = localStorage.getItem('hmp-theme') || 'auto';
  for (const [v, label] of THEMES) {
    themeSeg.append(h('button', { type: 'button', role: 'radio', 'aria-checked': String(v === curTheme), class: v === curTheme ? 'on' : '', onclick: (e) => {
      localStorage.setItem('hmp-theme', v);
      applyAppearance();
      for (const b of themeSeg.children) {
        b.classList.toggle('on', b === e.currentTarget);
        b.setAttribute('aria-checked', String(b === e.currentTarget));
      }
    } }, label));
  }
  const swatches = h('div.swatches', { role: 'radiogroup', 'aria-label': 'アクセントカラー' });
  const curAccent = localStorage.getItem('hmp-accent') || 'red';
  for (const [v, color, label] of ACCENTS) {
    swatches.append(h('button.swatch', { type: 'button', role: 'radio', title: label, 'aria-label': label, 'aria-checked': String(v === curAccent), class: v === curAccent ? 'on' : '', style: { '--c': color }, onclick: (e) => {
      localStorage.setItem('hmp-accent', v);
      applyAppearance();
      for (const b of swatches.children) {
        b.classList.toggle('on', b === e.currentTarget);
        b.setAttribute('aria-checked', String(b === e.currentTarget));
      }
    } }));
  }
  el.append(section('表示', settingRow('テーマ', themeSeg), settingRow('アクセントカラー', swatches)));

  // スマホ接続・サーバー
  const connectSection = section('スマホ・タブレットとの接続');
  el.append(connectSection);
  const serverSection = section('サーバー');
  el.append(serverSection);

  const renderHostOnly = () => {
    const card = connectSection.querySelector('.settings-card');
    card.replaceChildren(settingRow('QR コードで接続', h('a.btn.primary', { href: '#/connect' }, icon('qr'), h('span', 'QR コードを表示')), '同じ Wi-Fi のスマホから、このプレイヤーを開いて操作・再生できます'));
    const sCard = serverSection.querySelector('.settings-card');
    sCard.replaceChildren();
    if (!cfg?.isHost) {
      card.append(h('div.setting-desc.pad', '接続の詳細設定はサーバーの PC から行えます。'));
      serverSection.hidden = true;
      return;
    }
    const tokenToggle = h('input', { type: 'checkbox', checked: cfg.requireToken, 'aria-label': 'QR コードを読み取った端末だけ接続を許可' });
    tokenToggle.addEventListener('change', async () => {
      cfg = await api.put('/api/config', { requireToken: tokenToggle.checked });
      toast(tokenToggle.checked ? 'QR コードを読み取った端末だけ接続できます' : '同じネットワークの全端末から接続できます');
    });
    card.append(
      settingRow('QR コードを読み取った端末だけ許可', h('label.switch', tokenToggle, h('span')), 'オフにすると、同じネットワーク内の誰でも URL だけで開けるようになります'),
      settingRow('接続キーを再発行', h('button.btn', { type: 'button', onclick: async () => {
        if (await confirmDialog('接続キーを再発行', 'これまでに接続したスマホ・タブレットは、もう一度 QR コードを読み取る必要があります。よろしいですか？', { okLabel: '再発行', danger: true })) {
          await api.post('/api/token/regenerate');
          toast('接続キーを再発行しました');
        }
      } }, '再発行…'), 'スマホを紛失したときなどに使います'),
    );
    serverSection.hidden = false;
    sCard.append(
      settingRow('サーバー名', (() => {
        const input = h('input.input', { type: 'text', value: cfg.serverName || '', 'aria-label': 'サーバー名' });
        input.addEventListener('change', async () => {
          cfg = await api.put('/api/config', { serverName: input.value });
          toast('サーバー名を保存しました');
        });
        return input;
      })(), '接続した端末に表示される PC の名前'),
      settingRow('ポート', h('span.mono', String(cfg.port))),
      settingRow('サーバーを停止', h('button.btn.danger', { type: 'button', onclick: async () => {
        if (await confirmDialog('サーバーを停止', 'サーバーを停止すると、すべての端末で再生・操作ができなくなります。再開するにはデスクトップのショートカットから起動してください。', { okLabel: '停止', danger: true })) {
          await api.post('/api/shutdown').catch(() => {});
          document.body.replaceChildren(h('div.stopped', h('div', icon('music', 'big-ic')), h('h1', 'サーバーを停止しました'), h('p', 'このウィンドウは閉じて構いません。')));
        }
      } }, '停止…'), 'バックグラウンドで動いているサーバーを終了します'),
    );
  };

  // 歌詞
  const lyricsSection = section('歌詞');
  const spotifySection = section('Spotify');
  el.append(lyricsSection, spotifySection);

  const renderLyrics = async () => {
    const card = lyricsSection.querySelector('.settings-card');
    const host = cfg?.isHost;
    const l = cfg?.lyrics;
    let jobs = null;
    try {
      jobs = (await api.get('/api/lyrics')).jobs;
    } catch {
      /* 無視 */
    }
    const aiOk = jobs?.ai?.available;
    const toggle = (checked, label, onChange) => {
      const input = h('input', { type: 'checkbox', checked, disabled: !host, 'aria-label': label });
      input.addEventListener('change', () => onChange(input.checked));
      return h('label.switch', input, h('span'));
    };
    const saveLyrics = async (patch) => {
      try {
        cfg = await api.put('/api/config', { lyrics: patch });
        toast('保存しました');
      } catch (e) {
        toast(e.message);
      }
    };
    const srcRow = (key, label, desc) => settingRow(label, toggle(!!l?.sources?.[key], label, (v) => saveLyrics({ sources: { [key]: v } })), desc);
    const instInput = h('input.input', { type: 'text', value: (l?.instArtists || []).join('、'), placeholder: '例: 押尾コータロー', 'aria-label': 'インストとして扱う歌手', disabled: !host });
    instInput.addEventListener('change', () => {
      const list = instInput.value.split(/[、,，\n]/).map((s) => s.trim()).filter(Boolean);
      saveLyrics({ instArtists: list }).then(() => { instInput.value = (cfg?.lyrics?.instArtists || []).join('、'); });
    });
    card.replaceChildren(
      settingRow('歌詞の確認・まとめて処理', h('a.btn', { href: '#/lyrics-review' }, icon('lyrics'), h('span', '開く')), '見つからなかった曲や、判定に自信のない曲をまとめて確認します'),
      srcRow('lrclib', 'LRCLIB から取得', '時刻つき（流れる）歌詞の公開データベース'),
      srcRow('vocadb', 'VocaDB から取得', 'ボーカロイド曲のデータベース（ニコニコ動画の動画 ID でも探します）'),
      srcRow('jlyric', 'J-Lyric から取得', '歌詞サイト。時刻はないため AI でタイミングを合わせます'),
      srcRow('utanet', '歌ネットから取得', '現在、自動での取得が制限されているため通常はオフにしてください'),
      settingRow('AI で自動解析', toggle(!!l?.aiAuto, 'AI で自動解析', (v) => saveLyrics({ aiAuto: v })), '再生中・次に再生する曲で、歌詞が見つからない・タイミングがないときに AI で解析します（PC の負荷が上がります）'),
      settingRow('.lrc ファイルも保存', toggle(!!l?.writeLrc, '.lrc ファイルも保存', (v) => saveLyrics({ writeLrc: v })), '時刻つきの歌詞を、曲と同じフォルダに .lrc ファイルでも保存します。他のプレイヤーやスマホの音楽アプリでも歌詞を表示できます。このアプリが作った .lrc だけを更新し、もとからある .lrc には触りません'),
      settingRow('インストとして扱う歌手', instInput, 'この歌手の曲は歌詞を探さず、AI でも解析しません（ギタリスト・ピアニストなど）。「、」で区切って複数書けます。歌手名が「A with B」「A feat. B」の曲は A の曲として扱います。曲ごとに種類を手で変えた曲は、そちらが優先です'),
      settingRow('AI 解析', h('span', { class: aiOk ? 'ok-text' : 'dim' }, aiOk ? '使えます' : 'セットアップされていません'),
        aiOk ? 'ボーカル判定（歌もの・インストの見分け）・時刻のない歌詞のタイミング合わせ（CPU で動くため 1 曲に数十秒〜数分）'
          : 'scripts\\setup-ai.ps1 を実行すると使えるようになります（約 3GB のダウンロード）'),
    );
  };

  const renderSpotify = async () => {
    const card = spotifySection.querySelector('.settings-card');
    const host = cfg?.isHost;
    let st = null;
    try {
      st = await api.get('/api/spotify/status');
    } catch {
      /* 無視 */
    }
    const idInput = h('input.input.mono', { type: 'text', value: cfg?.spotify?.clientId || '', placeholder: '未設定', 'aria-label': 'Spotify の Client ID', spellcheck: false, disabled: !host });
    idInput.addEventListener('change', async () => {
      try {
        cfg = await api.put('/api/config', { spotify: { clientId: idInput.value } });
        toast(cfg.spotify.clientId ? 'Client ID を保存しました' : 'Client ID を消しました');
        renderSpotify();
      } catch (e) {
        toast(e.message);
      }
    });
    card.replaceChildren(
      settingRow('状態', h('a.btn', { href: '#/spotify' }, icon('spotify'), h('span', st?.connected ? `${st.user?.name || ''} で接続中` : st?.configured ? '接続する' : 'はじめ方')),
        st?.connected ? (st.premium === false ? 'Premium が確認できないため、再生は Spotify アプリで行います' : 'Spotify の曲を検索して、この PC やスマホの Spotify アプリで再生できます') : 'Spotify の開発者ページでアプリを作り、Client ID を設定します'),
      settingRow('Client ID', idInput, 'Spotify for Developers で作ったアプリの Client ID（Client Secret は不要）'),
      settingRow('Redirect URI', h('code.sp-code', st?.redirectUri || ''), 'Spotify のアプリ設定にこの URL を登録してください'),
    );
  };

  api.get('/api/config').then((c) => {
    cfg = c;
    renderFolders();
    renderHostOnly();
    renderLyrics();
    renderSpotify();
  });

  // ショートカット
  const keys = [
    ['Space', '再生 / 一時停止'],
    ['Ctrl + → / ←', '次の曲 / 前の曲'],
    ['Ctrl + ↑ / ↓', '音量を上げる / 下げる'],
    ['Ctrl + F または /', '検索'],
    ['Alt + ← / →', '前の画面に戻る / 進む（マウスの戻る・進むボタンも可）'],
    ['ダブルクリック / Enter', '曲を再生'],
    ['右クリック', '曲・アルバムのメニュー'],
    ['Ctrl / Shift + クリック', '複数の曲を選択'],
    ['Space / ↑ ↓', '歌詞のタイミング編集中: この行の開始を記録 / 行を選ぶ'],
    ['Esc', 'カラオケ表示を閉じる'],
  ];
  el.append(section('キーボードショートカット（PC）', h('dl.keys', keys.map(([k, v]) => [h('dt', h('kbd', k)), h('dd', v)]))));
  el.append(h('p.about', 'Home Music Player · ', h('a', { href: 'https://github.com/Ksan260307/HomeMusicPlayer', target: '_blank', rel: 'noopener' }, 'GitHub')));
  return { title: '設定', el, destroy: () => cleanups.forEach((f) => f()), back: true };
}

// ------------------------------------------------------------ スマホ接続（QR コード）
export function connectView() {
  const el = h('div.view.connect-view');
  const qrBox = h('div.qr-box', h('div.empty.small', '読み込み中…'));
  const urlText = h('div.qr-url');
  const ifaceSel = h('select.select', { 'aria-label': 'ネットワーク' });
  const ctlToggle = h('input', { type: 'checkbox', checked: localStorage.getItem('hmp-qr-ctl') !== '0' });
  let urls = [];
  const load = async () => {
    const params = ctlToggle.checked ? `?ctl=${encodeURIComponent(ctl.isLocal ? conn.id : ctl.target)}` : '';
    try {
      const res = await api.get(`/api/connect${params}`);
      urls = res.urls;
      const prev = ifaceSel.value;
      ifaceSel.replaceChildren(...urls.map((u, i) => h('option', { value: String(i) }, `${u.address}（${u.iface}）`)));
      if (prev && Number(prev) < urls.length) ifaceSel.value = prev;
      ifaceSel.parentElement.hidden = urls.length < 2;
      show();
    } catch (e) {
      qrBox.replaceChildren(h('div.empty.small', e.message));
    }
  };
  const show = () => {
    const u = urls[Number(ifaceSel.value) || 0];
    if (!u) {
      qrBox.replaceChildren(h('div.empty.small', 'ネットワークに接続されていません'));
      urlText.textContent = '';
      return;
    }
    qrBox.innerHTML = u.svg;
    qrBox.querySelector('svg')?.setAttribute('aria-label', 'スマホで開くための QR コード');
    urlText.replaceChildren(h('span.mono', u.display), h('button.btn.small', { type: 'button', onclick: () => {
      navigator.clipboard?.writeText(u.url).then(() => toast('URL をコピーしました'), () => toast('コピーできませんでした'));
    } }, 'コピー'));
  };
  ifaceSel.addEventListener('change', show);
  ctlToggle.addEventListener('change', () => {
    localStorage.setItem('hmp-qr-ctl', ctlToggle.checked ? '1' : '0');
    load();
  });
  el.append(
    h('header.view-head', h('div.vh-main', h('h1.vh-title', 'スマホで開く'), h('div.vh-meta', 'スマホのカメラで QR コードを読み取ってください'))),
    h('div.connect-layout',
      h('div.qr-card', qrBox, urlText, h('label.select-wrap', h('span.select-label', 'ネットワーク'), ifaceSel)),
      h('div.connect-help',
        h('label.check-row', ctlToggle, h('span', h('b', 'スマホからこの端末を操作する'), h('br'), h('small', 'オン: 開いたスマホがリモコンになり、この端末で音楽を鳴らします。オフ: スマホ単体で再生します。（あとから「デバイス」ボタンで切り替えできます）'))),
        h('ol.steps',
          h('li', 'スマホをこの PC と同じ Wi-Fi に接続します'),
          h('li', 'カメラアプリで QR コードを読み取り、表示されたリンクを開きます'),
          h('li', 'スマホの「デバイス」ボタンで、PC で鳴らすかスマホで鳴らすかを切り替えられます')),
        h('details.help-details',
          h('summary', 'つながらないときは'),
          h('ul',
            h('li', 'スマホのモバイル通信（4G/5G）ではなく、PC と同じ Wi-Fi につないでください。'),
            h('li', 'Windows のファイアウォールで「Node.js」の通信が許可されているか確認してください（初回起動時の確認画面で「プライベート ネットワーク」を許可）。'),
            h('li', 'ネットワークが複数ある場合は、上の「ネットワーク」で別のアドレスを選んでください。'),
            h('li', 'ホーム画面に追加すると、アプリのように起動できます（iPhone: 共有 →「ホーム画面に追加」）。'))),
      ),
    ),
  );
  load();
  return { title: 'スマホで開く', el, back: true };
}
