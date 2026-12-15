// 曲・アルバム・プレイリストに対する操作メニュー
import { ctl, conn } from './connect.js';
import { lib } from './library.js';
import { api } from './api.js';
import { h, toast, fmtTime, fmtSize, fmtDate } from './util.js';
import { promptDialog, confirmDialog, modal, artEl } from './ui.js';
import { go, enc } from './nav.js';

export async function newPlaylistWith(tracks = []) {
  const name = await promptDialog('新規プレイリスト', tracks.length === 1 ? tracks[0].t : '新規プレイリスト', { okLabel: '作成' });
  if (!name) return null;
  const pl = await lib.createPlaylist(name, tracks.map((t) => t.id));
  toast(tracks.length ? `「${pl.name}」を作成して ${tracks.length} 曲追加しました` : `「${pl.name}」を作成しました`);
  return pl;
}

export function addToPlaylistItems(tracks) {
  return [
    { label: '新規プレイリスト…', icon: 'plus', action: () => newPlaylistWith(tracks) },
    lib.playlists.length ? '-' : null,
    ...lib.playlists.map((p) => ({
      label: p.name,
      icon: 'playlist',
      action: async () => {
        await lib.addToPlaylist(p.id, tracks.map((t) => t.id));
        toast(`「${p.name}」に ${tracks.length} 曲追加しました`);
      },
    })),
  ];
}

export function trackMenu(tracks, { playlistId = null, playlistIndexes = null, list = null } = {}) {
  const one = tracks.length === 1 ? tracks[0] : null;
  const allFav = tracks.every((t) => lib.isFav(t.id));
  return [
    {
      label: one ? '再生' : `${tracks.length} 曲を再生`,
      icon: 'play',
      action: () => {
        if (one && list) ctl.playTracks(list, list.indexOf(one), { shuffle: false });
        else ctl.playTracks(tracks, 0, { shuffle: false });
      },
    },
    { label: '次に再生', icon: 'play-next', action: () => ctl.playNext(tracks) },
    { label: '後で再生', icon: 'queue-add', action: () => ctl.addToQueue(tracks) },
    '-',
    { label: 'プレイリストに追加', icon: 'playlist', submenu: () => addToPlaylistItems(tracks) },
    {
      label: allFav ? 'お気に入りから外す' : 'お気に入りに追加',
      icon: allFav ? 'heart-fill' : 'heart',
      action: async () => {
        for (const t of tracks) if (lib.isFav(t.id) === allFav) await lib.toggleFav(t.id);
      },
    },
    '-',
    one ? { label: 'アルバムへ移動', icon: 'disc', action: () => go(`#/album/${enc(one.al)}`) } : null,
    one ? { label: 'アーティストへ移動', icon: 'user', action: () => go(`#/artist/${enc(one.album?.a || one.artist)}`) } : null,
    one ? { label: '曲の情報', icon: 'info', action: () => showTrackInfo(one) } : null,
    playlistId
      ? '-'
      : null,
    playlistId
      ? {
          label: 'プレイリストから削除',
          icon: 'trash',
          danger: true,
          action: async () => {
            const pl = lib.playlist(playlistId);
            if (!pl) return;
            const remove = new Set(playlistIndexes || []);
            await lib.setPlaylistTracks(playlistId, pl.trackIds.filter((_, i) => !remove.has(i)));
            toast(`${remove.size} 曲を削除しました`);
          },
        }
      : null,
  ];
}

export function albumMenu(album) {
  return [
    { label: '再生', icon: 'play', action: () => ctl.playTracks(album.tracks, 0, { shuffle: false }) },
    { label: 'シャッフル再生', icon: 'shuffle', action: () => ctl.playTracks(album.tracks, -1, { shuffle: true }) },
    { label: '次に再生', icon: 'play-next', action: () => ctl.playNext(album.tracks) },
    { label: '後で再生', icon: 'queue-add', action: () => ctl.addToQueue(album.tracks) },
    '-',
    { label: 'プレイリストに追加', icon: 'playlist', submenu: () => addToPlaylistItems(album.tracks) },
    '-',
    { label: 'アルバムを開く', icon: 'disc', action: () => go(`#/album/${enc(album.id)}`) },
    { label: 'アーティストへ移動', icon: 'user', action: () => go(`#/artist/${enc(album.a)}`) },
  ];
}

export function playlistMenu(pl) {
  const tracks = () => lib.playlistTracks(pl.id);
  return [
    { label: '再生', icon: 'play', disabled: !pl.trackIds.length, action: () => ctl.playTracks(tracks(), 0, { shuffle: false }) },
    { label: 'シャッフル再生', icon: 'shuffle', disabled: !pl.trackIds.length, action: () => ctl.playTracks(tracks(), -1, { shuffle: true }) },
    { label: '後で再生', icon: 'queue-add', disabled: !pl.trackIds.length, action: () => ctl.addToQueue(tracks()) },
    '-',
    {
      label: '名前を変更…',
      icon: 'edit',
      action: async () => {
        const name = await promptDialog('プレイリスト名', pl.name, { okLabel: '変更' });
        if (name) lib.renamePlaylist(pl.id, name);
      },
    },
    {
      label: 'プレイリストを削除…',
      icon: 'trash',
      danger: true,
      action: async () => {
        if (await confirmDialog('プレイリストを削除', `「${pl.name}」を削除しますか？（曲ファイルは削除されません）`, { okLabel: '削除', danger: true })) {
          await lib.deletePlaylist(pl.id);
          if (location.hash === `#/playlist/${pl.id}`) go('#/songs');
          toast('プレイリストを削除しました');
        }
      },
    },
  ];
}

/** 指定したリストを最初から（またはシャッフルで）再生 */
export function playList(tracks, shuffle = false) {
  if (!tracks.length) return;
  ctl.playTracks(tracks, shuffle ? -1 : 0, { shuffle });
}

export async function showTrackInfo(t) {
  let info;
  try {
    info = await api.get(`/api/track/${t.id}`);
  } catch (e) {
    toast(`情報を取得できません: ${e.message}`);
    return;
  }
  const row = (k, v) => (v || v === 0 ? h('div.info-row', h('dt', k), h('dd', String(v))) : null);
  const codec = info.codec || info.mime?.split(';')[0];
  const body = h('div.track-info',
    h('div.track-info-head', artEl(t.album, 'md', 'info-art'), h('div', h('div.ti-title', info.title), h('div.ti-sub', info.artist || t.artist), h('div.ti-sub', info.album))),
    h('dl.info-list',
      row('アルバムアーティスト', info.albumArtist),
      row('ジャンル', info.genre),
      row('年', info.year || ''),
      row('トラック', info.track ? `${info.track}${info.disc ? `（ディスク ${info.disc}）` : ''}` : ''),
      row('時間', fmtTime(info.duration)),
      row('形式', codec),
      row('ビットレート', info.bitrate ? `${info.bitrate} kbps` : ''),
      row('サイズ', fmtSize(info.size)),
      row('再生回数', info.stats?.pc || 0),
      row('最後に再生', info.stats?.lp ? new Date(info.stats.lp).toLocaleString('ja-JP') : ''),
      row('追加日', fmtDate(info.added)),
      row('場所', info.path),
      !lib.canPlay(t) ? row('注意', 'このブラウザはこの形式を再生できません') : null,
    ),
  );
  modal({ title: '曲の情報', body, actions: [{ label: '閉じる', primary: true }] });
}

export function deviceIcon(d) {
  if (!d) return 'speaker';
  return d.kind === 'mobile' ? 'smartphone' : d.kind === 'tablet' ? 'tablet' : 'monitor';
}

export function targetLabel() {
  if (ctl.isLocal) return 'この端末';
  return ctl.targetDevice?.name || 'オフラインの端末';
}

export { conn };
