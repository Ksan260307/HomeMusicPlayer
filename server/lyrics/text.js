// 歌詞まわりの文字処理: 照合用の正規化、曲名の飾りの除去、ルビ、LRC、インスト判定のヒント

export const nfkc = (s) => String(s ?? '').normalize('NFKC');

/** 照合用キー: 全角半角・大文字小文字・空白・記号の違いを無視する */
export function normKey(s) {
  return nfkc(s)
    .toLowerCase()
    .replace(/[\s　]+/g, '')
    .replace(/[‐-―−ー~〜～・･.,、。!?'"`’‘“”「」『』()[\]{}（）【】〈〉《》<>:;：；/\\|#*&+＋=_-]/g, '')
    .replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60)); // ひらがな → カタカナ
}

// 曲名についている飾り（検索のじゃまになる部分）
const DECOR = new RegExp(
  String.raw`[\[【（(〔「]\s*(?:` +
    [
      'm/?v', 'p/?v', 'music\\s*video', 'official[^\\]】）)〕]*', '公式[^\\]】）)〕]*', 'full(?:\\s*ver(?:sion)?\\.?)?', 'hd', 'hq', '4k',
      'lyrics?(?:\\s*video)?', '歌詞付き?', 'album\\s*ver(?:sion)?\\.?', 'single\\s*ver(?:sion)?\\.?', 'original\\s*ver(?:sion)?\\.?',
      '(?:\\d{4}\\s*)?remaster(?:ed)?[^\\]】）)〕]*', 'tv\\s*size', 'tv\\s*ver(?:sion)?\\.?', 'short\\s*ver(?:sion)?\\.?', 'audio', 'live[^\\]】）)〕]*',
      'feat\\.?[^\\]】）)〕]*', 'ft\\.?[^\\]】）)〕]*', 'cv[.:：][^\\]】）)〕]*', '歌ってみた', 'cover(?:ed)?[^\\]】）)〕]*',
    ].join('|') +
    String.raw`)\s*[\]】）)〕」]`,
  'gi',
);

/** 検索用に曲名を整える（飾り・動画 ID・前後の番号などを取る） */
export function cleanTitle(title) {
  let t = nfkc(title);
  t = t.replace(/\s*\[[A-Za-z0-9_-]{11}\]\s*$/, ''); // yt-dlp の [動画ID]
  t = t.replace(/\b(?:sm|nm|so)\d{5,}\b/gi, '');
  t = t.replace(DECOR, ' ');
  t = t.replace(/\s+(?:feat(?:uring)?|ft)(?:\.\s*|\s+).+$/i, ''); // 「曲名 feat. 歌手」「曲名 feat.歌手」
  t = t.replace(/\s*[-‐－～~]\s*(?:tv\s*size|short\s*ver(?:sion)?\.?|full\s*ver(?:sion)?\.?|instrumental|off\s*vocal)\s*[-‐－～~]?\s*$/i, '');
  t = t.replace(/^\s*\d{1,3}\s*[.\-_ ]\s*(?=\S)/, ''); // 先頭のトラック番号
  return t.replace(/\s+/g, ' ').trim();
}

/** 歌手名から主な名前を取り出す（"ryo feat. 初音ミク" → "ryo"） */
export function primaryArtist(artist) {
  let a = nfkc(artist).trim();
  a = a.replace(/\s*[(（\[]?\s*(?:feat|ft|featuring|with|vo|cv)\.?\s.*$/i, '');
  // 「x」は前後に空白があるときだけ区切り（EXPO・fox capture plan などの名前の途中の x は残す）
  a = a.replace(/\s*(?:×|&|,|、|\/)\s*.+$|\s+x\s+.+$/i, (m) => (a.length > 2 ? '' : m));
  return a.trim();
}

/** 「A with B」「A feat. B & C」の、最初の歌手 A 以外（歌っているのが共演者の曲を探すため） */
export function otherArtists(artist) {
  const a = nfkc(artist || '').trim();
  const main = normKey(primaryArtist(a));
  const parts = a
    .split(/\s*[(（\[]?\s*\b(?:feat|ft|featuring|with|vo|cv)\b\.?\s+|\s*(?:×|&|,|、|\/)\s*|\s+x\s+/i)
    .map((s) => s.replace(/^[\s(（\[]+|[\s)）\]]+$/g, '').trim())
    .filter((s) => s && normKey(s) && normKey(s) !== main);
  return [...new Set(parts)].slice(0, 2);
}

/** ファイル名から「歌手 - 曲名」などを読み取る */
export function parseFileName(file) {
  const base = String(file).replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
  let s = nfkc(base).replace(/_/g, ' ');
  s = s.replace(/^\s*\d{1,3}\s*[.\-_ ]\s*/, '');
  const m = /^(.{1,60}?)\s+[-‐－]\s+(.+)$/.exec(s);
  if (m) return { artist: m[1].trim(), title: m[2].trim() };
  return { artist: '', title: s.trim() };
}

/** ニコニコ動画 / YouTube の動画 ID（ファイル名やタグに含まれていれば） */
export function videoIds(...texts) {
  const out = [];
  for (const raw of texts) {
    const s = String(raw || '');
    for (const m of s.matchAll(/\b((?:sm|nm|so)\d{5,})\b/gi)) out.push({ service: 'NicoNicoDouga', id: m[1].toLowerCase() });
    for (const m of s.matchAll(/\[([A-Za-z0-9_-]{11})\]/g)) out.push({ service: 'Youtube', id: m[1] });
    for (const m of s.matchAll(/(?:youtu\.be\/|v=)([A-Za-z0-9_-]{11})/g)) out.push({ service: 'Youtube', id: m[1] });
  }
  return out;
}

// ------------------------------------------------------------ インスト / ボーカルのヒント
/** 曲名だけでインストと言い切れるもの
 *  「メインストリート」「インストール」の中の「インスト」や、「カラオケNo.1」のように曲名の頭にある「カラオケ」は数えない */
const INST_TITLE = /(?:\binstrumental\b|\binst\b\.?|\boff[\s-]?vocal\b|(?<=.)\bkaraoke\b|\bbacking\s*track\b|オフ\s*ボーカル|オフボ|インスト(?![リー])(?:ゥルメンタル)?|(?<=.)カラオケ)/i;
export const isInstrumentalTitle = (title) => INST_TITLE.test(nfkc(title));

/** 歌ものらしさのヒント（主題歌・OP/ED・歌い手の表記など） */
const VOCAL_HINT = /(?:\bop\b|\bed\b|opening|ending|主題歌|挿入歌|テーマソング|theme\s*song|tv\s*size|full\s*size|\bfeat\.|\bft\.|\bvo\.|歌\s*[:：]|\bcv\s*[.:：])/i;
export const hasVocalHint = (...texts) => texts.some((t) => VOCAL_HINT.test(nfkc(t)));

/** インストらしさのヒント（BGM・ステージ名など） */
const INST_HINT = /(?:\bbgm\b|\bstage\s*\d|\bbattle\b|\bfield\b|\bdungeon\b|\bboss\b|\btitle\s*screen\b|\bmenu\b|\bjingle\b|ジングル|戦闘|ボス|フィールド|ダンジョン)/i;
export const hasInstHint = (...texts) => texts.some((t) => INST_HINT.test(nfkc(t)));

/** 楽器での演奏・アレンジのアルバム（原曲の歌詞を当てはめてはいけない。歌の有無は音で判断する） */
const INST_ALBUM = /(?:\binstrumental\b|インスト|\bkaraoke\b|カラオケ|\boff\s*vocal\b|オフ\s*ボーカル|\bminus\s*one\b|ソロ\s*[・･]?\s*ギター|ギター\s*ソロ|\bsolo\s*guitar\b|\bguitar\s*solo\b|\bsuper\s*guitar\b|オルゴール|\bmusic\s*box\b|ピアノ\s*(?:ソロ|コレクション|アレンジ|曲集|で弾く)|\bpiano\s*(?:solo|collection|arrangements?)\b|\bhealing\s*music\b|ヒーリング|α波|\barrange\s*(?:album|version)\b|\bre-?\s*arranged\b)/i;
export const isInstArrangement = (...texts) => texts.some((t) => INST_ALBUM.test(nfkc(t)));

/** サウンドトラックらしいアルバム */
export function isSoundtrackAlbum({ album = '', genre = '' } = {}) {
  return /(?:soundtrack|サウンドトラック|サントラ|\bost\b|\bbgm\b|original\s*score|game\s*music|ゲーム音楽)/i.test(nfkc(`${album} ${genre}`)) || /^(?:soundtrack|game|video game|anime|bgm)$/i.test(nfkc(genre).trim());
}

// ボカロらしさ（VocaDB を優先して探す目安）
const VOCALOID = /(?:初音ミク|ミク|鏡音|巡音ルカ|\bmeiko\b|\bkaito\b|\bgumi\b|\bia\b|重音テト|可不|\bkafu\b|結月ゆかり|紲星あかり|音街ウナ|\bv\s*flower\b|\bflower\b|歌愛ユキ|\bfukase\b|裏命|小春六花|知声|琴葉|東北きりたん|ずんだもん|\bvocaloid\b|ボカロ|\butau\b|synthesizer\s*v|\bsynth\s*v\b|星界|ヰ世界情緒|足立レイ|\bcevio\b|狐子|雪歌ユフ)/i;
export const looksVocaloid = (...texts) => texts.some((t) => VOCALOID.test(nfkc(t)));

// ------------------------------------------------------------ HTML → テキスト
export function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#039;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

export function htmlToText(html) {
  return decodeEntities(
    String(html)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\r/g, '')
    .replace(/[ \t　]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ------------------------------------------------------------ 歌詞の行
/** 素の歌詞テキスト → 行（空行は段落の区切りとして残す） */
export function plainToLines(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n').map((s) => s.replace(/\s+$/, ''));
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const out = [];
  for (const l of lines) {
    if (!l.trim() && out.length && !out[out.length - 1].text.trim()) continue; // 空行の連続は 1 つに
    out.push({ t: null, text: l.trim() });
  }
  return out;
}

const TIME_TAG = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;

/** LRC（[mm:ss.xx]歌詞）→ 時刻つきの行。時刻がなければ null */
export function parseLrc(text) {
  const out = [];
  let offset = 0;
  let timed = 0;
  for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
    const off = /^\[offset:\s*([+-]?\d+)\]/i.exec(raw.trim());
    if (off) {
      offset = Number(off[1]) / 1000;
      continue;
    }
    if (/^\[(?:ar|ti|al|by|re|ve|length|au|#):/i.test(raw.trim())) continue;
    const times = [...raw.matchAll(TIME_TAG)].map((m) => Number(m[1]) * 60 + Number(m[2].replace(':', '.')));
    const body = raw.replace(TIME_TAG, '').replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '').trim();
    if (times.length) {
      timed++;
      for (const t of times) out.push({ t: Math.max(0, t - offset), text: body });
    } else if (body) out.push({ t: null, text: body });
  }
  if (!timed) return null;
  return out.filter((l) => l.t != null).sort((a, b) => a.t - b.t);
}

export function linesToLrc(lines) {
  const fmt = (t) => {
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return `${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
  };
  return lines.map((l) => (l.t != null ? `[${fmt(l.t)}]${l.text}` : l.text)).join('\n');
}

export const linesToPlain = (lines) => lines.map((l) => l.text).join('\n');

// ------------------------------------------------------------ .lrc ファイル
/** このアプリが書き出した .lrc の印（[re:] は LRC を作ったソフトの名前を書く項目） */
export const LRC_MARK = 'HomeMusicPlayer';

/** ふりがな「漢字(かんじ)」を外す（他のプレイヤーでは表示できないため） */
const RUBY = /([一-鿿々〆ヵヶ]+)[(（]([ぁ-ゖァ-ヺー]+)[)）]/g;
export const stripRuby = (s) => String(s).replace(RUBY, '$1');

/** 他のプレイヤー向けの .lrc の中身（UTF-8 BOM・CRLF。古いプレイヤーでも文字化けしにくい形） */
export function buildLrcFile(track, lines) {
  const tag = (k, v) => (v ? `[${k}:${String(v).replace(/[\r\n\]]/g, ' ').trim()}]` : null);
  const d = Number(track.d) || 0;
  const length = d ? `${Math.floor(d / 60)}:${String(Math.floor(d % 60)).padStart(2, '0')}` : null;
  const head = [tag('ti', track.t), tag('ar', track.a), tag('al', track.al), tag('length', length), `[re:${LRC_MARK}]`].filter(Boolean);
  const body = linesToLrc(lines.filter((l) => l.t != null).map((l) => ({ t: Math.max(0, l.t), text: stripRuby(l.text).trim() }))).split('\n');
  return `\ufeff${[...head, ...body].join('\r\n')}\r\n`;
}

/** 歌詞らしさの簡単なチェック（取得したページが歌詞でない場合をはじく） */
export function looksLikeLyrics(text) {
  const t = String(text || '').trim();
  return t.length >= 20 && t.split('\n').filter((l) => l.trim()).length >= 3;
}
