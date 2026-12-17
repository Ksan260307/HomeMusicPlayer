"""Home Music Player の AI 解析ワーカー

サーバー（server/ai.js）と標準入出力で JSON を 1 行ずつやりとりします。
  detect     … 曲のいくつかの場所を聞いて、歌っているか（ボーカル判定）を調べる（PANNs）
  transcribe … 歌詞を書き起こす（faster-whisper）
  align      … 時刻のない歌詞を曲に合わせて、各行の開始時刻を求める
モデルは初回に data/ai-models へダウンロードします。
"""
import json
import os
import re
import sys
import time
import traceback
import unicodedata
import urllib.request
from pathlib import Path

# ライブラリの print が通信を壊さないよう、通常の出力は標準エラーへ回す
PROTO = sys.stdout
sys.stdout = sys.stderr

MODELS = Path(os.environ.get('HMP_MODELS_DIR', 'data/ai-models')).resolve()
THREADS = int(os.environ.get('HMP_THREADS', '3'))
TRANSCRIBE_MODEL = os.environ.get('HMP_WHISPER_MODEL', 'large-v3-turbo')
ALIGN_MODEL = os.environ.get('HMP_ALIGN_MODEL', 'small')

# PANNs はホームフォルダにモデルを置く作りなので、ホームを data/ai-models/home に向ける
HOME = MODELS / 'home'
HOME.mkdir(parents=True, exist_ok=True)
os.environ['USERPROFILE'] = str(HOME)
os.environ['HOME'] = str(HOME)
os.environ.setdefault('TORCH_HOME', str(MODELS / 'torch'))


def send(obj):
    PROTO.write(json.dumps(obj, ensure_ascii=False) + '\n')
    PROTO.flush()


def download(url, dest, min_size=0):
    dest = Path(dest)
    if dest.exists() and dest.stat().st_size >= min_size:
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + '.part')
    print(f'download {url} -> {dest}')
    req = urllib.request.Request(url, headers={'User-Agent': 'HomeMusicPlayer/1.0'})
    with urllib.request.urlopen(req, timeout=120) as r, open(tmp, 'wb') as f:
        while True:
            b = r.read(1 << 20)
            if not b:
                break
            f.write(b)
    tmp.replace(dest)
    return dest


def decode(path, sr):
    from faster_whisper.audio import decode_audio
    return decode_audio(path, sampling_rate=sr)


# ---------------------------------------------------------------- ボーカル判定（PANNs / AudioSet）
_tagger = None
SING = ['Singing', 'Male singing', 'Female singing', 'Child singing', 'Synthetic singing', 'Rapping', 'A capella', 'Vocal music']
CHOIR = ['Choir', 'Chant', 'Humming', 'Yodeling', 'Mantra', 'Beatboxing']


CNN14_MD5 = '541141fa2ee191a88f24a3219fff024e'  # Zenodo record 3987831 の公開チェックサム


def safe_checkpoint(ckpt):
    """配布されているモデルは古い保存形式（安全な読み込みに非対応）なので、
    チェックサムで公式のファイルだと確認してから、一度だけ新しい形式に変換する"""
    import hashlib
    import torch
    safe = ckpt.with_name('Cnn14.state_dict.pt')
    if safe.exists():
        return safe
    h = hashlib.md5()
    with open(ckpt, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            h.update(b)
    if h.hexdigest() != CNN14_MD5:
        ckpt.unlink()
        raise RuntimeError('ボーカル判定モデルのチェックサムが一致しません（ダウンロードし直します）')
    state = torch.load(str(ckpt), map_location='cpu', weights_only=False)['model']
    torch.save(state, str(safe))
    ckpt.unlink()  # 変換後は元のファイルは不要
    return safe


def tagger():
    global _tagger
    if _tagger is None:
        import torch
        torch.set_num_threads(THREADS)
        pdir = HOME / 'panns_data'
        download('https://storage.googleapis.com/us_audioset/youtube_corpus/v1/csv/class_labels_indices.csv', pdir / 'class_labels_indices.csv', 1000)
        ckpt = pdir / 'Cnn14_mAP=0.431.pth'
        if not (pdir / 'Cnn14.state_dict.pt').exists():
            download('https://zenodo.org/record/3987831/files/Cnn14_mAP%3D0.431.pth?download=1', ckpt, 3e8)
        from panns_inference import config as pc
        from panns_inference.models import Cnn14
        model = Cnn14(sample_rate=32000, window_size=1024, hop_size=320, mel_bins=64, fmin=50, fmax=14000, classes_num=pc.classes_num)
        model.load_state_dict(torch.load(str(safe_checkpoint(ckpt)), map_location='cpu', weights_only=True))
        model.eval()
        idx = {name: i for i, name in enumerate(pc.labels)}
        _tagger = (model, [idx[n] for n in SING if n in idx], [idx[n] for n in CHOIR if n in idx], idx.get('Speech'))
    return _tagger


def detect(path, _id=None, **_):
    """ボーカル判定
    1) PANNs で曲の 8 か所を聞き、「歌声らしさ」を測る（速い）
       → どこにも歌声らしさがなければインスト
    2) はっきりしないときは Whisper で歌声らしい場所を 2 か所（各 25 秒）聞き取り、
       言葉として聞き取れるかで「歌もの」「声だけ（ハミング・スキャット・合唱）」「インスト」を分ける
    """
    import numpy as np
    import torch
    model, sing_ix, choir_ix, speech_ix = tagger()
    sr = 32000
    audio = decode(path, sr)
    dur = len(audio) / sr
    win = 10 * sr
    if dur <= 12:
        starts = [0]
    else:
        n = 8 if dur > 90 else 5
        starts = [int(max(0, min(len(audio) - win, (dur * (i + 1) / (n + 1) - 5) * sr))) for i in range(n)]
    clips = []
    for s in starts:
        c = audio[s:s + win]
        if len(c) < win:
            c = np.pad(c, (0, win - len(c)))
        clips.append(c)
    with torch.no_grad():
        out = model(torch.from_numpy(np.stack(clips)).float(), None)['clipwise_output'].numpy()
    res = []
    for s, row in zip(starts, out):
        res.append({
            't': round(s / sr, 1),
            'sing': round(float(max(row[i] for i in sing_ix)), 3),
            'choir': round(float(max(row[i] for i in choir_ix)), 3),
            'speech': round(float(row[speech_ix]), 3) if speech_ix is not None else 0,
        })
    sing_max = max(r['sing'] for r in res)
    voice_max = max(max(r['sing'], r['choir']) for r in res)
    result = {
        'clips': res,
        'singMax': round(sing_max, 3),
        'singClips': sum(1 for r in res if r['sing'] >= 0.15),
        'voiceMax': round(voice_max, 3),
        'duration': round(dur, 1),
        'probe': None,
    }
    if voice_max < 0.06:
        result['verdict'] = 'inst'
        return result
    # 歌声らしい場所を Whisper で聞いてみる
    send({'id': _id, 'progress': 0.3})
    a16 = decode(path, 16000)
    best = sorted(res, key=lambda r: -max(r['sing'], r['choir']))[:2]
    texts, chars = [], 0
    for r in best:
        center = r['t'] + 5
        s0 = int(max(0, center - 12.5) * 16000)
        seg_audio = a16[s0:s0 + 25 * 16000]
        segs, info = whisper(ALIGN_MODEL).transcribe(seg_audio, beam_size=1, vad_filter=False, condition_on_previous_text=False, without_timestamps=True)
        for sg in segs:
            t = sg.text.strip()
            if sg.no_speech_prob > 0.6 or sg.avg_logprob < -1.0 or sg.compression_ratio > 2.4 or HALLUCINATIONS.search(t):
                continue
            n = len(re.sub(r'[^0-9A-Za-z\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]', '', t))
            chars += n
            texts.append(t)
        send({'id': _id, 'progress': 0.65})
    result['probe'] = {'chars': chars, 'text': ' / '.join(texts)[:200]}
    if chars >= 12:
        result['verdict'] = 'vocal'
    elif voice_max >= 0.15:
        result['verdict'] = 'novox'
    else:
        result['verdict'] = 'inst'
    return result


# ---------------------------------------------------------------- Whisper
_whisper = {}


def whisper(name):
    if name not in _whisper:
        from faster_whisper import WhisperModel
        _whisper.clear()  # メモリ節約のため同時に持つモデルは 1 つ
        _whisper[name] = WhisperModel(name, device='cpu', compute_type='int8', cpu_threads=THREADS, download_root=str(MODELS / 'whisper'))
    return _whisper[name]


# Whisper が無音や伴奏から作りがちな定型文
HALLUCINATIONS = re.compile(r'(ご視聴ありがとうございました|チャンネル登録|字幕|おやすみなさい。?$|thank you for watching|subtitles by|amara\.org|♪+$|^[.…・\s]+$)', re.I)
JA = re.compile(r'[぀-ヿ一-鿿]')


def build_lines(words, lang):
    """単語の並び → 歌詞の行（間が空いたところ・長くなったところで区切る）"""
    max_len = 22 if lang == 'ja' else 42
    lines, cur, start, last_end = [], '', None, None
    for w in words:
        text = w['word']
        if not text.strip():
            continue
        gap = (w['start'] - last_end) if last_end is not None else 0
        if cur and (gap > 0.7 or (len(cur) >= max_len and (lang != 'ja' or re.search(r'[、。!?！？\s]$', cur) or gap > 0.25)) or w.get('seg_start')):
            lines.append({'t': round(start, 2), 'text': cur.strip()})
            cur, start = '', None
        if start is None:
            start = w['start']
        cur += text
        last_end = w['end']
    if cur.strip():
        lines.append({'t': round(start, 2), 'text': cur.strip()})
    # 同じ行が何度も続くのは Whisper のくり返し（歌の繰り返しは 4 回まで許す）
    out, run = [], 0
    for l in lines:
        if HALLUCINATIONS.search(l['text']):
            continue
        run = run + 1 if out and out[-1]['text'] == l['text'] else 1
        if run <= 4:
            out.append(l)
    return out


def run_whisper(model_name, path, msg_id, language=None, prompt=None, word_timestamps=True):
    model = whisper(model_name)
    segments, info = model.transcribe(
        path,
        language=language,
        beam_size=5,
        vad_filter=False,
        condition_on_previous_text=False,
        word_timestamps=word_timestamps,
        initial_prompt=prompt,
        no_speech_threshold=0.6,
    )
    words = []
    last_report = 0
    for seg in segments:
        if seg.no_speech_prob > 0.8 and seg.avg_logprob < -1.0:
            continue
        first = True
        for w in seg.words or []:
            words.append({'start': float(w.start), 'end': float(w.end), 'word': w.word, 'seg_start': first})
            first = False
        now = time.time()
        if info.duration and now - last_report > 2:
            send({'id': msg_id, 'progress': round(min(0.99, seg.end / info.duration), 3)})
            last_report = now
    return words, info


def transcribe(path, _id=None, **_):
    words, info = run_whisper(TRANSCRIBE_MODEL, path, _id)
    lang = info.language or 'ja'
    return {'lines': build_lines(words, lang), 'language': lang, 'model': TRANSCRIBE_MODEL}


# ---------------------------------------------------------------- 歌詞のタイミング合わせ
_kks = None
RUBY = re.compile(r'([一-鿿々〆ヵヶ]+)[（(]([ぁ-ゖァ-ヺー]+)[)）]')


def reading(text):
    """照合用の読み（ひらがな・英小文字・数字だけ）"""
    global _kks
    if _kks is None:
        import pykakasi
        _kks = pykakasi.kakasi()
    text = RUBY.sub(r'\2', unicodedata.normalize('NFKC', text))
    s = ''.join(item['hira'] for item in _kks.convert(text)) if JA.search(text) else text
    s = unicodedata.normalize('NFKC', s).lower()
    return ''.join(ch for ch in s if ('ぁ' <= ch <= 'ゖ') or ('a' <= ch <= 'z') or ch.isdigit())


def lcs_pairs(a, b):
    """歌詞と聞き取り結果の文字を、順番を保ったまま最大限に対応づける（最長共通部分列）。
    サビの繰り返しでも、1 回目と 2 回目を取り違えにくい。
    たまたま 1 文字だけ一致したところは誤りが多いので、2 文字以上続く対応だけを返す"""
    import numpy as np
    n, m = len(a), len(b)
    if not n or not m:
        return []
    A = np.fromiter((ord(c) for c in a), dtype=np.int32, count=n)
    B = np.fromiter((ord(c) for c in b), dtype=np.int32, count=m)
    dp = np.zeros((n + 1, m + 1), dtype=np.int32)
    for i in range(1, n + 1):
        prev = dp[i - 1]
        tmp = np.maximum(prev[1:], prev[:-1] + (B == A[i - 1]))
        dp[i, 1:] = np.maximum.accumulate(tmp)
    pairs = []
    i, j = n, m
    while i > 0 and j > 0:
        if a[i - 1] == b[j - 1] and dp[i, j] == dp[i - 1, j - 1] + 1:
            pairs.append((i - 1, j - 1))
            i -= 1
            j -= 1
        elif dp[i - 1, j] >= dp[i, j - 1]:
            i -= 1
        else:
            j -= 1
    pairs.reverse()
    keep = []
    for k, (i, j) in enumerate(pairs):
        before = k > 0 and pairs[k - 1] == (i - 1, j - 1)
        after = k + 1 < len(pairs) and pairs[k + 1] == (i + 1, j + 1)
        if before or after:
            keep.append((i, j))
    return keep


def align(path, lines, _id=None, **_):
    text = '\n'.join(lines)
    lang = 'ja' if JA.search(text) else 'en'
    prompt = ' '.join(l for l in lines if l.strip())[:180]
    words, info = run_whisper(ALIGN_MODEL, path, _id, language=lang, prompt=prompt)

    # 聞き取った文字ごとの時刻
    tchars, ttimes = [], []
    for w in words:
        r = reading(w['word'])
        n = len(r)
        for i, ch in enumerate(r):
            tchars.append(ch)
            ttimes.append(w['start'] + (w['end'] - w['start']) * i / max(n, 1))

    # 歌詞の文字と、その文字が何行目か
    lchars, lline, line_first = [], [], {}
    for li, l in enumerate(lines):
        r = reading(l)
        if r:
            line_first[li] = len(lchars)
        for ch in r:
            lchars.append(ch)
            lline.append(li)

    matched = [None] * len(lchars)
    for i, j in lcs_pairs(lchars, tchars):
        matched[i] = ttimes[j]

    CHAR = 0.16 if lang == 'ja' else 0.07  # 1 文字あたりのおおよその長さ（秒）
    times = [None] * len(lines)
    for i, li in enumerate(lline):
        if times[li] is None and matched[i] is not None:
            times[li] = max(0.0, matched[i] - (i - line_first[li]) * CHAR)

    # 前の行より早い時刻は照合ミスとして捨てる
    last = -1
    for i, t in enumerate(times):
        if t is None:
            continue
        if t <= last:
            times[i] = None
        else:
            last = t

    # 時刻が取れなかった行は、前後の行から文字数で按分する
    known = [i for i, t in enumerate(times) if t is not None]
    nonempty = [i for i, l in enumerate(lines) if reading(l)]
    if not known:
        raise RuntimeError('歌詞と曲を照合できませんでした（歌詞が曲と違う可能性があります）')
    weight = {i: max(1, len(reading(lines[i]))) for i in range(len(lines))}
    for i in nonempty:
        if times[i] is not None:
            continue
        prev = max((k for k in known if k < i), default=None)
        nxt = min((k for k in known if k > i), default=None)
        if prev is not None and nxt is not None:
            span = [k for k in nonempty if prev <= k < nxt]
            total = sum(weight[k] for k in span) or 1
            before = sum(weight[k] for k in span if k < i)
            times[i] = times[prev] + (times[nxt] - times[prev]) * before / total
        elif prev is not None:
            times[i] = times[prev] + sum(weight[k] for k in nonempty if prev <= k < i) * CHAR * 1.6
        else:
            times[i] = max(0.0, times[nxt] - sum(weight[k] for k in nonempty if i <= k < nxt) * CHAR * 1.6)
    times = [round(t, 2) if (t is not None and i in nonempty) else None for i, t in enumerate(times)]
    coverage = sum(1 for m in matched if m is not None) / max(1, len(matched))
    return {'times': times, 'coverage': round(coverage, 3), 'language': lang, 'model': ALIGN_MODEL}


# ---------------------------------------------------------------- メインループ
COMMANDS = {'detect': detect, 'transcribe': transcribe, 'align': align}


def main():
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            msg = json.loads(raw)
        except Exception:
            continue
        mid = msg.get('id')
        cmd = msg.get('cmd')
        try:
            if cmd == 'ping':
                send({'id': mid, 'ok': True, 'result': {'pong': True}})
                continue
            fn = COMMANDS.get(cmd)
            if not fn:
                raise ValueError(f'unknown command: {cmd}')
            started = time.time()
            args = {k: v for k, v in msg.items() if k not in ('id', 'cmd')}
            result = fn(_id=mid, **args)
            if isinstance(result, dict):
                result['seconds'] = round(time.time() - started, 1)
            send({'id': mid, 'ok': True, 'result': result})
        except Exception as e:
            traceback.print_exc()
            send({'id': mid, 'ok': False, 'error': f'{type(e).__name__}: {e}'})


if __name__ == '__main__':
    main()
