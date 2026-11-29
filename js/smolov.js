// ============================================================
// smolov.js — スモロフJr.（ベンチプレスの3週間・週4回プログラム）
// 4つのメニュー（6回×6・5回×7・4回×8・3回×10セット）を3週間回す。
// 1週目＝いまの最大の重さ（1RM＝1回だけ挙がる重さ）の 70・75・80・85%（2.5kg刻みに丸め）、
// 2週目＝＋上げ幅、3週目＝＋上げ幅×2。
// 設定は settings ストアの 'smolov' キー（＝ドライブ同期・バックアップの対象）。
// done＝通し番号（0〜11）→ 済ませた日付（'YYYY-MM-DD'）または '手動'（一覧のマスで手で付けた印）
// ============================================================
import * as db from './db.js';
import { e1rm } from './calc.js';
import { esc, fmt, openSheet, closeSheet, toast, segmented, segValue, todayStr, addDays } from './ui.js';
import { refresh } from './app.js';

export const MENU = [
  { r: 6, s: 6, p: 0.70 },
  { r: 5, s: 7, p: 0.75 },
  { r: 4, s: 8, p: 0.80 },
  { r: 3, s: 10, p: 0.85 },
];
const DEF = { on: false, exId: null, max: 80, inc: 2.5, done: {} };
let listOpen = false;                             // 一覧を開いているか（アプリを開いている間だけ覚える）
const r25 = x => Math.round(x / 2.5) * 2.5;      // 2.5kg刻みに丸める（プレートの組み合わせに合わせる）

export async function getConf() {
  const c = { ...DEF, ...(await db.getSetting('smolov', {})) };
  c.done = { ...(c.done || {}) };
  return c;
}
const saveConf = c => db.setSetting('smolov', c);

// 通し番号 i（0〜11）のメニュー：週＝floor(i/4)、何日目＝i%4
export function item(c, i) {
  const wk = Math.floor(i / 4), m = MENU[i % 4];
  return { i, wk, day: i % 4, r: m.r, s: m.s, w: r25(c.max * m.p) + c.inc * wk };
}

// 今日のメニュー：今日済ませたものがあればそれ、なければ最初の未済み（全部済みなら null）
function current(c, today) {
  for (let i = 0; i < 12; i++) if (c.done[i] === today) return item(c, i);
  for (let i = 0; i < 12; i++) if (!c.done[i]) return item(c, i);
  return null;
}

// その日の記録のうち、メニューの重さ以上・回数以上のセット数
function countSets(rows, c, it) {
  return rows.filter(w => w.exerciseId === c.exId)
    .flatMap(w => w.sets)
    .filter(s => (s.weight || 0) >= it.w - 0.01 && (s.reps || 0) >= it.r).length;
}

// 種目の決定：未設定ならベンチプレスを名前で探す
async function resolveEx(c) {
  const list = await db.all('exercises');
  let ex = list.find(x => x.id === c.exId);
  if (!ex) ex = list.find(x => x.name === 'ベンチプレス') || list.find(x => x.name.includes('ベンチ'));
  return { ex, list };
}

// 記録から最大の重さを推定（直近90日の推定1RMの最高。6回以下のセットを優先＝高回数換算の過大を避ける）
async function estimateMax(exId) {
  if (exId == null) return null;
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
    el.innerHTML = `<div class="card smo-card"><span class="smo-badge">スモロフJr.</span>
      <div class="hint">種目が見つかりません。設定→スモロフJr. で種目を選んでください。</div></div>`;
    return;
  }
  if (c.exId !== ex.id) { c.exId = ex.id; await saveConf(c); }

  const it = current(c, date);
  // 記録の数に合わせて「済み」を自動で付け外しする（セットを消したら戻る）
  if (it) {
    const n = countSets(rows, c, it);
    if (n >= it.s && !c.done[it.i]) { c.done[it.i] = date; await saveConf(c); }
    else if (n < it.s && c.done[it.i] === date) { delete c.done[it.i]; await saveConf(c); }
  }

  let top;
  if (!it) {
    top = `<div class="smo-head"><span class="smo-badge">スモロフJr.</span></div>
      <div class="smo-main smo-fin">3週間すべて完了 🎉</div>
      <div class="smo-sub">1週間ほど軽めにしてから最大の重さを測り直し、設定で「最初からやり直す」を押すと次の回を始められます。</div>`;
  } else {
    const n = Math.min(countSets(rows, c, it), it.s), fin = n >= it.s;
    top = `<div class="smo-head"><span class="smo-badge">スモロフJr. ${it.wk + 1}週目・${it.day + 1}日目</span>
        <span class="smo-ex">${esc(ex.name)}</span></div>
      <div class="smo-main">${fmt(it.w, 1)}kg × ${it.r}回 × ${it.s}セット</div>
      <div class="smo-bars">${Array.from({ length: it.s }, (_, k) => `<span class="${k < n ? 'on' : ''}"></span>`).join('')}</div>
      <div class="smo-sub">${fin ? '<span class="smo-fin">✓ 今日の分は完了</span>' : `${n} / ${it.s} セット済み`}</div>
      ${fin ? '' : '<button class="btn btn-big" id="smo-rec">記録する</button>'}`;
  }

  // 一覧：左の列＝レップ（回数×セット）、上の段＝週
  const cur = it ? it.i : -1;
  const open = listOpen ? ' open' : '';   // 画面を描き直しても開け閉めの状態を保つ
  el.innerHTML = `<div class="card smo-card">${top}
    <details class="smo-list"${open}><summary>一覧（3週間）</summary>
      <table class="smo-tbl">
        <tr><th class="smo-rep-h">レップ</th><th>1週</th><th>2週</th><th>3週</th></tr>
        ${MENU.map((m, day) => `<tr><td class="smo-rep"><b>${m.r}回</b><small>×${m.s}セット</small></td>${
          [0, 1, 2].map(wk => {
            const x = item(c, wk * 4 + day), dn = !!c.done[x.i], now = x.i === cur && !dn;
            return `<td><button class="smo-cell${dn ? ' done' : ''}${now ? ' now' : ''}" data-smo-i="${x.i}">${fmt(x.w, 1)}<span class="mk">${dn ? '✓ 済み' : now ? '今日' : '&nbsp;'}</span></button></td>`;
          }).join('')}</tr>`).join('')}
      </table>
      <div class="hint">最大 ${fmt(c.max, 1)}kg で計算・週ごとに＋${fmt(c.inc, 1)}kg。マスを押すと「済み」を付け外しできます。</div>
    </details></div>`;

  el.querySelector('details').addEventListener('toggle', e => { listOpen = e.target.open; });
  // 記録する：今日の記録があればその続き（次のセットを1行足して開く）、なければ1セット目を入れて開く
  const rec = el.querySelector('#smo-rec');
  if (rec) rec.onclick = () => {
    const set = { weight: it.w, reps: it.r, rpe: '' };
    const existing = rows.filter(w => w.exerciseId === ex.id).sort((a, b) => (b.ts || 0) - (a.ts || 0))[0];
    if (existing) onRecord(ex, { ...existing, sets: [...existing.sets, set] }, null);
    else onRecord(ex, null, [set]);
  };
  el.querySelectorAll('[data-smo-i]').forEach(b => b.onclick = async () => {
    const i = +b.dataset.smoI, cc = await getConf();
    if (cc.done[i]) { delete cc.done[i]; toast('「済み」を外しました'); }
    else { cc.done[i] = '手動'; toast('「済み」にしました'); }
    await saveConf(cc);
    refresh();
  });
}

// ============================================================
// 設定画面の欄（状態の表示＋設定シートを開くボタン）
// ============================================================
export async function mountSettings(el) {
  const c = await getConf();
  const { ex } = await resolveEx(c);
  const doneN = Object.keys(c.done).length;
  el.innerHTML = `<div class="card prog-card">
    <div class="card-head"><span>スモロフJr.（3週間）</span><b class="${c.on ? 'prog-on' : ''}">${c.on ? `トレ画面に表示中・${doneN} / 12 回済み` : 'オフ'}</b></div>
    <div class="smo-sub">${ex ? esc(ex.name) : '種目未設定'}・最大 ${fmt(c.max, 1)}kg・週ごとに＋${fmt(c.inc, 1)}kg</div>
    <button class="btn-ghost" id="smo-open">設定する</button>
  </div>`;
  el.querySelector('#smo-open').onclick = openSetup;
}

async function openSetup() {
  const c = await getConf();
  const { ex, list } = await resolveEx(c);
  const exId = ex?.id ?? null;
  const est = await estimateMax(exId);
  const body = openSheet('スモロフJr. の設定', `
    <label class="check-line"><input type="checkbox" id="smo-on"${c.on ? ' checked' : ''}>トレ画面に今日のメニューを出す</label>
    <label style="margin-top:12px">種目<select id="smo-ex">${list.map(x =>
      `<option value="${x.id}"${x.id === exId ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
    <label>いまの最大の重さ（kg・1回だけ挙がる重さ）
      <div class="amount-row">
        <button class="step-btn" data-smo-step="-2.5">−2.5</button>
        <input id="smo-max" type="number" inputmode="decimal" step="0.5" value="${c.max}">
        <button class="step-btn" data-smo-step="2.5">＋2.5</button>
      </div>
    </label>
    <div class="hint" id="smo-est"></div>
    <label style="margin-top:12px">週ごとに上げる幅${segmented('smo-inc', [{ v: '2.5', label: '2.5kg' }, { v: '5', label: '5kg' }], String(c.inc))}</label>
    <div class="smo-preview" id="smo-prev"></div>
    <button class="btn btn-big" id="smo-save">保存する</button>
    <button class="btn-danger" id="smo-reset">「済み」を全部消して最初からやり直す</button>
    <p class="hint">その日のセット数を、メニューの重さ以上・回数以上で記録し終えると自動で「済み」になり、次の日は次のメニューが出ます。週4回が目安です。記録そのものは消えません。</p>`);

  const maxEl = body.querySelector('#smo-max'), exEl = body.querySelector('#smo-ex');
  // 記録からの推定値（種目を変えたら取り直す）
  const showEst = async () => {
    const v = await estimateMax(+exEl.value);
    const e = body.querySelector('#smo-est');
    e.innerHTML = v ? `記録からの推定：約 ${fmt(v, 1)}kg（直近90日）<button class="chip" id="smo-use">この値を使う</button>` : '直近90日の記録から推定できる値はありません';
    const use = e.querySelector('#smo-use');
    if (use) use.onclick = () => { maxEl.value = Math.floor(v / 2.5) * 2.5; preview(); };
  };
  // 1週目の重さの早見（入力に合わせて変わる）
  const preview = () => {
    const m = parseFloat(maxEl.value) || 0, inc = +(segValue(body, 'smo-inc') || 2.5);
    const t = { max: m, inc };
    body.querySelector('#smo-prev').innerHTML = MENU.map((mm, d) =>
      `<span>${mm.r}回：${[0, 1, 2].map(wk => fmt(item(t, wk * 4 + d).w, 1)).join(' → ')}kg</span>`).join('');
  };
  body.querySelectorAll('[data-smo-step]').forEach(b => b.onclick = () => {
    maxEl.value = Math.max(2.5, (parseFloat(maxEl.value) || 0) + +b.dataset.smoStep); preview();
  });
  maxEl.addEventListener('input', preview);
  exEl.addEventListener('change', showEst);
  body.querySelector('[data-seg="smo-inc"]').addEventListener('click', () => setTimeout(preview, 0));
  showEst(); preview();

  body.querySelector('#smo-save').onclick = async () => {
    const max = parseFloat(maxEl.value);
    if (!(max > 0)) { toast('最大の重さを入力してください'); return; }
    const cc = await getConf();
    cc.on = body.querySelector('#smo-on').checked;
    cc.exId = +exEl.value || null;
    cc.max = max;
    cc.inc = +(segValue(body, 'smo-inc') || 2.5);
    await saveConf(cc);
    // 重・中・軽と同時には使わない（ベンチのメニューが2つ出るのを防ぐ）
    let msg = 'スモロフJr. の設定を保存しました';
    if (cc.on) {
      const wv = await db.getSetting('benchWave', {});
      if (wv && wv.on) { await db.setSetting('benchWave', { ...wv, on: false }); msg += '（重・中・軽はオフにしました）'; }
    }
    closeSheet(); toast(msg); refresh();
  };
  body.querySelector('#smo-reset').onclick = async () => {
    if (!confirm('「済み」の印を全部消して、1週目・1日目からやり直しますか？（記録そのものは消えません）')) return;
    const cc = await getConf(); cc.done = {}; await saveConf(cc);
    closeSheet(); toast('最初からやり直します'); refresh();
  };
}
