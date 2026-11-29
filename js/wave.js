// ============================================================
// wave.js — ベンチの「重い日・中くらいの日・軽い日」（週3回の波型）
// 回の順番で 重→中→軽→重… と回す（日付で決めないので、休んでもずれない）。
//   重い日＝重い日の重さ × 5回（4回からOK）× 5セット・RPE8まで
//   中の日＝重い日の 87.5%（2.5kg刻み）× 6回 × 3セット・ゆっくり下ろす
//   軽い日＝重い日の 80%（2.5kg刻み）× 8回 × 3セット・フォームの練習
// 上げ方（ダブルプログレッション＝回数を先にそろえ、そろったら重さを上げる）：
//   重い日に「5回以上 × 5セット」が RPE8以下でそろったら、次の重い日から＋上げ幅（押して決める）。
// 脚の日（初期オン）：重い日の次に1回、スクワットの日（ベンチは休み）。ベンチの順番には数えない。
// デッドリフト（初期オン）：中の日の「この後に足す」の先頭。どちらも前回の重さを引き継ぐダブルプログレッション。
// 軽い週（デロード）：重い日を N 回やったら、次の1周（重い日〜次の重い日の前まで）だけセット数を半分（重さはそのまま）。
//   週の数ではなく重い日の回数で数える＝週3回の時期は遅め、週5回の時期は早めに来る。
// 間が空いたとき：前回から2日以上休んだら、軽い日を飛ばして重い日にする（軽い日の役目＝疲れを抜く、はもう済んでいる）。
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
// SQ＝脚の日（重い日の次に1回・ベンチは休み）／DL＝デッドリフト（中の日のベンチのあと）。どちらも初期オン。
// 並びは 重→脚→中(＋デッド)→軽→重…＝重い日の前の日に脚・背中を重くしない。
const ACC_DEF = { H: { on: true }, M: { on: true, exId: null }, L: { on: false, exId: null }, TX: { exId: null, M: true, H: false },
  SQ: { on: true, exId: null }, DL: { on: true, exId: null }, R1: { on: true, exId: null }, R2: { on: true, exId: null } };
// 中の日・デッドリフトのあとの背中（R1＝ワンハンドロー／R2＝ローロー）＝前回の重さ × 10回 × 3セット・12回×3そろったら重く
// ローローはマシン（ケーブル）で目盛りが機械ごとに違うので、kg を足さず「1段重く」と出す
const ROWS = [
  { k: 'R1', label: 'ワンハンドロー', step: 2.5,   // プレート式のマシン＝2.5kg 刻み
      find: (list, exId) => exId === -1 ? null : list.find(x => x.id === exId)
      || list.find(x => x.name === 'ワンハンドロー') || list.find(x => /ワンハンド.*ロー|ワンアーム.*ロー|ダンベルロー/.test(x.name)) || null },
  { k: 'R2', label: 'ローロー', step: 0, find: (list, exId) => exId === -1 ? null : list.find(x => x.id === exId)
      || list.find(x => x.name === 'ローロー') || list.find(x => /ローロー|シーテッド.*ロー|ケーブル.*ロー/.test(x.name)) || null },
];
const LEG = { label: '脚の日', how: 'ベンチは休み・余力を1〜2回残す' };
const SQ_R = 8, SQ_MIN = 6, SQ_S = 3, SQ_STEP = 5;          // スクワット＝前回の重さ × 6〜8回 × 3セット・8回×3そろったら +5kg
const DL_R = 7, DL_MIN = 5, DL_S = 3, DL_STEP = 5;          // デッドリフト＝前回の重さ × 5〜7回 × 3セット・7回×3そろったら +5kg
const labelOf = t => t === 'S' ? LEG.label : TYPES[t].label;
const TX_STEP = 2.5, TX_S = 3, TX_S_H = 2;                  // 三頭筋＝前回の重さ × 10回 × 3セット（重い日は2）・12回×3そろったら +2.5kg
const BO_P = 0.85, BO_R = 10, BO_MIN = 8, BO_S = 2;        // バックオフ＝重い日の約85% × 8〜10回 × 2セット
const DB_STEP = 2, ACC_R = 10, ACC_TOP = 12, ACC_S = 3;     // ダンベル＝前回の重さ × 10回 × 3セット・12回×3そろったら +2kg
const KEEP = '軽い週なので重さは据え置き';   // 軽い週はセットが少ないので、上げる判定はしない（次の通常の回で）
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

// その日が何周目か・軽い週か（重い日 N 回 → 軽い週 1周 の繰り返し）
// 1周＝重い日から次の重い日の前まで。t＝その日の種類（重い日なら新しい周の始まり）
// 数えるのは始めた日（数え直した日）からの重い日。left＝軽い週までにやる通常の重い日の回数（今日の分を含む）
export function weekInfo(c, date, t) {
  const start = c.start || date;
  const h = Object.keys(c.log).filter(d => d >= start && d < date && c.log[d].t === 'H').length;
  const round = Math.max(0, t === 'H' ? h : h - 1);
  const pos = round % (c.deload + 1);
  return { pos, deload: pos === c.deload, left: c.deload - pos - (t === 'H' ? 0 : 1) };
}
// カードに出す「軽い週まで」の一言
function weekText(c, wi) {
  if (wi.deload) return '軽い週（セット数は半分）';
  return wi.left > 0 ? `軽い週まで あと重い日${wi.left}回` : '次の重い日から軽い週';
}
const SKIP_GAP = 3;   // 前回から3日後以降（＝2日以上休んだ）なら軽い日を飛ばす

// 次の回の種類。ベンチは最後のベンチの回（重・中・軽）の次。
// 脚の日を出すときは、最後の回が重い日（その後に脚の日がまだ無い）なら脚の日。
// 脚の日はベンチの順番には数えない（どこでやってもベンチの並びはずれない）。
function nextType(c, date, legs) {
  const prev = Object.keys(c.log).filter(d => d < date).sort();
  const lastB = [...prev].reverse().find(d => c.log[d].t !== 'S');
  const nb = lastB ? ORDER[(ORDER.indexOf(c.log[lastB].t) + 1) % 3] : 'H';
  const last = prev[prev.length - 1];
  if (legs && lastB && c.log[lastB].t === 'H' && last === lastB) return { t: 'S', nb };
  // 2日以上休んだあとの軽い日は飛ばして重い日（rest＝休んだ日数）
  if (nb === 'L' && last && daysBetween(last, date) >= SKIP_GAP) return { t: 'H', nb: 'H', rest: daysBetween(last, date) - 1 };
  return { t: nb, nb };
}

// その日のメニュー（記録し終えた日は、その日の重さのまま固定）
// sq＝{ ex, w }（脚の日を出すとき＝スクワットの種目と今日の重さ。null なら脚の日は出さない）
export function sessionFor(c, date, sq = null) {
  let t, w, fixed = false;
  const lg = c.log[date];
  const nx = nextType(c, date, !!sq);
  if (lg) { t = lg.t; w = lg.w; fixed = true; }
  else {
    const pk = c.pick && c.pick.date === date && (c.pick.t !== 'S' || sq) ? c.pick : null;
    t = pk ? pk.t : nx.t;
    if (t === 'S') w = sq.w;
    else w = pk && pk.w != null && pk.t === t ? pk.w : weightOf(c.top, t);   // 一度済みにした日は、その日の重さのまま
  }
  const wi = weekInfo(c, date, t);
  const rest = !lg && t === 'H' && nx.rest ? nx.rest : 0;   // 軽い日を飛ばした日（休んだ日数）
  if (t === 'S') {
    const s = lg && lg.s ? lg.s : (wi.deload ? Math.ceil(SQ_S / 2) : SQ_S);
    return { t, w, r: SQ_R, min: SQ_MIN, s, label: LEG.label, how: LEG.how, fixed, deload: wi.deload, nb: nx.nb,
      exId: lg ? (lg.ex ?? sq?.ex.id ?? null) : sq.ex.id, wi };
  }
  const ty = TYPES[t];
  const s = lg && lg.s ? lg.s : (wi.deload ? Math.ceil(ty.s / 2) : ty.s);
  return { t, w, r: ty.r, min: ty.min, s, label: ty.label, how: ty.how, fixed, deload: wi.deload, nb: nx.nb, rest, wi };
}

// その日の種類を、実際にやった種目で決め直す（手で種類を選んだ日・済みの日はそのまま）
//   脚の日の予定なのにベンチだけ記録した → ベンチの次の種類の日（脚の日は飛ばした）
//   ベンチの予定なのにスクワットだけ記録した → 脚の日
function decide(c, date, rows, ex, sq) {
  const it = sessionFor(c, date, sq);
  if (it.fixed || (c.pick && c.pick.date === date && !c.pick.auto)) return it;   // auto＝済みを外したときに自動で覚えた分（手で選んだのではない）
  const has = id => rows.some(w => w.exerciseId === id && w.sets.length);
  if (it.t === 'S' && has(ex.id) && !has(sq.ex.id)) return sessionFor({ ...c, pick: { date, t: it.nb } }, date, sq);
  if (it.t !== 'S' && sq && !has(ex.id) && has(sq.ex.id)) return sessionFor({ ...c, pick: { date, t: 'S' } }, date, sq);
  return it;
}
const idOf = (it, ex) => it.t === 'S' ? it.exId : ex.id;
const logOf = it => it.t === 'S' ? { t: 'S', w: it.w, s: it.s, ex: it.exId } : { t: it.t, w: it.w, s: it.s };

// その日の記録のうち、重さ以上・最低回数以上のセット（重さが決まっていないときは回数だけ見る）
function goodSets(rows, exId, it) {
  return rows.filter(w => w.exerciseId === exId).flatMap(w => w.sets)
    .filter(s => (it.w == null ? (s.weight || 0) > 0 : (s.weight || 0) >= it.w - 0.01) && (s.reps || 0) >= it.min);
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
async function syncPast(c, ex, sqEx, today) {
  const since = c.start && c.start > addDays(today, -60) ? c.start : addDays(today, -60);
  const byDate = {};
  const sqAll = sqEx ? await db.byIndex('workouts', 'exerciseId', sqEx.id) : [];
  for (const w of [...await db.byIndex('workouts', 'exerciseId', ex.id), ...sqAll]) {
    if (w.date >= since && w.date < today) (byDate[w.date] ||= []).push(w);
  }
  let changed = false;
  const dates = new Set([...Object.keys(byDate), ...Object.keys(c.log).filter(d => d >= since && d < today)]);
  for (const d of [...dates].sort()) {
    const lg = c.log[d], rows = byDate[d] || [];
    // 脚の日の済みは、スクワットをオフにした・種目を替えたあとも残す（その種目の記録はここで読んでいないため）
    if (lg && lg.t === 'S' && (!sqEx || lg.ex !== sqEx.id)) continue;
    const sq = sqEx ? { ex: sqEx, w: liftFrom(sqAll, d, SQ_STEP, SQ_R, SQ_S).w } : null;
    const it = decide(c, d, rows, ex, sq);
    const id = idOf(it, ex);
    const n = id == null ? 0 : goodSets(rows, id, it).length;
    if (n >= it.s && !lg) { c.log[d] = logOf(it); changed = true; }
    else if (n < it.s && lg) { delete c.log[d]; changed = true; }
  }
  return changed;
}

// 足すものの設定（古い保存データでも初期値で埋める）
function accConf(c) {
  const a = c.acc || {};
  return { H: { ...ACC_DEF.H, ...a.H }, M: { ...ACC_DEF.M, ...a.M }, L: { ...ACC_DEF.L, ...a.L }, TX: { ...ACC_DEF.TX, ...a.TX },
    SQ: { ...ACC_DEF.SQ, ...a.SQ }, DL: { ...ACC_DEF.DL, ...a.DL }, R1: { ...ACC_DEF.R1, ...a.R1 }, R2: { ...ACC_DEF.R2, ...a.R2 } };
}
// スクワット（バーベル）を探す：ブルガリアン・シシー・ハックなどの別種目は拾わない
function findSqEx(list, exId) {
  if (exId === -1) return null;
  return list.find(x => x.id === exId)
    || list.find(x => x.name === 'スクワット')
    || list.find(x => x.name.includes('スクワット') && !/ブルガリアン|シシー|ハック|フロント|ジャンプ|スプリット|ゴブレット|マシン|スミス/.test(x.name))
    || null;
}
// デッドリフトを探す：ルーマニアン・スティフレッグなどは拾わない
function findDlEx(list, exId) {
  if (exId === -1) return null;
  return list.find(x => x.id === exId)
    || list.find(x => x.name === 'デッドリフト')
    || list.find(x => x.name.includes('デッドリフト') && !/ルーマニアン|スティフ|ダンベル|ワンレッグ|片足/.test(x.name))
    || null;
}
// 脚の日・デッドリフトを出すときの種目（オフ・見つからないときは null）
async function bigLifts(c, list) {
  const a = accConf(c);
  list ||= await db.all('exercises');
  return { sqEx: a.SQ.on ? findSqEx(list, a.SQ.exId) : null, dlEx: a.DL.on ? findDlEx(list, a.DL.exId) : null };
}
// AIトレーナーのメニューから外す種目（ベンチ・スクワット・デッドリフト）
export async function programExIds() {
  const c = await getConf();
  if (!c.on) return [];
  const { ex, list } = await resolveEx(c);
  const { sqEx, dlEx } = await bigLifts(c, list);
  const a = accConf(c), rows = ROWS.map(R => a[R.k].on ? R.find(list, a[R.k].exId) : null);
  return [ex, sqEx, dlEx, ...rows].filter(Boolean).map(x => x.id);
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
async function accWeight(exId, today, step = DB_STEP, top = ACC_TOP, nSets = ACC_S) {
  return liftFrom(await db.byIndex('workouts', 'exerciseId', exId), today, step, top, nSets);
}
// 上の計算の本体（記録の一覧から）。top 回以上が nSets セットそろっていたら +step
function liftFrom(all, today, step, top, nSets) {
  const ws = all.filter(w => w.date < today);
  if (!ws.length) return { w: null };
  const last = ws.map(w => w.date).sort().pop();
  const sets = ws.filter(w => w.date === last).flatMap(w => w.sets).filter(x => x.weight > 0);
  if (!sets.length) return { w: null };
  const mx = Math.max(...sets.map(x => x.weight));
  const up = sets.filter(x => x.weight >= mx - 0.01 && (x.reps || 0) >= top).length >= nSets;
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

// この後に足すもの（「やれたら」の扱い＝本体の済み・回の順番には影響させない）
// rows＝その日の記録（予定の日は空）。戻り値＝[{ ex, name, w, r, s, n, txt, note }]
async function accRowsFor(c, it, ex, exList, dlEx, date, rows) {
  const isLeg = it.t === 'S';
  const acc = isLeg ? { on: false } : accConf(c)[it.t], accRows = [];
  const setsOf = id => rows.filter(w => w.exerciseId === id).flatMap(w => w.sets);
  // デッドリフト（中の日・ベンチのすぐあと）
  if (it.t === 'M' && dlEx) {
    const dw = await accWeight(dlEx.id, date, DL_STEP, DL_R, DL_S), ds = it.deload ? Math.ceil(DL_S / 2) : DL_S;
    const dn = setsOf(dlEx.id).filter(x => (dw.w == null ? (x.weight || 0) > 0 : (x.weight || 0) >= dw.w - 0.01) && (x.reps || 0) >= DL_MIN).length;
    accRows.push({ ex: dlEx, name: dlEx.name, w: dw.w, r: DL_R, s: ds, n: dn,
      txt: (dw.w == null ? '重さは自分で' : fmt(dw.w, 1) + 'kg') + ' × ' + DL_MIN + '〜' + DL_R + '回 × ' + ds + 'セット',
      note: dw.up ? '前回 ' + fmt(dw.prev, 1) + 'kg で' + DL_R + '回×' + DL_S + 'そろった → +' + DL_STEP + 'kg'
        : (it.deload ? KEEP : DL_S + 'セットとも' + DL_R + '回できたら +' + DL_STEP + 'kg') });
  }
  // 背中（中の日・デッドリフトのあと）：ワンハンドロー → ローロー
  if (it.t === 'M') for (const R of ROWS) {
    const rc = accConf(c)[R.k];
    const rx = rc.on ? R.find(exList, rc.exId) : null;
    if (!rx) continue;
    const rw = await accWeight(rx.id, date, R.step), rs = it.deload ? Math.ceil(ACC_S / 2) : ACC_S;
    const up = R.step ? '+' + R.step + 'kg' : '1段重く';
    const rn = setsOf(rx.id).filter(x => (rw.w == null ? (x.weight || 0) > 0 : (x.weight || 0) >= rw.w - 0.01) && (x.reps || 0) >= ACC_R).length;
    accRows.push({ ex: rx, name: rx.name, w: rw.w, r: ACC_R, s: rs, n: rn,
      txt: (rw.w == null ? '重さは自分で' : rw.up && !R.step ? '前回より1段重く' : fmt(rw.w, 1) + 'kg') + ' × ' + ACC_R + '回 × ' + rs + 'セット',
      note: rw.up ? '前回 ' + fmt(rw.prev, 1) + 'kg で' + ACC_TOP + '回×' + ACC_S + 'そろった → ' + up
        : (it.deload ? KEEP : ACC_S + 'セットとも' + ACC_TOP + '回できたら ' + up) });
  }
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
          : (it.deload ? KEEP : ACC_S + 'セットとも' + ACC_TOP + '回できたら +' + DB_STEP + 'kg') });
    }
  }
  // 三頭筋（中の日＝3セット／重い日＝設定でオンなら軽めに2セット／軽い日は出さない）
  const tx = accConf(c).TX;
  if (!isLeg && tx[it.t] && it.t !== 'L') {
    const tex = findTxEx(await db.all('exercises'), tx.exId);
    if (tex) {
      const base = it.t === 'H' ? TX_S_H : TX_S, ts = it.deload ? Math.ceil(base / 2) : base;
      const tw = await accWeight(tex.id, date, TX_STEP);
      const tn = setsOf(tex.id).filter(x => (tw.w == null || (x.weight || 0) >= tw.w - 0.01) && (x.reps || 0) >= ACC_R).length;
      accRows.push({ ex: tex, name: tex.name, w: tw.w, r: ACC_R, s: ts, n: tn,
        txt: (tw.w == null ? '重さは自分で' : fmt(tw.w, 1) + 'kg') + ' × ' + ACC_R + '回 × ' + ts + 'セット',
        note: (it.t === 'H' ? '重い日は2セットだけ・' : '') + (tw.up ? '前回 ' + fmt(tw.prev, 1) + 'kg で' + ACC_TOP + '回×' + TX_S + 'そろった → +' + TX_STEP + 'kg'
          : (it.deload ? KEEP : TX_S + 'セットとも' + ACC_TOP + '回できたら +' + TX_STEP + 'kg')) });
    }
  }
  return accRows;
}
// 足すものの一覧の HTML（plan＝予定の日：記録ボタンと済みの数は出さない）
function accHtmlOf(accRows, plan) {
  return accRows.length ? `<div class="wave-acc"><div class="wave-acc-h">この後に足す</div>${accRows.map((a, k) => {
    const ok = a.n >= a.s;
    return `<div class="wave-acc-row"><div class="wave-acc-txt"><b>${esc(a.name)}</b><span>${a.txt}</span>
      <small>${plan ? '' : (ok ? '<span class="smo-fin">✓ 済み</span>' : `${Math.min(a.n, a.s)} / ${a.s} セット`) + '・'}${esc(a.note)}</small></div>
      ${ok || plan ? '' : `<button class="btn-ghost wave-acc-rec" data-acc="${k}">記録</button>`}</div>`;
  }).join('')}</div>` : '';
}

// ============================================================
// トレ画面のカード（今日・設定オンのときだけ）
// onRecord(ex, existing, proposal)＝train.js のセット入力シートを開く関数
// ============================================================
export async function mountCard(el, date, rows, onRecord) {
  const c = await getConf();
  if (!c.on || date < todayStr()) { el.innerHTML = ''; return; }
  if (date > todayStr()) return mountPlan(el, c, date);
  const { ex } = await resolveEx(c);
  if (!ex) {
    el.innerHTML = `<div class="card smo-card"><span class="smo-badge">重・中・軽</span>
      <div class="hint">種目が見つかりません。設定→ベンチのプログラム で種目を選んでください。</div></div>`;
    return;
  }
  let dirty = false;
  if (c.exId !== ex.id) { c.exId = ex.id; dirty = true; }
  if (!c.start) { c.start = date; dirty = true; }
  const exList = await db.all('exercises');
  const { sqEx, dlEx } = await bigLifts(c, exList);
  if (await syncPast(c, ex, sqEx, date)) dirty = true;
  const sqW = sqEx ? await accWeight(sqEx.id, date, SQ_STEP, SQ_R, SQ_S) : null;
  const sq = sqEx ? { ex: sqEx, w: sqW.w } : null;

  // 記録の数に合わせて、その日の「済み」を自動で付け外しする
  let it = decide(c, date, rows, ex, sq);
  const mainId = idOf(it, ex);
  let good = mainId == null ? [] : goodSets(rows, mainId, it), n = good.length;
  if (n >= it.s && !c.log[date]) { c.log[date] = logOf(it); dirty = true; }
  else if (n < it.s && c.log[date]) {
    // 外すときは、その日の種類と重さを覚えておく（重さを上げた後にセットを消しても、今日の重さは変わらない）
    const lg = c.log[date]; c.pick = { date, t: lg.t, w: lg.w, auto: true };
    delete c.log[date]; dirty = true;
  }
  if (dirty) await saveConf(c);
  it = decide(c, date, rows, ex, sq);
  // 付け外しで種類が変わったときは、数え直す（スクワットの本数がベンチの欄に出ないように）
  { const id2 = idOf(it, ex); good = id2 == null ? [] : goodSets(rows, id2, it); n = good.length; }
  const isLeg = it.t === 'S';
  const mainEx = isLeg ? (exList.find(x => x.id === it.exId) || sqEx) : ex;
  if (isLeg && !mainEx) { el.innerHTML = ''; return; }   // 脚の日の種目が消された
  const fin = n >= it.s, shown = Math.min(n, it.s);
  const wi = it.wi;

  const accRows = await accRowsFor(c, it, ex, exList, dlEx, date, rows);
  const accHtml = accHtmlOf(accRows, false);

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
    const nt = nextType(c, addDays(date, 1), !!sq).t;
    nextLine = nt === 'S'
      ? `<div class="smo-sub">次回：${LEG.label}（${esc(sqEx.name)}・ベンチは休み）</div>`
      : `<div class="smo-sub">次回：${TYPES[nt].label} ${fmt(weightOf(c.top, nt), 1)}kg × ${TYPES[nt].r}回</div>`;
  }

  // 今日の種類を変えるボタン（まだ記録し終えていない日だけ）
  const kinds = sq ? [...ORDER, 'S'] : ORDER;
  const switcher = it.fixed ? '' : `<div class="wave-switch"><span>今日の種類</span>${segmented('wave-t',
    kinds.map(t => ({ v: t, label: labelOf(t).replace('くらいの', 'の') })), it.t)}</div>`;

  // 最近の回（新しい順に6回）
  const recent = Object.keys(c.log).sort().reverse().slice(0, 6);
  const hist = recent.length ? `<details class="smo-list"${histOpen ? ' open' : ''}><summary>最近の回</summary>
      <div class="wave-hist">${recent.map(d => `<div><span>${d.slice(5).replace('-', '/')}</span><span>${labelOf(c.log[d].t)}</span><b>${c.log[d].w == null ? '—' : fmt(c.log[d].w, 1) + 'kg'}</b></div>`).join('')}</div>
    </details>` : '';

  const weekTxt = weekText(c, wi);
  // 脚の日：重さの決め方の一言（前回の重さを引き継ぎ、8回×3そろったら +5kg）
  const legNote = !isLeg ? '' : it.fixed ? '' : sqW && sqW.up
    ? `前回 ${fmt(sqW.prev, 1)}kg で${SQ_R}回×${SQ_S}そろった → +${SQ_STEP}kg`
    : it.deload ? KEEP : `${SQ_S}セットとも${SQ_R}回できたら +${SQ_STEP}kg`;
  const mainTxt = isLeg
    ? `${it.w == null ? '重さは自分で' : fmt(it.w, 1) + 'kg'} × ${it.min}〜${it.r}回 × ${it.s}セット`
    : `${fmt(it.w, 1)}kg × ${it.r}回 × ${it.s}セット`;
  el.innerHTML = `<div class="card smo-card wave-card">
    <div class="smo-head"><span class="smo-badge">${isLeg ? LEG.label + '（ベンチは休み）' : 'ベンチ ' + it.label}${it.deload ? '・軽い週' : ''}</span>
      <span class="smo-ex">${esc(mainEx.name)}</span></div>
    <div class="smo-main">${mainTxt}</div>
    <div class="smo-sub wave-how">${esc(it.how)}${legNote ? '・' + esc(legNote) : ''}</div>
    ${it.rest ? `<div class="smo-sub wave-skip">前回から${it.rest}日休んだので、軽い日は飛ばして重い日にしました</div>` : ''}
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
    const set = { weight: it.w ?? '', reps: it.r, rpe: '' };
    const existing = rows.filter(w => w.exerciseId === mainEx.id).sort((a, b) => (b.ts || 0) - (a.ts || 0))[0];
    if (existing) onRecord(mainEx, { ...existing, sets: [...existing.sets, set] }, null);
    else onRecord(mainEx, null, [set]);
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
// 明日以降の日：予定のカード（見るだけ・記録は当日のカードから）
// 今日の分をやって、そのあと1日1回ずつ進めた場合の回を出す（回の順番で決めるので、休めば後ろへずれる）。
// 記録・設定は書き換えない（今日のカードが保存する）。
// ============================================================
async function mountPlan(el, c, date) {
  const today = todayStr();
  const { ex } = await resolveEx(c);
  if (!ex) { el.innerHTML = ''; return; }
  if (!c.start) c.start = today;
  const exList = await db.all('exercises');
  const { sqEx, dlEx } = await bigLifts(c, exList);
  await syncPast(c, ex, sqEx, today);
  const sqW = sqEx ? await accWeight(sqEx.id, date, SQ_STEP, SQ_R, SQ_S) : null;
  const sq = sqEx ? { ex: sqEx, w: sqW.w } : null;
  // 今日〜前の日まで、まだ済みでない日は「その日の回をやった」ことにして進める（メモリの上だけ）
  const todayRows = await db.byDate('workouts', today);
  let n = 0;
  for (let d = today; d < date; d = addDays(d, 1), n++) {
    if (!c.log[d]) c.log[d] = logOf(d === today ? decide(c, d, todayRows, ex, sq) : sessionFor(c, d, sq));
  }
  const it = sessionFor(c, date, sq);
  const isLeg = it.t === 'S';
  const mainEx = isLeg ? (exList.find(x => x.id === it.exId) || sqEx) : ex;
  if (!mainEx) { el.innerHTML = ''; return; }
  const wi = it.wi;
  const accHtml = accHtmlOf(await accRowsFor(c, it, ex, exList, dlEx, date, []), true);
  const legNote = !isLeg ? '' : sqW && sqW.up
    ? `前回 ${fmt(sqW.prev, 1)}kg で${SQ_R}回×${SQ_S}そろった → +${SQ_STEP}kg`
    : it.deload ? KEEP : `${SQ_S}セットとも${SQ_R}回できたら +${SQ_STEP}kg`;
  const mainTxt = isLeg
    ? `${it.w == null ? '重さは自分で' : fmt(it.w, 1) + 'kg'} × ${it.min}〜${it.r}回 × ${it.s}セット`
    : `${fmt(it.w, 1)}kg × ${it.r}回 × ${it.s}セット`;
  const weekTxt = weekText(c, wi);
  el.innerHTML = `<div class="card smo-card wave-card wave-plan">
    <div class="smo-head"><span class="smo-badge">予定・${isLeg ? LEG.label + '（ベンチは休み）' : 'ベンチ ' + it.label}${it.deload ? '・軽い週' : ''}</span>
      <span class="smo-ex">${esc(mainEx.name)}</span></div>
    <div class="smo-main">${mainTxt}</div>
    <div class="smo-sub wave-how">${esc(it.how)}${legNote ? '・' + esc(legNote) : ''}</div>
    ${it.rest ? `<div class="smo-sub wave-skip">前回から${it.rest}日休んだので、軽い日は飛ばして重い日にしました</div>` : ''}
    <div class="smo-sub">${n === 1 ? '今日の次の回' : n + '回先'}・${weekTxt}</div>
    ${accHtml}
    <div class="hint">今日の分をやって、そのあと1日1回ずつ進めた場合の予定です（休むと後ろへずれます）。重さは今の記録から出しているので、当日に変わることがあります。記録は当日のカードから。</div>
  </div>`;
}

// ============================================================
// 設定画面の欄（状態の表示＋設定シートを開くボタン）
// ============================================================
export async function mountSettings(el) {
  const c = await getConf();
  const { ex, list } = await resolveEx(c);
  const today = todayStr();
  const { sqEx } = await bigLifts(c, list);
  const it = c.on ? sessionFor(c, today, sqEx ? { ex: sqEx, w: null } : null) : null;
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
  const dl = a.DL.on && findDlEx(list, a.DL.exId), sq = a.SQ.on && findSqEx(list, a.SQ.exId);
  if (dl) parts.push('中の日 ' + esc(dl.name));
  for (const R of ROWS) { const x = a[R.k].on && R.find(list, a[R.k].exId); if (x) parts.push('中の日 ' + esc(x.name)); }
  if (sq) parts.push('重い日の次に脚の日（' + esc(sq.name) + '）');
  return `<div class="smo-sub">足すもの：${parts.length ? parts.join('・') : 'なし'}</div>`;
}

async function openSetup() {
  const c = await getConf();
  const { ex, list } = await resolveEx(c);
  const exId = ex?.id ?? null;
  const body = openSheet('重・中・軽（週3回）の設定', `
    <div class="wave-setup">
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
    <label style="margin-top:12px">軽い週（セット半分）を入れる間隔${segmented('wave-dl', [4, 5, 6].map(n => ({ v: String(n), label: `重い日${n}回ごと` })), String(c.deload))}</label>
    <p class="hint">週の数ではなく、やった重い日の回数で数えます（行く回数が少ない時期は遅め、多い時期は早めに来ます）。</p>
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
      ${(() => { const a = accConf(c), sx = findSqEx(list, a.SQ.exId), dx = findDlEx(list, a.DL.exId);
        const opts = x => `<option value="-1"${x ? '' : ' selected'}>（選ばない）</option>${list.map(e => `<option value="${e.id}"${x && e.id === x.id ? ' selected' : ''}>${esc(e.name)}</option>`).join('')}`;
        return `
      <div class="wave-acc-h" style="margin-top:10px">脚・背中（スクワット・デッドリフト）</div>
      <label class="check-line"><input type="checkbox" id="wave-sq"${a.SQ.on ? ' checked' : ''}>重い日の次に「脚の日」（ベンチは休み）：</label>
      <select id="wave-sq-ex">${opts(sx)}</select>
      <label class="check-line"><input type="checkbox" id="wave-dead"${a.DL.on ? ' checked' : ''}>中の日のベンチのあとに：</label>
      <select id="wave-dead-ex">${opts(dx)}</select>
      ${ROWS.map(R => `<label class="check-line"><input type="checkbox" id="wave-${R.k}"${a[R.k].on ? ' checked' : ''}>中の日のデッドリフトのあとに：</label>
      <select id="wave-${R.k}-ex">${opts(R.find(list, a[R.k].exId))}</select>`).join('')}`; })()}
      <p class="hint">並びは 重い日 → 脚の日 → 中の日（＋デッドリフト・ワンハンドロー・ローロー）→ 軽い日。重い日の前の日に脚・背中を重くしないためです。スクワット＝前回の重さ × 6〜8回 × 3セット（3セットとも8回で次から +5kg）。デッドリフト＝前回の重さ × 5〜7回 × 3セット（3セットとも7回で次から +5kg）。ワンハンドロー・ローロー＝前回の重さ × 10回 × 3セット（3セットとも12回で次から ワンハンドロー +2.5kg／ローローは1段重く）。脚の日はベンチの順番に数えないので、飛ばしてベンチをしても並びはずれません。</p>
    </div>
    <div class="smo-preview" id="wave-prev"></div>
    <button class="btn btn-big" id="wave-save">保存する</button>
    <button class="btn-ghost" id="wave-restart">軽い週の数え直し（ここから数える）</button>
    <p class="hint">重→（脚の日）→中→軽の順に、記録した回の順番で進みます（休んでもずれません）。前回から2日以上休んだ日は、軽い日を飛ばして重い日になります（軽い日は疲れを抜くための日なので）。その日のセットを重さ以上・回数以上で記録し終えると自動で「済み」になります。重い日に5回×5セットが余力を残してそろったら、カードに「重さを上げる」ボタンが出ます。スモロフJr.と同時には使えません（こちらをオンにするとスモロフJr.はオフになります）。</p>
    </div>`);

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
        M: body.querySelector('#wave-tx-M').checked, H: body.querySelector('#wave-tx-H').checked },
      SQ: { on: body.querySelector('#wave-sq').checked, exId: +body.querySelector('#wave-sq-ex').value || null },
      DL: { on: body.querySelector('#wave-dead').checked, exId: +body.querySelector('#wave-dead-ex').value || null } };
    for (const R of ROWS) cc.acc[R.k] = { on: body.querySelector('#wave-' + R.k).checked, exId: +body.querySelector('#wave-' + R.k + '-ex').value || null };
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
    await store(cc, '軽い週までの数を、今日から数え直します');
  };
}
