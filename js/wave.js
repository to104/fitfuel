// ============================================================
// wave.js — ベンチの「重い日・中くらいの日・軽い日」（週3回の波型）
// 回の順番で 重→中→軽→重… と回す（日付で決めないので、休んでもずれない）。
//   重い日＝重い日の重さ × 5回（4回からOK）× 5セット・RPE8まで
//   中の日＝重い日の 87.5%（2.5kg刻み）× 6回 × 3セット・ゆっくり下ろす
//   軽い日＝重い日の 80%（2.5kg刻み）× 8回 × 3セット・フォームの練習
// 上げ方（ダブルプログレッション＝回数を先にそろえ、そろったら重さを上げる）：
//   重い日に「5回以上 × 5セット」が RPE8以下でそろったら、次の重い日から＋上げ幅（押して決める）。
// 軽い週（デロード）：通常の週を N 週やったら1週だけセット数を半分（重さはそのまま）。
// 設定は settings ストアの 'benchWave' キー（＝ドライブ同期・バックアップの対象）。
//   log＝日付 → { t:'H'|'M'|'L', w:その日の重さ }（その日の分を記録し終えたら自動で付く・セットを消すと外れる）
//   pick＝{ date, t }（今日だけ種類を手で変えたとき）
// ============================================================
import * as db from './db.js';
import { e1rm } from './calc.js';
import { esc, fmt, openSheet, closeSheet, toast, segmented, segValue, todayStr, addDays } from './ui.js';
import { refresh } from './app.js';

export const KEY = 'benchWave';
export const TYPES = {
  H: { label: '重い日', r: 5, min: 4, s: 5, p: 1, how: 'RPE8まで（あと2回できる余力を残す）・4回でもOK' },
  M: { label: '中くらいの日', r: 6, min: 6, s: 3, p: 0.875, how: 'RPE7・ゆっくり下ろす' },
  L: { label: '軽い日', r: 8, min: 8, s: 3, p: 0.8, how: 'RPE6・フォームの練習' },
};
const ORDER = ['H', 'M', 'L'];
const DEF = { on: false, exId: null, top: 72.5, inc: 2.5, deload: 5, start: null, log: {}, pick: null, acc: null };
// この後に足すもの（重い日＝同じ種目のバックオフ／中・軽の日＝ダンベル種目）。exId が null ならインクラインを名前で探す
// TX＝三頭筋（トライセプスエクステンション）。中の日がメイン、重い日は軽めに2セット（初期はオフ）。
// 軽い日は出さない（次の日が重い日＝三頭筋の疲れを残さない）。
const ACC_DEF = { H: { on: true }, M: { on: true, exId: null }, L: { on: false, exId: null }, TX: { exId: null, M: true, H: false } };
const TX_STEP = 2.5, TX_S = 3, TX_S_H = 2;                  // 三頭筋＝前回の重さ × 10回 × 3セット（重い日は2）・12回×3そろったら +2.5kg
const BO_P = 0.85, BO_R = 10, BO_MIN = 8, BO_S = 2;        // バックオフ＝重い日の約85% × 8〜10回 × 2セット
const DB_STEP = 2, ACC_R = 10, ACC_TOP = 12, ACC_S = 3;     // ダンベル＝前回の重さ × 10回 × 3セット・12回×3そろったら +2kg
const r25 = x => Math.round(x / 2.5) * 2.5;      // 2.5kg刻みに丸める（プレートの組み合わせに合わせる）
let histOpen = false;                             // 「最近」の一覧を開いているか（アプリを開いている間だけ覚える）

export async function getConf() {
  const c = { ...DEF, ...(await db.getSetting(KEY, {})) };
  c.log = { ...(c.log || {}) };
  return c;
}
const saveConf = c => db.setSetting(KEY, c);

// 種類ごとの重さ（重い日の重さから）
export const weightOf = (top, t) => r25(top * TYPES[t].p);

// 日付の差（日数）
const daysBetween = (a, b) => Math.round((new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / 86400000);

// その日が何週目か・軽い週か（通常 N 週 → 軽い週 1週 の繰り返し）
export function weekInfo(c, date) {
  const start = c.start || date;
  const wk = Math.max(0, Math.floor(daysBetween(start, date) / 7));
  const pos = wk % (c.deload + 1);
  return { wk, deload: pos === c.deload, left: c.deload - pos };   // left＝軽い週まであと何週（0なら今が軽い週）
}

// その日のメニュー（記録し終えた日は、その日の重さのまま固定）
export function sessionFor(c, date) {
  let t, w, fixed = false;
  const lg = c.log[date];
  if (lg) { t = lg.t; w = lg.w; fixed = true; }
  else {
    const pk = c.pick && c.pick.date === date ? c.pick : null;
    if (pk) t = pk.t;
    else {
      const last = Object.keys(c.log).filter(d => d < date).sort().pop();
      t = last ? ORDER[(ORDER.indexOf(c.log[last].t) + 1) % 3] : 'H';
    }
    w = pk && pk.w != null && pk.t === t ? pk.w : weightOf(c.top, t);   // 一度済みにした日は、その日の重さのまま
  }
  const ty = TYPES[t], wi = weekInfo(c, date);
  const s = lg && lg.s ? lg.s : (wi.deload ? Math.ceil(ty.s / 2) : ty.s);
  return { t, w, r: ty.r, min: ty.min, s, label: ty.label, how: ty.how, fixed, deload: wi.deload };
}

// その日の記録のうち、重さ以上・最低回数以上のセット
function goodSets(rows, exId, it) {
  return rows.filter(w => w.exerciseId === exId).flatMap(w => w.sets)
    .filter(s => (s.weight || 0) >= it.w - 0.01 && (s.reps || 0) >= it.min);
}

// 重い日の「上げてよい」判定：5回以上のセットが5本以上、そのどれも RPE8以下（未入力は余力ありとみなす）
// ※ RPE の「7.8」は本人の書き方で「7〜8」＝8以下なので通る。「8.9」（8〜9）は通らない。
function canRaise(sets) {
  const five = sets.filter(s => (s.reps || 0) >= 5);
  if (five.length < 5) return false;
  return five.every(s => !s.rpe || +s.rpe <= 8);
}

// 過去の日（始めた日〜昨日）の記録から「済み」を付け直す。日付順に1日ずつ決めるので、回の順番も正しく進む。
// 手で付けた印は無いので、記録が足りない日は外す。戻り値＝変わったか
async function syncPast(c, exId, today) {
  const since = c.start && c.start > addDays(today, -60) ? c.start : addDays(today, -60);
  const byDate = {};
  for (const w of await db.byIndex('workouts', 'exerciseId', exId)) {
    if (w.date >= since && w.date < today) (byDate[w.date] ||= []).push(w);
  }
  let changed = false;
  const dates = new Set([...Object.keys(byDate), ...Object.keys(c.log).filter(d => d >= since && d < today)]);
  for (const d of [...dates].sort()) {
    const lg = c.log[d];
    const it = sessionFor(c, d);
    const n = goodSets(byDate[d] || [], exId, it).length;
    if (n >= it.s && !lg) { c.log[d] = { t: it.t, w: it.w, s: it.s }; changed = true; }
    else if (n < it.s && lg) { delete c.log[d]; changed = true; }
  }
  return changed;
}

// 足すものの設定（古い保存データでも初期値で埋める）
function accConf(c) {
  const a = c.acc || {};
  return { H: { ...ACC_DEF.H, ...a.H }, M: { ...ACC_DEF.M, ...a.M }, L: { ...ACC_DEF.L, ...a.L }, TX: { ...ACC_DEF.TX, ...a.TX } };
}
// 三頭筋の種目の決定：未設定ならトライセプスエクステンションを名前で探す（-1＝「選ばない」を選んだ）
function findTxEx(list, exId) {
  if (exId === -1) return null;
  return list.find(x => x.id === exId)
    || list.find(x => x.name === 'トライセプスエクステンション')
    || list.find(x => /トライセプス|三頭/.test(x.name))
    || list.find(x => /スカルクラッシャー|フレンチプレス|キックバック|プレスダウン/.test(x.name))
    || null;
}
// 足す種目の決定：未設定ならインクライン（ダンベル）のプレスを名前で探す
function findAccEx(list, exId) {
  if (exId === -1) return null;   // 「選ばない」を選んだ
  return list.find(x => x.id === exId)
    || list.find(x => x.name === 'インクラインプレス')
    || list.find(x => x.name === 'インクラインダンベルプレス')
    || list.find(x => x.name.includes('インクライン') && x.name.includes('プレス') && !/プレート|ベンチ|マシン/.test(x.name))
    || null;
}
// ダンベル種目の重さ：前回（今日より前でいちばん新しい日）の最大の重さ。その重さで12回以上が3セットあれば +2kg
async function accWeight(exId, today, step = DB_STEP) {
  const ws = (await db.byIndex('workouts', 'exerciseId', exId)).filter(w => w.date < today);
  if (!ws.length) return { w: null };
  const last = ws.map(w => w.date).sort().pop();
  const sets = ws.filter(w => w.date === last).flatMap(w => w.sets).filter(x => x.weight > 0);
  if (!sets.length) return { w: null };
  const mx = Math.max(...sets.map(x => x.weight));
  const up = sets.filter(x => x.weight >= mx - 0.01 && (x.reps || 0) >= ACC_TOP).length >= ACC_S;
  return { w: up ? mx + step : mx, up, prev: mx };
}

// 種目の決定：未設定ならベンチプレスを名前で探す
async function resolveEx(c) {
  const list = await db.all('exercises');
  let ex = list.find(x => x.id === c.exId);
  if (!ex) ex = list.find(x => x.name === 'ベンチプレス') || list.find(x => x.name.includes('ベンチ'));
  return { ex, list };
}

// 記録から最大の重さを推定（直近90日の推定1RMの最高。6回以下のセットを優先）
async function estimateMax(exId) {
  if (exId == null || Number.isNaN(exId)) return null;
  const since = addDays(todayStr(), -90);
  const sets = (await db.byIndex('workouts', 'exerciseId', exId))
    .filter(w => w.date >= since).flatMap(w => w.sets).filter(s => s.weight > 0 && s.reps > 0);
  const low = sets.filter(s => s.reps <= 6);
  const use = low.length ? low : sets;
  if (!use.length) return null;
  return Math.max(...use.map(s => e1rm(s.weight, s.reps)));
}

// ============================================================
// トレ画面のカード（今日・設定オンのときだけ）
// onRecord(ex, existing, proposal)＝train.js のセット入力シートを開く関数
// ============================================================
export async function mountCard(el, date, rows, onRecord) {
  const c = await getConf();
  if (!c.on || date !== todayStr()) { el.innerHTML = ''; return; }
  const { ex } = await resolveEx(c);
  if (!ex) {
    el.innerHTML = `<div class="card smo-card"><span class="smo-badge">重・中・軽</span>
      <div class="hint">種目が見つかりません。設定→ベンチのプログラム で種目を選んでください。</div></div>`;
    return;
  }
  let dirty = false;
  if (c.exId !== ex.id) { c.exId = ex.id; dirty = true; }
  if (!c.start) { c.start = date; dirty = true; }
  if (await syncPast(c, ex.id, date)) dirty = true;

  // 記録の数に合わせて、その日の「済み」を自動で付け外しする
  let it = sessionFor(c, date);
  const good = goodSets(rows, ex.id, it), n = good.length;
  if (n >= it.s && !c.log[date]) { c.log[date] = { t: it.t, w: it.w, s: it.s }; dirty = true; }
  else if (n < it.s && c.log[date]) {
    // 外すときは、その日の種類と重さを覚えておく（重さを上げた後にセットを消しても、今日の重さは変わらない）
    const lg = c.log[date]; c.pick = { date, t: lg.t, w: lg.w };
    delete c.log[date]; dirty = true;
  }
  if (dirty) await saveConf(c);
  it = sessionFor(c, date);
  const fin = n >= it.s, shown = Math.min(n, it.s);
  const wi = weekInfo(c, date);

  // この後に足すもの（「やれたら」の扱い＝本体の済み・回の順番には影響させない）
  const acc = accConf(c)[it.t], accRows = [];
  const setsOf = id => rows.filter(w => w.exerciseId === id).flatMap(w => w.sets);
  if (acc.on && it.t === 'H') {
    // バックオフ：本体の重さ未満・バックオフの重さ以上・8回以上のセットを数える（本体のセットは数えない）
    const bw = r25(it.w * BO_P), bs = it.deload ? 1 : BO_S;
    const bn = setsOf(ex.id).filter(x => (x.weight || 0) >= bw - 0.01 && (x.weight || 0) < it.w - 0.01 && (x.reps || 0) >= BO_MIN).length;
    accRows.push({ ex, name: 'バックオフ（' + ex.name + '）', w: bw, r: BO_R, s: bs, n: bn,
      txt: fmt(bw, 1) + 'kg × ' + BO_MIN + '〜' + BO_R + '回 × ' + bs + 'セット', note: '重い日の約85%' });
  } else if (acc.on) {
    const ax = findAccEx(await db.all('exercises'), acc.exId);
    if (ax) {
      const aw = await accWeight(ax.id, date), as = it.deload ? Math.ceil(ACC_S / 2) : ACC_S;
      const an = setsOf(ax.id).filter(x => (aw.w == null || (x.weight || 0) >= aw.w - 0.01) && (x.reps || 0) >= ACC_R).length;
      accRows.push({ ex: ax, name: ax.name, w: aw.w, r: ACC_R, s: as, n: an,
        txt: (aw.w == null ? '重さは自分で' : fmt(aw.w, 1) + 'kg') + ' × ' + ACC_R + '回 × ' + as + 'セット',
        note: aw.up ? '前回 ' + fmt(aw.prev, 1) + 'kg で' + ACC_TOP + '回×' + ACC_S + 'そろった → +' + DB_STEP + 'kg'
          : ACC_S + 'セットとも' + ACC_TOP + '回できたら +' + DB_STEP + 'kg' });
    }
  }
  // 三頭筋（中の日＝3セット／重い日＝設定でオンなら軽めに2セット／軽い日は出さない）
  const tx = accConf(c).TX;
  if (tx[it.t] && it.t !== 'L') {
    const tex = findTxEx(await db.all('exercises'), tx.exId);
    if (tex) {
      const base = it.t === 'H' ? TX_S_H : TX_S, ts = it.deload ? Math.ceil(base / 2) : base;
      const tw = await accWeight(tex.id, date, TX_STEP);
      const tn = setsOf(tex.id).filter(x => (tw.w == null || (x.weight || 0) >= tw.w - 0.01) && (x.reps || 0) >= ACC_R).length;
      accRows.push({ ex: tex, name: tex.name, w: tw.w, r: ACC_R, s: ts, n: tn,
        txt: (tw.w == null ? '重さは自分で' : fmt(tw.w, 1) + 'kg') + ' × ' + ACC_R + '回 × ' + ts + 'セット',
        note: (it.t === 'H' ? '重い日は2セットだけ・' : '') + (tw.up ? '前回 ' + fmt(tw.prev, 1) + 'kg で' + ACC_TOP + '回×' + TX_S + 'そろった → +' + TX_STEP + 'kg'
          : TX_S + 'セットとも' + ACC_TOP + '回できたら +' + TX_STEP + 'kg') });
    }
  }
  const accHtml = accRows.length ? `<div class="wave-acc"><div class="wave-acc-h">この後に足す</div>${accRows.map((a, k) => {
    const ok = a.n >= a.s;
    return `<div class="wave-acc-row"><div class="wave-acc-txt"><b>${esc(a.name)}</b><span>${a.txt}</span>
      <small>${ok ? '<span class="smo-fin">✓ 済み</span>' : `${Math.min(a.n, a.s)} / ${a.s} セット`}・${esc(a.note)}</small></div>
      ${ok ? '' : `<button class="btn-ghost wave-acc-rec" data-acc="${k}">記録</button>`}</div>`;
  }).join('')}</div>` : '';

  // 重い日を終えたときの「上げる」案内
  let raise = '';
  if (fin && it.t === 'H') {
    const next = it.w + c.inc;
    if (c.top > it.w) raise = `<div class="wave-up ok">✓ 次の重い日は ${fmt(c.top, 1)}kg</div>`;
    else if (canRaise(good)) raise = `<div class="wave-up">5回×5セットが余力を残してそろいました
        <button class="btn btn-big" id="wave-raise">次の重い日から ${fmt(next, 1)}kg にする</button>
        <button class="btn-ghost" id="wave-keep">今回は据え置く</button></div>`;
    else raise = `<div class="hint">次も ${fmt(it.w, 1)}kg のまま。5回×5セットが RPE8以下でそろったら＋${fmt(c.inc, 1)}kg です。</div>`;
  }

  // 次回の予告（今日を終えたとき）
  let nextLine = '';
  if (fin) {
    const nt = ORDER[(ORDER.indexOf(it.t) + 1) % 3], nty = TYPES[nt];
    nextLine = `<div class="smo-sub">次回：${nty.label} ${fmt(weightOf(c.top, nt), 1)}kg × ${nty.r}回</div>`;
  }

  // 今日の種類を変えるボタン（まだ記録し終えていない日だけ）
  const switcher = it.fixed ? '' : `<div class="wave-switch"><span>今日の種類</span>${segmented('wave-t',
    ORDER.map(t => ({ v: t, label: TYPES[t].label.replace('くらいの', 'の') })), it.t)}</div>`;

  // 最近の回（新しい順に6回）
  const recent = Object.keys(c.log).sort().reverse().slice(0, 6);
  const hist = recent.length ? `<details class="smo-list"${histOpen ? ' open' : ''}><summary>最近の回</summary>
      <div class="wave-hist">${recent.map(d => `<div><span>${d.slice(5).replace('-', '/')}</span><span>${TYPES[c.log[d].t].label}</span><b>${fmt(c.log[d].w, 1)}kg</b></div>`).join('')}</div>
    </details>` : '';

  const weekTxt = wi.deload ? '軽い週（セット数は半分）' : `${wi.wk + 1}週目・軽い週まであと${wi.left}週`;
  el.innerHTML = `<div class="card smo-card wave-card">
    <div class="smo-head"><span class="smo-badge">ベンチ ${it.label}${it.deload ? '・軽い週' : ''}</span>
      <span class="smo-ex">${esc(ex.name)}</span></div>
    <div class="smo-main">${fmt(it.w, 1)}kg × ${it.r}回 × ${it.s}セット</div>
    <div class="smo-sub wave-how">${esc(it.how)}</div>
    <div class="smo-bars">${Array.from({ length: it.s }, (_, k) => `<span class="${k < shown ? 'on' : ''}"></span>`).join('')}</div>
    <div class="smo-sub">${fin ? '<span class="smo-fin">✓ 今日の分は完了</span>' : `${shown} / ${it.s} セット済み`}・${weekTxt}</div>
    ${fin ? '' : '<button class="btn btn-big" id="wave-rec">記録する</button>'}
    ${raise}${accHtml}${nextLine}${switcher}${hist}
  </div>`;

  const det = el.querySelector('details');
  if (det) det.addEventListener('toggle', e => { histOpen = e.target.open; });
  // 記録する：今日の記録があればその続き（次のセットを1行足して開く）、なければ1セット目を入れて開く
  const rec = el.querySelector('#wave-rec');
  if (rec) rec.onclick = () => {
    const set = { weight: it.w, reps: it.r, rpe: '' };
    const existing = rows.filter(w => w.exerciseId === ex.id).sort((a, b) => (b.ts || 0) - (a.ts || 0))[0];
    if (existing) onRecord(ex, { ...existing, sets: [...existing.sets, set] }, null);
    else onRecord(ex, null, [set]);
  };
  el.querySelectorAll('[data-acc]').forEach(b => b.onclick = () => {
    const a = accRows[+b.dataset.acc];
    const set = { weight: a.w ?? '', reps: a.r, rpe: '' };
    const existing = rows.filter(w => w.exerciseId === a.ex.id).sort((x, y) => (y.ts || 0) - (x.ts || 0))[0];
    if (existing) onRecord(a.ex, { ...existing, sets: [...existing.sets, set] }, null);
    else onRecord(a.ex, null, [set]);
  });
  const seg = el.querySelector('[data-seg="wave-t"]');
  if (seg) seg.addEventListener('click', e => {
    const b = e.target.closest('.seg-btn');
    if (!b || b.dataset.v === it.t) return;
    setTimeout(async () => {
      const cc = await getConf();
      cc.pick = { date, t: b.dataset.v };
      await saveConf(cc);
      refresh();
    }, 0);
  });
  const up = el.querySelector('#wave-raise');
  if (up) up.onclick = async () => {
    const cc = await getConf();
    cc.top = it.w + cc.inc;
    await saveConf(cc);
    toast(`次の重い日から ${fmt(cc.top, 1)}kg にしました`);
    refresh();
  };
  const keep = el.querySelector('#wave-keep');
  if (keep) keep.onclick = () => { keep.closest('.wave-up').innerHTML = `次も ${fmt(it.w, 1)}kg のまま（設定でいつでも変えられます）`; };
}

// ============================================================
// 設定画面の欄（状態の表示＋設定シートを開くボタン）
// ============================================================
export async function mountSettings(el) {
  const c = await getConf();
  const { ex, list } = await resolveEx(c);
  const today = todayStr();
  const it = c.on ? sessionFor(c, today) : null;
  el.innerHTML = `<div class="card prog-card">
    <div class="card-head"><span>重・中・軽（週3回）</span><b class="${c.on ? 'prog-on' : ''}">${c.on ? 'トレ画面に表示中' : 'オフ'}</b></div>
    <div class="smo-sub">${ex ? esc(ex.name) : '種目未設定'}・重い日 ${fmt(c.top, 1)}kg ／ 中 ${fmt(weightOf(c.top, 'M'), 1)}kg ／ 軽 ${fmt(weightOf(c.top, 'L'), 1)}kg</div>
    ${accSummary(c, list)}
    ${it ? `<div class="smo-sub">今日：${it.label}${it.deload ? '（軽い週）' : ''}</div>` : ''}
    <button class="btn-ghost" id="wave-open">設定する</button>
  </div>`;
  el.querySelector('#wave-open').onclick = openSetup;
}

// 設定の欄に出す「足すもの」の1行
function accSummary(c, list) {
  const a = accConf(c), parts = [];
  if (a.H.on) parts.push('重い日 バックオフ');
  for (const t of ['M', 'L']) if (a[t].on) { const x = findAccEx(list, a[t].exId); if (x) parts.push(TYPES[t].label.replace('くらいの', 'の') + ' ' + esc(x.name)); }
  const tx = findTxEx(list, a.TX.exId);
  if (tx && (a.TX.M || a.TX.H)) parts.push((a.TX.M ? '中の日' : '') + (a.TX.M && a.TX.H ? '・' : '') + (a.TX.H ? '重い日' : '') + ' ' + esc(tx.name));
  return `<div class="smo-sub">足すもの：${parts.length ? parts.join('・') : 'なし'}</div>`;
}

async function openSetup() {
  const c = await getConf();
  const { ex, list } = await resolveEx(c);
  const exId = ex?.id ?? null;
  const body = openSheet('重・中・軽（週3回）の設定', `
    <label class="check-line"><input type="checkbox" id="wave-on"${c.on ? ' checked' : ''}>トレ画面に今日のメニューを出す</label>
    <label style="margin-top:12px">種目<select id="wave-ex">${list.map(x =>
      `<option value="${x.id}"${x.id === exId ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
    <label>重い日の重さ（kg）
      <div class="amount-row">
        <button class="step-btn" data-wave-step="-2.5">−2.5</button>
        <input id="wave-top" type="number" inputmode="decimal" step="0.5" value="${c.top}">
        <button class="step-btn" data-wave-step="2.5">＋2.5</button>
      </div>
    </label>
    <div class="hint" id="wave-est"></div>
    <label style="margin-top:12px">重さを上げる幅${segmented('wave-inc', [{ v: '2.5', label: '2.5kg' }, { v: '5', label: '5kg' }], String(c.inc))}</label>
    <label style="margin-top:12px">軽い週（セット半分）を入れる間隔${segmented('wave-dl', [4, 5, 6].map(n => ({ v: String(n), label: `${n}週ごと` })), String(c.deload))}</label>
    <div class="wave-acc-set"><div class="wave-acc-h">この後に足すもの（「やれたら」の扱い）</div>
      <label class="check-line"><input type="checkbox" id="wave-acc-H"${accConf(c).H.on ? ' checked' : ''}>重い日：バックオフ（約85% × 8〜10回 × 2セット）</label>
      ${['M', 'L'].map(t => { const a = accConf(c)[t], x = findAccEx(list, a.exId); return `
      <label class="check-line"><input type="checkbox" id="wave-acc-${t}"${a.on ? ' checked' : ''}>${TYPES[t].label.replace('くらいの', 'の')}：</label>
      <select id="wave-acc-${t}-ex"><option value="-1"${x ? '' : ' selected'}>（選ばない）</option>${list.map(e => `<option value="${e.id}"${x && e.id === x.id ? ' selected' : ''}>${esc(e.name)}</option>`).join('')}</select>`; }).join('')}
      <p class="hint">ダンベル種目は前回の重さを引き継ぎ、3セットとも12回できたら次から +2kg（片手）。</p>
      ${(() => { const t = accConf(c).TX, x = findTxEx(list, t.exId); return `
      <div class="wave-acc-h" style="margin-top:10px">三頭筋</div>
      <select id="wave-tx-ex"><option value="-1"${x ? '' : ' selected'}>（選ばない）</option>${list.map(e => `<option value="${e.id}"${x && e.id === x.id ? ' selected' : ''}>${esc(e.name)}</option>`).join('')}</select>
      <label class="check-line"><input type="checkbox" id="wave-tx-M"${t.M ? ' checked' : ''}>中の日：10回 × 3セット</label>
      <label class="check-line"><input type="checkbox" id="wave-tx-H"${t.H ? ' checked' : ''}>重い日にも軽めに 10回 × 2セット</label>`; })()}
      <p class="hint">三頭筋は前回の重さを引き継ぎ、3セットとも12回できたら次から +2.5kg。軽い日には出しません（次の日が重い日なので、三頭筋の疲れを残さないため）。</p>
    </div>
    <div class="smo-preview" id="wave-prev"></div>
    <button class="btn btn-big" id="wave-save">保存する</button>
    <button class="btn-ghost" id="wave-restart">週の数え直し（今日を1週目にする）</button>
    <p class="hint">重→中→軽の順に、記録した回の順番で進みます（休んでもずれません）。その日のセットを重さ以上・回数以上で記録し終えると自動で「済み」になります。重い日に5回×5セットが余力を残してそろったら、カードに「重さを上げる」ボタンが出ます。スモロフJr.と同時には使えません（こちらをオンにするとスモロフJr.はオフになります）。</p>`);

  const topEl = body.querySelector('#wave-top'), exEl = body.querySelector('#wave-ex');
  // 記録からの推定（推定の最大 × 0.88 を重い日の目安に）
  const showEst = async () => {
    const v = await estimateMax(+exEl.value);
    const e = body.querySelector('#wave-est');
    if (!v) { e.textContent = '直近90日の記録から推定できる値はありません'; return; }
    const sug = r25(v * 0.88);
    e.innerHTML = `記録からの推定の最大：約 ${fmt(v, 1)}kg → 重い日の目安 ${fmt(sug, 1)}kg<button class="chip" id="wave-use">この値を使う</button>`;
    e.querySelector('#wave-use').onclick = () => { topEl.value = sug; preview(); };
  };
  const preview = () => {
    const t = parseFloat(topEl.value) || 0;
    body.querySelector('#wave-prev').innerHTML = ORDER.map(k =>
      `<span>${TYPES[k].label}：${fmt(weightOf(t, k), 1)}kg × ${TYPES[k].r}回 × ${TYPES[k].s}セット</span>`).join('');
  };
  body.querySelectorAll('[data-wave-step]').forEach(b => b.onclick = () => {
    topEl.value = Math.max(2.5, (parseFloat(topEl.value) || 0) + +b.dataset.waveStep); preview();
  });
  topEl.addEventListener('input', preview);
  exEl.addEventListener('change', showEst);
  showEst(); preview();

  const collect = async () => {
    const top = parseFloat(topEl.value);
    if (!(top > 0)) { toast('重い日の重さを入力してください'); return null; }
    const cc = await getConf();
    cc.on = body.querySelector('#wave-on').checked;
    cc.exId = +exEl.value || null;
    cc.top = Math.max(2.5, r25(top));   // 2.5kg刻みに丸める（ずれた値だと上げる判定が狂う）
    cc.inc = +(segValue(body, 'wave-inc') || 2.5);
    cc.deload = +(segValue(body, 'wave-dl') || 5);
    if (!cc.start) cc.start = todayStr();
    const on = id => body.querySelector('#wave-acc-' + id).checked;
    cc.acc = { H: { on: on('H') }, M: { on: on('M'), exId: +body.querySelector('#wave-acc-M-ex').value || null },
      L: { on: on('L'), exId: +body.querySelector('#wave-acc-L-ex').value || null },
      TX: { exId: +body.querySelector('#wave-tx-ex').value || null,
        M: body.querySelector('#wave-tx-M').checked, H: body.querySelector('#wave-tx-H').checked } };
    return cc;
  };
  // 保存（スモロフJr.と同時には使わない＝ベンチのメニューが2つ出るのを防ぐ）
  const store = async (cc, msg) => {
    await saveConf(cc);
    if (cc.on) {
      const sm = await db.getSetting('smolov', {});
      if (sm && sm.on) { await db.setSetting('smolov', { ...sm, on: false }); msg += '（スモロフJr.はオフにしました）'; }
    }
    closeSheet(); toast(msg); refresh();
  };
  body.querySelector('#wave-save').onclick = async () => {
    const cc = await collect(); if (cc) await store(cc, '重・中・軽の設定を保存しました');
  };
  body.querySelector('#wave-restart').onclick = async () => {
    const cc = await collect(); if (!cc) return;
    cc.start = todayStr();
    await store(cc, '今日を1週目にしました');
  };
}
