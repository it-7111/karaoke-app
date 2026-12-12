/**
 * カラオケ帳 同期サーバー（Googleスプレッドシートにバインドして使う Apps Script）
 *
 * - 「曲リスト」「カラオケ歌ったリスト」をアプリと双方向に同期する
 * - 数式が入っているセルには絶対に書き込まない（Ave/Max/RANK などの計算列は壊さない）
 * - 各行を識別するため、表の右端に「_id」列を追加する（初回のみ）
 * - PDF・練習録音は Google ドライブの「カラオケ帳_PDF」フォルダに保存し、一覧を「_app_pdfs」シートで管理する
 * - セトリは「_app_setlists」シート（非表示）に保存する
 */

// 貼り替えたコードが本当に動いているかを確かめるための版の印（ping の応答に入る）
const SCRIPT_VERSION = '2026-12-12-artist-list2';

const CONFIG = {
  SONG_SHEET: '曲リスト',
  ARTIST_SHEET: '歌手リスト',   // 歌手 → 歌手かな の対応表（曲リストの「歌手かな」はここから数式で引く）
  SCORE_SHEET: 'カラオケ歌ったリスト',
  PDF_SHEET: '_app_pdfs',
  SETLIST_SHEET: '_app_setlists',
  PDF_FOLDER: 'カラオケ帳_PDF',
};

// アプリのフィールド名 → シートの見出し（見出しは最初の空白より前の部分で照合する）
const SONG_COLS = {
  no: '番号', title: '曲名', status: '状況', progress: '進捗', caution: '注意',
  low: '原キー最低音', high: '原キー最高音', recKey: 'おすすめキー',
  kana: '曲名かな', artist: '歌手', artistKana: '歌手かな',
  ref: '参考音源', request: 'リクエスト', memo: 'メモ(app)', id: '_id',
};
// 配列は「新しい見出し, 作り替え前の見出し」の順で探す
const SCORE_COLS = {
  date: 'Date', title: 'name', point: ['総合得点', 'point'], machine: ['機種', '機種とキー'],
  on: ['音程', '音'], vlt: 'ビブラート&ロングトーン', rhythm: 'リズム', hyo: ['表現力', '表'],
  stab: '安定性', choukan: '聴感', yoku: ['抑揚', '抑'], ai: 'Ai/聴', bonus: ['ボーナス点', '加点'],
  comment: 'コメント', key: 'キー', id: '_id',
  // 採点画面の技法（回数。ビブラートは秒）。シートになければ右端に追加する
  shakuri: 'しゃくり', kobushi: 'こぶし', fall: 'フォール', vibSec: 'ビブラート秒', accent: 'アクセント', hammer: 'ハンマリング',
};
// チャート合計・素点は数式で計算する列（アプリからは書き込まない）
const CHART_ITEMS = ['音程', 'ビブラート&ロングトーン', 'リズム', '表現力', '安定性', '聴感'];
// 見つからなければ右端に追加する列
const APP_COLS = ['_id', 'メモ(app)', 'しゃくり', 'こぶし', 'フォール', 'ビブラート秒', 'アクセント', 'ハンマリング'];
const SCORE_NUMERIC = ['point', 'on', 'vlt', 'rhythm', 'hyo', 'stab', 'choukan', 'yoku', 'ai', 'bonus', 'shakuri', 'kobushi', 'fall', 'vibSec', 'accent', 'hammer'];
const PDF_HEADERS = ['id', 'songId', 'songTitle', 'name', 'driveId', 'size', 'updatedAt', 'mime'];
const SETLIST_HEADERS = ['id', 'date', 'name', 'json', 'updatedAt'];

const TABLES = {
  song: {
    sheet: CONFIG.SONG_SHEET, cols: SONG_COLS, keyHeader: '曲名',
    isData: r => { const t = str_(r.title); return t !== '' && t !== 'me'; },
  },
  score: {
    sheet: CONFIG.SCORE_SHEET, cols: SCORE_COLS, keyHeader: 'name',
    isData: r => str_(r.title) !== '',
  },
};

/** 最初に一度だけ手動で実行する：トークン発行と列の準備 */
function setup() {
  const props = PropertiesService.getScriptProperties();
  let token = props.getProperty('TOKEN');
  if (!token) {
    token = Utilities.getUuid();
    props.setProperty('TOKEN', token);
  }
  const ss = SpreadsheetApp.getActive();
  Object.keys(TABLES).forEach(k => assignIds_(openTable_(ss, TABLES[k])));
  pdfSheet_(ss);
  setlistSheet_(ss);
  Logger.log('アプリの設定画面に貼り付けるトークン: ' + token);
}

function doGet() {
  return ContentService.createTextOutput('カラオケ帳 同期サーバーは動いています');
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ error: 'リクエストを読めませんでした' });
  }
  const token = PropertiesService.getScriptProperties().getProperty('TOKEN');
  if (!token || req.token !== token) return json_({ error: 'トークンが違います' });

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(60000)) return json_({ error: '他の端末が同期中です。少し待って再試行してください' });
  try {
    switch (req.action) {
      case 'ping': return json_({ ok: true, version: SCRIPT_VERSION });
      case 'sync': return json_(sync_(req.ops || []));
      case 'pdfUpload': return json_(pdfUpload_(req.pdf, req.b64));
      case 'pdfGet': return json_(pdfGet_(req.id));
      default: return json_({ error: '不明な操作: ' + req.action });
    }
  } catch (err) {
    return json_({ error: String((err && err.message) || err) });
  } finally {
    lock.releaseLock();
  }
}

// ---------- 同期本体 ----------

function sync_(ops) {
  const ss = SpreadsheetApp.getActive();
  Object.keys(TABLES).forEach(kind => {
    const mine = ops.filter(o => o.kind === kind);
    if (mine.length) applyOps_(openTable_(ss, TABLES[kind]), mine);
  });
  saveArtistKana_(ss, ops.filter(o => o.kind === 'song' && o.op === 'upsert' && o.data && o.data.artistKana !== undefined));
  if (ops.some(o => o.kind === 'song')) refreshArtistList_(ss, {});
  ops.filter(o => o.kind === 'pdf' && o.op === 'delete').forEach(o => pdfDelete_(ss, o.id));
  ops.filter(o => o.kind === 'pdf' && o.op === 'move').forEach(o => pdfMove_(ss, o.id, o.data || {}));
  applySetlistOps_(ss, ops.filter(o => o.kind === 'setlist'));

  const songs = openTable_(ss, TABLES.song);
  const scores = openTable_(ss, TABLES.score);
  assignIds_(songs);
  assignIds_(scores);
  return {
    songs: readRecords_(songs, ss),
    scores: readRecords_(scores, ss),
    pdfs: listPdfs_(ss),
    setlists: listSetlists_(ss),
    serverTime: Date.now(),
  };
}

/**
 * 歌手のよみは曲ではなく歌手ごとに「歌手リスト」へ書く。
 * 曲リストの「歌手かな」が数式で歌手リストから引いている場合だけ働く（そうでなければ曲リストに直接書かれている）
 */
function saveArtistKana_(ss, ops) {
  if (!ops.length) return;
  const songs = openTable_(ss, TABLES.song);
  const kc = songs.idx.artistKana;
  if (kc === undefined || !songs.computed[kc]) return;
  const sh = ss.getSheetByName(CONFIG.ARTIST_SHEET);
  if (!sh) return;
  // 曲の id → 歌手（今回の変更で歌手も変えていればそちら）
  const artistOf = {};
  songs.rows.forEach(r => { artistOf[r.rec.id] = String(r.rec.artist === null || r.rec.artist === undefined ? '' : r.rec.artist); });
  const want = {};
  ops.forEach(o => {
    const a = String(o.data.artist !== undefined ? o.data.artist : (artistOf[o.id] || ''));
    const k = str_(o.data.artistKana);
    if (a.trim() && k) want[a] = k;
  });
  const names = Object.keys(want);
  if (!names.length) return;
  if (refreshArtistList_(ss, want)) return;   // 歌手リストをスクリプトが管理している（UNIQUE をやめた）とき

  const width = Math.max(sh.getLastColumn(), 2);
  const top = sh.getRange(1, 1, Math.min(5, sh.getMaxRows()), width).getValues();
  const hi = top.findIndex(r => r.some(c => norm_(c) === '歌手'));
  if (hi < 0) return;
  const headerRow = hi + 1;
  const ac = findHeader_(top[hi], '歌手'), kcol = findHeader_(top[hi], '歌手かな');
  if (ac < 0 || kcol < 0) return;
  const read = () => { const k = sh.getLastRow() - headerRow; return k > 0 ? sh.getRange(headerRow + 1, 1, k, width) : null; };
  let rng = read();
  let vals = rng ? rng.getValues() : [], fx = rng ? rng.getFormulas() : [];
  const tf = sh.getRange(1, 1, Math.min(headerRow + 2, sh.getMaxRows()), width).getFormulas();
  const artistComputed = tf.some(r => /ARRAYFORMULA|UNIQUE|FILTER|QUERY|SORT/i.test(r[ac] || ''));
  const kanaComputed = tf.some(r => /ARRAYFORMULA/i.test(r[kcol] || ''));
  if (kanaComputed) return;   // よみの列まで数式なら書けない

  const rowOf = () => { const m = {}; vals.forEach((v, i) => { const a = str_(v[ac]); if (a && !(a in m)) m[a] = i; }); return m; };
  let m = rowOf();
  // 新しい歌手が数式で一覧に足される作りなら、曲の書き込みを反映させてから読み直す
  if (artistComputed && names.some(a => !(a in m))) {
    SpreadsheetApp.flush();
    rng = read(); vals = rng ? rng.getValues() : []; fx = rng ? rng.getFormulas() : []; m = rowOf();
  }
  let next = headerRow + vals.length + 1;
  names.forEach(a => {
    if (a in m) {
      if (!fx[m[a]][kcol] && str_(vals[m[a]][kcol]) !== want[a]) sh.getRange(headerRow + 1 + m[a], kcol + 1).setValue(want[a]);
    } else if (!artistComputed) {
      sh.getRange(next, ac + 1).setValue(a);
      sh.getRange(next, kcol + 1).setValue(want[a]);
      next++;
    }
  });
}

// ---------- 歌手リスト（歌手 → 歌手かな の対応表） ----------
// 以前は「歌手」列を UNIQUE(曲リスト!歌手) で作り、その横に手で よみ を入れていた。
// UNIQUE は曲の削除や歌手名の変更で並びがずれ、横のよみが別の歌手に付いてしまうので、
// migrateArtistList を一度実行して、歌手の一覧をスクリプトが値として書く形に切り替える。
// 並びは UNIQUE と同じ（曲リストで最初に出てくる順）。カウンター列の数式はそのまま下までのばす。

function artistSheetInfo_(ss) {
  const sh = ss.getSheetByName(CONFIG.ARTIST_SHEET);
  if (!sh) return null;
  const width = Math.max(sh.getLastColumn(), 2);
  const top = sh.getRange(1, 1, Math.min(5, sh.getMaxRows()), width).getValues();
  const hi = top.findIndex(r => r.some(c => norm_(c) === '歌手'));
  if (hi < 0) return null;
  const headerRow = hi + 1;
  const ac = findHeader_(top[hi], '歌手'), kc = findHeader_(top[hi], '歌手かな'), cc = findHeader_(top[hi], 'カウンター');
  if (ac < 0 || kc < 0) return null;
  const tf = sh.getRange(1, 1, Math.min(headerRow + 2, sh.getMaxRows()), width).getFormulas();
  const artistByFormula = tf.some(r => (r[ac] || '') !== '');
  return { sh, width, headerRow, ac, kc, cc, artistByFormula };
}

const ORPHAN_KANA_KEY = 'ARTIST_KANA_ORPHANS';

/**
 * 曲リストの歌手から歌手リストを作り直す（よみは歌手名で引き継ぐ）。extra は {歌手: よみ} の上書き。
 * 歌手リストがまだ UNIQUE のままなら何もせず false を返す
 */
function refreshArtistList_(ss, extra) {
  const info = artistSheetInfo_(ss);
  if (!info || info.artistByFormula) return false;
  const { sh, width, headerRow, ac, kc, cc } = info;
  const songs = openTable_(ss, TABLES.song);
  if (songs.idx.artist === undefined) return false;

  // UNIQUE と同じ：曲リストで最初に出てくる順。名前は書かれたとおり（前後の空白も含めて）使う。曲リストの数式が完全一致で引くため
  const key = v => String(v === null || v === undefined ? '' : v);
  const order = [], seen = {};
  songs.rows.forEach(r => { const a = key(r.rec.artist); if (a.trim() && !seen[a]) { seen[a] = true; order.push(a); } });

  const lastRow = sh.getLastRow();
  const n = Math.max(0, lastRow - headerRow);
  const cur = n ? sh.getRange(headerRow + 1, 1, n, width).getValues() : [];
  const props = PropertiesService.getScriptProperties();
  // 曲リストから一度消えた歌手のよみも覚えておき、また出てきたら戻す
  const kana = JSON.parse(props.getProperty(ORPHAN_KANA_KEY) || '{}');
  cur.forEach(r => { const a = key(r[ac]), k = str_(r[kc]); if (a.trim() && k) kana[a] = k; });
  Object.keys(extra || {}).forEach(a => { if (extra[a]) kana[a] = extra[a]; });

  const orphans = {};
  Object.keys(kana).forEach(a => { if (!seen[a]) orphans[a] = kana[a]; });
  props.setProperty(ORPHAN_KANA_KEY, JSON.stringify(orphans));

  const same = order.length === cur.filter(r => key(r[ac]).trim()).length &&
    order.every((a, i) => cur[i] && key(cur[i][ac]) === a && str_(cur[i][kc]) === (kana[a] || ''));
  if (same) return true;

  const len = order.length;
  if (headerRow + len > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), headerRow + len - sh.getMaxRows());
  if (len) {
    sh.getRange(headerRow + 1, ac + 1, len, 1).setValues(order.map(a => [a]));
    sh.getRange(headerRow + 1, kc + 1, len, 1).setValues(order.map(a => [kana[a] || '']));
  }
  // 余った行を消す
  if (n > len) {
    sh.getRange(headerRow + 1 + len, ac + 1, n - len, 1).clearContent();
    sh.getRange(headerRow + 1 + len, kc + 1, n - len, 1).clearContent();
  }
  // カウンター：1 行目の数式を下までのばす（ARRAYFORMULA ならそのまま）。数式でなければ曲数を書く
  if (cc >= 0 && len) {
    const f = sh.getRange(headerRow + 1, cc + 1).getFormula();
    if (f && !/ARRAYFORMULA/i.test(f)) {
      if (len > 1) sh.getRange(headerRow + 1, cc + 1).copyTo(sh.getRange(headerRow + 2, cc + 1, len - 1, 1), SpreadsheetApp.CopyPasteType.PASTE_FORMULA, false);
      if (n > len) sh.getRange(headerRow + 1 + len, cc + 1, n - len, 1).clearContent();
    } else if (!f) {
      const count = {};
      songs.rows.forEach(r => { const a = key(r.rec.artist); if (a.trim()) count[a] = (count[a] || 0) + 1; });
      sh.getRange(headerRow + 1, cc + 1, len, 1).setValues(order.map(a => [count[a]]));
      if (n > len) sh.getRange(headerRow + 1 + len, cc + 1, n - len, 1).clearContent();
    }
  }
  return true;
}

/**
 * 【一度だけ手動で実行】歌手リストの UNIQUE をやめ、スクリプトが一覧を書く形に切り替える。
 * 実行前のシートは「歌手リスト（移行前）」として複製を残す。今の よみ は歌手名ごとに引き継ぐ
 */
function migrateArtistList() {
  const ss = SpreadsheetApp.getActive();
  const info = artistSheetInfo_(ss);
  if (!info) throw new Error('「' + CONFIG.ARTIST_SHEET + '」に見出し「歌手」「歌手かな」が見つかりません');
  if (!info.artistByFormula) { refreshArtistList_(ss, {}); Logger.log('すでに切り替え済みです。一覧を更新しました'); return; }
  const { sh, width, headerRow, ac, kc } = info;
  const backup = sh.copyTo(ss);
  backup.setName(CONFIG.ARTIST_SHEET + '（移行前 ' + Utilities.formatDate(new Date(), ss.getSpreadsheetTimeZone(), 'yyyy-MM-dd HHmm') + '）');
  // 今見えている「歌手 → よみ」の組を控える（UNIQUE の結果と、その横に手で入れたよみ）
  const n = Math.max(0, sh.getLastRow() - headerRow);
  const cur = n ? sh.getRange(headerRow + 1, 1, n, width).getValues() : [];
  const kana = {};
  cur.forEach(r => { const a = String(r[ac] === null || r[ac] === undefined ? '' : r[ac]), k = str_(r[kc]); if (a.trim() && k && !(a in kana)) kana[a] = k; });
  // UNIQUE の数式を消す（見出し行〜下の「歌手」列）
  sh.getRange(1, ac + 1, Math.max(sh.getLastRow(), headerRow + 1), 1).getFormulas().forEach((r, i) => {
    if (r[0]) sh.getRange(i + 1, ac + 1).clearContent();
  });
  if (sh.getRange(headerRow, ac + 1).getValue() === '') sh.getRange(headerRow, ac + 1).setValue('歌手');
  SpreadsheetApp.flush();
  refreshArtistList_(ss, kana);
  Logger.log('切り替えました。よみの引き継ぎ：' + Object.keys(kana).length + '件。複製：' + backup.getName());
}

/** シートで直接 曲リストの歌手を書き換えたときも、歌手リストを合わせる（単純トリガー） */
function onEdit(e) {
  try {
    if (!e || !e.range || e.range.getSheet().getName() !== CONFIG.SONG_SHEET) return;
    const songs = openTable_(e.source, TABLES.song);
    const col = songs.idx.artist;
    if (col === undefined) return;
    const c1 = e.range.getColumn(), c2 = c1 + e.range.getNumColumns() - 1;
    if (col + 1 < c1 || col + 1 > c2) return;
    refreshArtistList_(e.source, {});
  } catch (err) { /* シートの編集は止めない */ }
}

function applyOps_(t, ops) {
  const idToRow = {};
  t.rows.forEach(r => { if (r.rec.id) idToRow[r.rec.id] = r.row; });
  let nextRow = t.lastDataRow + 1;
  let maxNo = t.rows.reduce((m, r) => Math.max(m, Number(r.rec.no) || 0), 0);
  const deletes = [];
  const writes = [];

  // 1) どの行に書くかを先に決める（新しい記録は表の下に足す）
  ops.forEach(op => {
    if (op.op === 'delete') {
      if (idToRow[op.id]) deletes.push(idToRow[op.id]);
      return;
    }
    if (op.op !== 'upsert') return;
    let row = idToRow[op.id];
    const data = Object.assign({}, op.data, { id: op.id });
    delete data.no; // 番号はアプリから変更しない
    if (!row) {
      row = nextRow++;
      idToRow[op.id] = row;
      if (t.idx.no !== undefined) data.no = ++maxNo; // 曲リストの「番号」を連番で振る
    }
    writes.push({ row, data });
  });

  if (writes.length) {
    const maxRow = Math.max.apply(null, writes.map(w => w.row));
    if (maxRow > t.sheet.getMaxRows()) t.sheet.insertRowsAfter(t.sheet.getMaxRows(), maxRow - t.sheet.getMaxRows());
    // 2) 必要な読み取り（数式の有無・日付の表示形式）をまとめて 1 回で済ませる。
    //    書き込みの合間にシートを読むと、そのたびにシート全体の数式の再計算を待つことになり、1 件 4 秒ほどかかっていた
    const minRow = Math.min.apply(null, writes.map(w => w.row));
    const formulas = t.sheet.getRange(minRow, 1, maxRow - minRow + 1, t.width).getFormulas();
    let dateFormat = null;
    if (t.idx.date !== undefined && t.lastDataRow > t.headerRow) {
      dateFormat = t.sheet.getRange(t.lastDataRow, t.idx.date + 1).getNumberFormat();
    }
    // 3) あとは書くだけ。続いた行（取り込みで下に足す記録など）は、同じ列をまとめて 1 回で書く
    const cellsByRow = writes.map(w => ({ row: w.row, cells: rowCells_(t, w.row, w.data, formulas[w.row - minRow]) }));
    const byRow = {};
    cellsByRow.forEach(x => { byRow[x.row] = Object.assign(byRow[x.row] || {}, x.cells); });
    const rows = Object.keys(byRow).map(Number).sort((a, b) => a - b);
    let k = 0;
    while (k < rows.length) {
      let e = k;
      while (e + 1 < rows.length && rows[e + 1] === rows[e] + 1) e++;
      const group = rows.slice(k, e + 1);
      // どの行にも書く列だけをまとめ書きし、残りは行ごとに書く
      const shared = Object.keys(byRow[group[0]]).map(Number).filter(c => group.every(r => c in byRow[r])).sort((a, b) => a - b);
      runs_(shared).forEach(([c0, c1]) => {
        t.sheet.getRange(group[0], c0 + 1, group.length, c1 - c0 + 1)
          .setValues(group.map(r => { const v = []; for (let c = c0; c <= c1; c++) v.push(byRow[r][c]); return v; }));
      });
      group.forEach(r => {
        const rest = Object.keys(byRow[r]).map(Number).filter(c => shared.indexOf(c) < 0).sort((a, b) => a - b);
        runs_(rest).forEach(([c0, c1]) => {
          const v = []; for (let c = c0; c <= c1; c++) v.push(byRow[r][c]);
          t.sheet.getRange(r, c0 + 1, 1, c1 - c0 + 1).setValues([v]);
        });
      });
      // 日付の表示形式を、上の行にそろえる（まとめて 1 回）
      if (dateFormat && t.idx.date !== undefined) {
        const dc = t.idx.date;
        runs_(group.filter(r => byRow[r][dc] instanceof Date)).forEach(([r0, r1]) =>
          t.sheet.getRange(r0, dc + 1, r1 - r0 + 1, 1).setNumberFormat(dateFormat));
      }
      k = e + 1;
    }
  }

  deletes.sort((a, b) => b - a).forEach(r => t.sheet.deleteRow(r));
}

/** 1 行分の「列番号 → 書く値」。数式セルには触れない */
function rowCells_(t, row, data, formulas) {
  const cells = {};
  Object.keys(data).forEach(field => {
    const ci = t.idx[field];
    if (ci === undefined || formulas[ci] || t.computed[ci]) return;
    let v = data[field];
    if (field === 'date' && v) {
      const m = String(v).match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
      if (m) {
        v = new Date(+m[1], +m[2] - 1, +m[3]);
      }
    } else if (t.cols === SCORE_COLS && SCORE_NUMERIC.indexOf(field) >= 0) {
      v = (v === null || v === undefined || v === '') ? '' : Number(v);
    } else {
      v = v === null || v === undefined ? '' : v;
    }
    cells[ci] = v;
  });
  return cells;
}

/** 並んだ列番号を、隣り合うまとまり [始め, 終わり] に分ける */
function runs_(cols) {
  const out = [];
  let i = 0;
  while (i < cols.length) {
    let j = i;
    while (j + 1 < cols.length && cols[j + 1] === cols[j] + 1) j++;
    out.push([cols[i], cols[j]]);
    i = j + 1;
  }
  return out;
}

// ---------- 表の読み取り ----------

function openTable_(ss, def) {
  const sheet = ss.getSheetByName(def.sheet);
  if (!sheet) throw new Error('シート「' + def.sheet + '」が見つかりません');
  let width = Math.max(sheet.getLastColumn(), 1);
  const scan = Math.min(5, sheet.getMaxRows());
  const top = sheet.getRange(1, 1, scan, width).getValues();
  const hi = top.findIndex(r => r.some(c => norm_(c) === def.keyHeader));
  if (hi < 0) throw new Error('「' + def.sheet + '」で見出し「' + def.keyHeader + '」が見つかりません');
  const headerRow = hi + 1;
  const headers = top[hi].slice();

  // ARRAYFORMULA などで中身が自動で埋まる列。下のセルは空に見えるが、書き込むと数式が壊れる（#REF!）ので触らない
  const topFormulas = sheet.getRange(1, 1, Math.min(headerRow + 2, sheet.getMaxRows()), width).getFormulas();
  const computed = {};
  topFormulas.forEach(r => r.forEach((f, i) => { if (/ARRAYFORMULA|^=\s*\{|=\s*(FILTER|UNIQUE|QUERY|SORT|MAP|BYROW)\(/i.test(f)) computed[i] = true; }));

  const idx = {};
  Object.keys(def.cols).forEach(field => {
    const names = [].concat(def.cols[field]);
    const h = names[0];
    let i = -1;
    names.some(n => (i = findHeader_(headers, n)) >= 0);
    if (i < 0 && APP_COLS.indexOf(h) >= 0) {
      if (width + 1 > sheet.getMaxColumns()) sheet.insertColumnAfter(sheet.getMaxColumns());
      width++;
      sheet.getRange(headerRow, width).setValue(h);
      headers[width - 1] = h;
      i = width - 1;
    }
    if (i >= 0) idx[field] = i;
  });

  const lastRow = sheet.getLastRow();
  const n = Math.max(0, lastRow - headerRow);
  const values = n ? sheet.getRange(headerRow + 1, 1, n, width).getValues() : [];
  const rows = [];
  let lastDataRow = headerRow;
  values.forEach((v, i) => {
    const rec = {};
    Object.keys(idx).forEach(f => { rec[f] = v[idx[f]]; });
    if (def.isData(rec)) {
      rows.push({ row: headerRow + 1 + i, rec: rec });
      lastDataRow = headerRow + 1 + i;
    }
  });
  return { sheet, cols: def.cols, headerRow, width, idx, rows, lastDataRow, computed };
}

function assignIds_(t) {
  const col = t.idx.id;
  const missing = t.rows.filter(r => !str_(r.rec.id));
  if (!missing.length) return;
  // 連続していない行にもまとめて書けるよう、_id 列全体を書き直す
  const first = t.headerRow + 1;
  const n = t.lastDataRow - t.headerRow;
  const range = t.sheet.getRange(first, col + 1, n, 1);
  const cur = range.getValues();
  missing.forEach(r => {
    r.rec.id = Utilities.getUuid();
    cur[r.row - first][0] = r.rec.id;
  });
  range.setValues(cur);
}

function readRecords_(t, ss) {
  const tz = ss.getSpreadsheetTimeZone();
  return t.rows.map(r => {
    const out = {};
    Object.keys(r.rec).forEach(f => {
      const v = r.rec[f];
      if (f === 'date') out.date = toIsoDate_(v, tz);
      else if (t.cols === SCORE_COLS && SCORE_NUMERIC.indexOf(f) >= 0) out[f] = toNum_(v);
      else out[f] = str_(v);
    });
    return out;
  });
}

// ---------- PDF ----------

function pdfSheet_(ss) {
  let sh = ss.getSheetByName(CONFIG.PDF_SHEET);
  if (!sh) {
    sh = ss.insertSheet(CONFIG.PDF_SHEET);
    sh.getRange(1, 1, 1, PDF_HEADERS.length).setValues([PDF_HEADERS]);
    sh.hideSheet();
  } else if (sh.getRange(1, PDF_HEADERS.length).getValue() !== 'mime') {
    sh.getRange(1, PDF_HEADERS.length).setValue('mime');
  }
  return sh;
}

function pdfFolder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('PDF_FOLDER_ID');
  if (id) {
    try { return DriveApp.getFolderById(id); } catch (e) { /* 削除されていたら作り直す */ }
  }
  const folder = DriveApp.createFolder(CONFIG.PDF_FOLDER);
  props.setProperty('PDF_FOLDER_ID', folder.getId());
  return folder;
}

function listPdfs_(ss) {
  const sh = pdfSheet_(ss);
  const n = sh.getLastRow() - 1;
  if (n <= 0) return [];
  return sh.getRange(2, 1, n, PDF_HEADERS.length).getValues()
    .filter(r => r[0])
    .map(r => {
      const o = {};
      PDF_HEADERS.forEach((h, i) => { o[h] = h === 'size' || h === 'updatedAt' ? Number(r[i]) || 0 : str_(r[i]); });
      return o;
    });
}

function findPdfRow_(sh, id) {
  const n = sh.getLastRow() - 1;
  if (n <= 0) return -1;
  const ids = sh.getRange(2, 1, n, 1).getValues();
  for (let i = 0; i < ids.length; i++) if (ids[i][0] === id) return i + 2;
  return -1;
}

function pdfUpload_(pdf, b64) {
  const ss = SpreadsheetApp.getActive();
  const sh = pdfSheet_(ss);
  const blob = Utilities.newBlob(Utilities.base64Decode(b64), pdf.mime || 'application/pdf', pdf.name);
  const file = pdfFolder_().createFile(blob);
  const rowVals = [pdf.id, pdf.songId, pdf.songTitle || '', pdf.name, file.getId(), blob.getBytes().length, pdf.updatedAt || Date.now(), pdf.mime || 'application/pdf'];
  const row = findPdfRow_(sh, pdf.id);
  if (row > 0) {
    const oldId = sh.getRange(row, 5).getValue();
    if (oldId) { try { DriveApp.getFileById(oldId).setTrashed(true); } catch (e) { /* 既に無い */ } }
    sh.getRange(row, 1, 1, rowVals.length).setValues([rowVals]);
  } else {
    sh.appendRow(rowVals);
  }
  return { driveId: file.getId() };
}

// 資料を別の曲に付け替える（曲の重複をまとめたとき。ファイルの中身は送り直さない）
function pdfMove_(ss, id, data) {
  const sh = pdfSheet_(ss);
  const row = findPdfRow_(sh, id);
  if (row < 0) return;
  sh.getRange(row, 2, 1, 2).setValues([[data.songId || '', data.songTitle || '']]);
}

function pdfDelete_(ss, id) {
  const sh = pdfSheet_(ss);
  const row = findPdfRow_(sh, id);
  if (row < 0) return;
  const driveId = sh.getRange(row, 5).getValue();
  // ゴミ箱に移すだけなので、ドライブから30日間は復元できる
  if (driveId) { try { DriveApp.getFileById(driveId).setTrashed(true); } catch (e) { /* 既に無い */ } }
  sh.deleteRow(row);
}

function pdfGet_(id) {
  const sh = pdfSheet_(SpreadsheetApp.getActive());
  const row = findPdfRow_(sh, id);
  if (row < 0) return { error: 'PDFが見つかりません' };
  const driveId = sh.getRange(row, 5).getValue();
  const bytes = DriveApp.getFileById(driveId).getBlob().getBytes();
  return { b64: Utilities.base64Encode(bytes), mime: str_(sh.getRange(row, 8).getValue()) || 'application/pdf' };
}

// ---------- セトリ ----------

function setlistSheet_(ss) {
  let sh = ss.getSheetByName(CONFIG.SETLIST_SHEET);
  if (!sh) {
    sh = ss.insertSheet(CONFIG.SETLIST_SHEET);
    sh.getRange(1, 1, 1, SETLIST_HEADERS.length).setValues([SETLIST_HEADERS]);
    sh.hideSheet();
  }
  return sh;
}

function applySetlistOps_(ss, ops) {
  if (!ops.length) return;
  const sh = setlistSheet_(ss);
  ops.forEach(op => {
    const row = findPdfRow_(sh, op.id); // 1列目が id の表なら同じ探し方でよい
    if (op.op === 'delete') {
      if (row > 0) sh.deleteRow(row);
      return;
    }
    const d = op.data || {};
    const vals = [op.id, d.date || '', d.name || '', JSON.stringify(d.items || []), d.updatedAt || Date.now()];
    if (row > 0) sh.getRange(row, 1, 1, vals.length).setValues([vals]);
    else sh.appendRow(vals);
  });
}

function listSetlists_(ss) {
  const sh = setlistSheet_(ss);
  const n = sh.getLastRow() - 1;
  if (n <= 0) return [];
  return sh.getRange(2, 1, n, SETLIST_HEADERS.length).getValues()
    .filter(r => r[0])
    .map(r => {
      let items = [];
      try { items = JSON.parse(r[3] || '[]'); } catch (e) { /* 壊れていたら空にする */ }
      return { id: str_(r[0]), date: toIsoDate_(r[1], ss.getSpreadsheetTimeZone()), name: str_(r[2]), items: items, updatedAt: Number(r[4]) || 0 };
    });
}

// ---------- 「カラオケ歌ったリスト」の作り替え（一度だけ手動で実行） ----------

/**
 * 評価項目を「音程・ビブラート&ロングトーン・リズム・表現力・安定性・聴感・チャート合計・抑揚」の並びにし、
 * 素点（総合得点 − ボーナス点）の列を足す。旧データの値は書き換えない。
 * 実行するとまずスプレッドシート全体のコピーをドライブに作る。
 */
function migrateScoreSheet() {
  const ss = SpreadsheetApp.getActive();
  const sh = ss.getSheetByName(CONFIG.SCORE_SHEET);
  if (!sh) throw new Error('シート「' + CONFIG.SCORE_SHEET + '」が見つかりません');
  const top = sh.getRange(1, 1, Math.min(5, sh.getMaxRows()), sh.getLastColumn()).getValues();
  const hr = top.findIndex(r => r.some(c => norm_(c) === 'name')) + 1;
  if (hr < 1) throw new Error('見出し「name」が見つかりません');
  const col = name => findHeader_(sh.getRange(hr, 1, 1, sh.getLastColumn()).getValues()[0], name) + 1;
  if (col('チャート合計')) throw new Error('すでに作り替え済みです');
  ['音', '表', '抑', 'point', '加点'].forEach(h => { if (!col(h)) throw new Error('見出し「' + h + '」が見つかりません'); });

  // 他のシートの QUERY などは列の位置を文字で持っているので、列を足すとずれることがある
  const risky = formulasToCheck_(ss);

  const tz = ss.getSpreadsheetTimeZone();
  const backup = DriveApp.getFileById(ss.getId()).makeCopy(ss.getName() + ' バックアップ ' + Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd HHmm'));
  Logger.log('バックアップを作りました: ' + backup.getUrl());

  [['point', '総合得点'], ['音', '音程'], ['表', '表現力'], ['抑', '抑揚'], ['加点', 'ボーナス点']]
    .forEach(([from, to]) => sh.getRange(hr, col(from)).setValue(to));

  sh.insertColumnsAfter(col('音程'), 2);
  sh.getRange(hr, col('音程') + 1, 1, 2).setValues([['ビブラート&ロングトーン', 'リズム']]);
  sh.insertColumnsAfter(col('表現力'), 3);
  sh.getRange(hr, col('表現力') + 1, 1, 3).setValues([['安定性', '聴感', 'チャート合計']]);
  if (col('抑揚') !== col('チャート合計') + 1) {
    sh.moveColumns(sh.getRange(1, col('抑揚'), sh.getMaxRows(), 1), col('チャート合計') + 1);
  }
  sh.insertColumnBefore(col('ボーナス点'));
  sh.getRange(hr, col('ボーナス点') - 1).setValue('素点');

  // 1つの数式で全行を計算する（行を足しても自動で計算される）
  const r = hr + 1;
  const L = name => colLetter_(col(name)) + r + ':' + colLetter_(col(name));
  const items = CHART_ITEMS.map(L);
  sh.getRange(r, col('チャート合計')).setFormula(
    '=ARRAYFORMULA(IF((' + L('name') + '="")+(' + items.map(x => '(' + x + '="")').join('*') + '),"",' + items.join('+') + '))');
  sh.getRange(r, col('素点')).setFormula(
    '=ARRAYFORMULA(IF((' + L('name') + '="")+(' + L('総合得点') + '="")+(' + L('ボーナス点') + '=""),"",ROUND(' + L('総合得点') + '-' + L('ボーナス点') + ',3)))');

  Logger.log('作り替えが終わりました。新しい並び: ' + sh.getRange(hr, 1, 1, sh.getLastColumn()).getValues()[0].filter(String).join(' | '));
  if (risky.length) {
    Logger.log('次の数式は列の位置を文字で参照している可能性があります。結果がずれていないか確認してください:');
    risky.forEach(x => Logger.log(x));
  } else {
    Logger.log('列の位置を文字で参照する数式は見つかりませんでした。');
  }
  Logger.log('最後に「デプロイ → デプロイを管理 → 編集 → バージョン: 新バージョン」で同期サーバーを更新してください。');
}

function formulasToCheck_(ss) {
  const out = [];
  ss.getSheets().forEach(sh => {
    if (sh.getLastRow() === 0 || sh.getLastColumn() === 0) return;
    const f = sh.getRange(1, 1, sh.getLastRow(), sh.getLastColumn()).getFormulas();
    f.forEach((row, i) => row.forEach((x, j) => {
      if (!x) return;
      const refersHere = x.indexOf(CONFIG.SCORE_SHEET) >= 0 || sh.getName() === CONFIG.SCORE_SHEET;
      if (refersHere && /QUERY|INDIRECT|INDEX|OFFSET|VLOOKUP|HLOOKUP/i.test(x)) {
        out.push(sh.getName() + '!' + colLetter_(j + 1) + (i + 1) + '  ' + x.slice(0, 160));
      }
    }));
  });
  return out;
}

function colLetter_(n) {
  let s = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s;
  return s;
}

// ---------- 「カラオケ点数リスト」に機種ごとの評価項目を足す（一度だけ手動で実行） ----------

const SUMMARY_SHEET = 'カラオケ点数リスト';

/**
 * 全体・WAO・Ai・Dx の各ブロック（平均点〜加点の8列）に、
 * ビブラート&ロングトーン・リズム・安定性・聴感（全体とWAOのみ）・チャート合計・素点の平均の列を足す。
 * 既存の列は名前だけ「音程・表現力・抑揚・Ai/聴(旧)・ボーナス点」に揃え、数式はそのまま使う。
 * 列の挿入なので、「点数分布」や ALL_RANK など他のシートからの参照はスプレッドシートが自動で付け替える。
 */
function upgradeScoreSummary() {
  const ss = SpreadsheetApp.getActive();
  const sh = ss.getSheetByName(SUMMARY_SHEET);
  const log = ss.getSheetByName(CONFIG.SCORE_SHEET);
  if (!sh || !log) throw new Error('「' + SUMMARY_SHEET + '」または「' + CONFIG.SCORE_SHEET + '」が見つかりません');
  const head = () => sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  if (findHeader_(head(), 'チャート合計') >= 0) throw new Error('すでに追加済みです');

  // 「カラオケ歌ったリスト」側の列（見出しで探す）
  const logHead = log.getRange(1, 1, 1, log.getLastColumn()).getValues()[0];
  const src = {};
  ['ビブラート&ロングトーン', 'リズム', '安定性', '聴感', 'チャート合計', '素点'].forEach(n => {
    const i = findHeader_(logHead, n);
    if (i < 0) throw new Error('「' + CONFIG.SCORE_SHEET + '」に見出し「' + n + '」がありません。先に migrateScoreSheet を実行してください');
    src[n] = colLetter_(i + 1);
  });

  // 平均点の列ごとにブロックを見つけ、2行目の数式から機種を読み取る
  const h = head();
  const f2 = sh.getRange(2, 1, 1, sh.getLastColumn()).getFormulas()[0];
  const blocks = [];
  h.forEach((v, i) => {
    if (norm_(v) !== '平均点') return;
    const m = String(f2[i]).match(/"="&"([^"]+)"/);
    const end = (String(f2[i]).match(/B\$?2:\$?B\$?(\d+)/) || [])[1] || '1552';
    blocks.push({ col: i + 1, machine: m ? m[1] : '', end: end });
  });
  if (!blocks.length) throw new Error('「平均点」の列が見つかりません');

  const backup = DriveApp.getFileById(ss.getId()).makeCopy(ss.getName() + ' バックアップ ' + Utilities.formatDate(new Date(), ss.getSpreadsheetTimeZone(), 'yyyy-MM-dd HHmm'));
  Logger.log('バックアップを作りました: ' + backup.getUrl());

  const put = (c, name, b) => {
    sh.getRange(1, c).setValue(name);
    sh.getRange(2, c).setFormula(summaryAvgFormula_(src[name], b));
  };

  // 右のブロックから処理すると、左のブロックの位置がずれない
  blocks.sort((a, b) => b.col - a.col).forEach(b => {
    const s = b.col; // s:平均点 s+1:最高点 s+2:最低点 s+3:音 s+4:表 s+5:抑 s+6:Ai/聴 s+7:加点
    sh.getRange(1, s + 3, 1, 5).setValues([['音程', '表現力', '抑揚', 'Ai/聴(旧)', 'ボーナス点']]);
    sh.insertColumnsAfter(s + 7, 1);            // ボーナス点の右に素点
    put(s + 8, '素点', b);
    const after = ['安定性'].concat(!b.machine || b.machine === 'WAO' ? ['聴感'] : [], ['チャート合計']);
    sh.insertColumnsAfter(s + 4, after.length); // 表現力の右
    after.forEach((n, k) => put(s + 5 + k, n, b));
    sh.insertColumnsAfter(s + 3, 2);            // 音程の右
    put(s + 4, 'ビブラート&ロングトーン', b);
    put(s + 5, 'リズム', b);
    Logger.log((b.machine || '全体') + ' のブロックに列を追加しました');
  });
  Logger.log('新しい見出し: ' + head().filter(String).slice(0, 80).join(' | '));
}

function summaryAvgFormula_(letter, b) {
  const L = "'" + CONFIG.SCORE_SHEET + "'!";
  return '=IF($B$2:$B' + b.end + '="","",BYROW($B$2:$B' + b.end + ',LAMBDA(a,IFERROR(AVERAGEIFS(' +
    L + letter + '$2:' + letter + b.end + ',' + L + '$B$2:$B' + b.end + ',"="&a' +
    (b.machine ? ',' + L + '$D$2:$D' + b.end + ',"="&"' + b.machine + '"' : '') + '),""))))';
}

// ---------- WAO（600点満点）と他機種（500点満点）を比べる「500点換算」を足す（一度だけ手動で実行） ----------

const SCALED_HEADER = '500点換算';

/**
 * 「カラオケ歌ったリスト」のチャート合計の右に、チャート合計 × 5 ÷ 項目数 の列を足し、
 * 「カラオケ点数リスト」の各ブロックのチャート合計の右に、その平均の列を足す。
 * 全項目（WAO は聴感も）が入った行だけ計算するので、書き換え途中の旧データは平均に混ざらない。
 */
function addChartScaled() {
  const ss = SpreadsheetApp.getActive();
  const sh = ss.getSheetByName(SUMMARY_SHEET);
  const log = ss.getSheetByName(CONFIG.SCORE_SHEET);
  if (!sh || !log) throw new Error('「' + SUMMARY_SHEET + '」または「' + CONFIG.SCORE_SHEET + '」が見つかりません');
  const logHead = () => log.getRange(1, 1, 1, log.getLastColumn()).getValues()[0];
  const head = () => sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  if (findHeader_(logHead(), SCALED_HEADER) >= 0 || findHeader_(head(), SCALED_HEADER) >= 0) throw new Error('すでに追加済みです');
  if (findHeader_(head(), 'チャート合計') < 0) throw new Error('「' + SUMMARY_SHEET + '」にチャート合計がありません。先に upgradeScoreSummary を実行してください');
  const col = n => findHeader_(logHead(), n) + 1;
  const names = ['name', '音程', 'ビブラート&ロングトーン', 'リズム', '表現力', '安定性', '聴感', 'チャート合計'];
  names.forEach(n => { if (!col(n)) throw new Error('「' + CONFIG.SCORE_SHEET + '」に見出し「' + n + '」がありません'); });
  const machineCol = col('機種') || col('機種とキー');
  if (!machineCol) throw new Error('「' + CONFIG.SCORE_SHEET + '」に見出し「機種」がありません');

  const backup = DriveApp.getFileById(ss.getId()).makeCopy(ss.getName() + ' バックアップ ' + Utilities.formatDate(new Date(), ss.getSpreadsheetTimeZone(), 'yyyy-MM-dd HHmm'));
  Logger.log('バックアップを作りました: ' + backup.getUrl());

  const scaledCol = col('チャート合計') + 1;
  log.insertColumnsAfter(col('チャート合計'), 1);
  log.getRange(1, scaledCol).setValue(SCALED_HEADER);
  const L = c => colLetter_(c) + '2:' + colLetter_(c);
  const blank = ['name', '音程', 'ビブラート&ロングトーン', 'リズム', '表現力', '安定性'].map(n => '(' + L(col(n)) + '="")').join('+');
  const choukan = L(col('聴感'));
  log.getRange(2, scaledCol).setFormula('=ARRAYFORMULA(IF(' + blank + '+((' + L(machineCol) + '="WAO")*(' + choukan + '="")),"",ROUND(' +
    L(col('チャート合計')) + '*5/(5+(' + choukan + '<>"")),1)))');

  // 右のブロックから処理すると、左のブロックの位置がずれない
  const h = head();
  const f2 = sh.getRange(2, 1, 1, sh.getLastColumn()).getFormulas()[0];
  for (let i = h.length - 1; i >= 0; i--) {
    if (String(h[i]).replace(/\s+/g, '') !== 'チャート合計') continue;
    const m = String(f2[i]).match(/"="&"([^"]+)"/);
    const end = (String(f2[i]).match(/B\$?2:\$?B\$?(\d+)/) || [])[1] || '1552';
    const b = { machine: m ? m[1] : '', end: end };
    sh.insertColumnsAfter(i + 1, 1);
    sh.getRange(1, i + 2).setValue(SCALED_HEADER);
    sh.getRange(2, i + 2).setFormula(summaryAvgFormula_(colLetter_(scaledCol), b));
    Logger.log((b.machine || '全体') + ' のブロックに ' + SCALED_HEADER + ' を追加しました');
  }
}

// ---------- 小物 ----------

// 見出しの照合。「状況 146/462」のような後ろの補足は無視し、「ビブラート&⏎ロングトーン」のような途中の改行は詰めて比べる
function findHeader_(cells, name) {
  for (let i = 0; i < cells.length; i++) {
    if (norm_(cells[i]) === name || String(cells[i] === null || cells[i] === undefined ? '' : cells[i]).replace(/\s+/g, '') === name) return i;
  }
  return -1;
}

function norm_(v) {
  return String(v === null || v === undefined ? '' : v).trim().split(/\s+/)[0];
}

function str_(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Utilities.formatDate(v, SpreadsheetApp.getActive().getSpreadsheetTimeZone(), 'yyyy-MM-dd');
  return String(v).trim();
}

function toNum_(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return isNaN(n) ? null : n;
}

function toIsoDate_(v, tz) {
  if (v instanceof Date) return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  const m = String(v || '').trim().match(/^(\d{2,4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/);
  if (!m) return '';
  const y = m[1].length <= 2 ? 2000 + Number(m[1]) : Number(m[1]);
  return y + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
