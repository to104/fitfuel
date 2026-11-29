// ============================================================
// app.js — アプリ本体
// 起動処理・タブ切り替え・初期データ投入・Service Worker登録
// ※更新時は APP_VER と sw.js の CACHE 名を両方上げること
// ============================================================
import * as db from './db.js';
import { todayStr, addDays, toast } from './ui.js';
import { initTimer } from './timer.js';
import * as home from './views/home.js';
import * as meals from './views/meals.js';
import * as train from './views/train.js';
import * as log from './views/log.js';
import * as settings from './views/settings.js';
import * as onboarding from './views/onboarding.js';
import * as coachView from './views/coach.js';
import * as chatView from './views/chat.js';
import { initSync } from './sync.js';

export const APP_VER = '1.50.0';

// 文字の大きさ（100〜140%）。画面（.view）と下から出るシート（.sheet）をまとめて同じ倍率で拡大する（CSSの --fz）。
// 端末ごとの設定＝localStorage に置く（スマホとPCで別々の大きさ・同期しない）。タブバーは拡大しない（5つが収まらなくなる）
export const FS_KEY = 'ff_fontScale';
export const fontScale = () => Math.min(140, Math.max(100, +localStorage.getItem(FS_KEY) || 100));
export function applyFontScale(pct) {
  if (pct === 100) document.documentElement.style.removeProperty('--fz');
  else document.documentElement.style.setProperty('--fz', String(pct / 100));
}
applyFontScale(fontScale());
// 大きさを変える（各画面の上の「あ− あ＋」と設定のスライドバーの共通）。表示中の％・スライドバーもそろえる
export function setFontScale(pct) {
  const v = Math.min(140, Math.max(100, pct));
  localStorage.setItem(FS_KEY, String(v));
  applyFontScale(v);
  document.querySelectorAll('.fz-val, #font-reset').forEach(e => { e.textContent = `${v}%`; });
  const sl = document.getElementById('font-scale');
  if (sl) sl.value = v;
  document.querySelectorAll('[data-fz]').forEach(b => { b.disabled = +b.dataset.fz < 0 ? v <= 100 : v >= 140; });
}
// 各画面の一番上の右端に「あ− 120% あ＋」（10%刻み・設定のスライドバーで5%刻みにした値も10%の区切りへ寄せる）
function mountFontCtl(root) {
  const v = fontScale();
  // トレ画面だけ左に「🎵」＝ミュージックアプリを開く（music:// はiPhoneのミュージック。曲の操作まではできない）
  const music = state.tab === 'train'
    ? '<a class="fz-btn music-btn" href="music://" aria-label="ミュージックを開く">🎵 ミュージック</a>' : '';
  root.insertAdjacentHTML('afterbegin', `<div class="fz-ctl">${music}
    <button class="fz-btn" data-fz="-10" aria-label="文字を小さく"${v <= 100 ? ' disabled' : ''}>あ−</button>
    <span class="fz-val">${v}%</span>
    <button class="fz-btn" data-fz="10" aria-label="文字を大きく"${v >= 140 ? ' disabled' : ''}>あ＋</button></div>`);
  root.querySelectorAll('.fz-ctl [data-fz]').forEach(b => b.onclick = () => {
    const cur = fontScale();
    setFontScale(+b.dataset.fz > 0 ? Math.floor(cur / 10) * 10 + 10 : Math.ceil(cur / 10) * 10 - 10);
  });
}

// アプリ全体で共有する状態（いま開いているタブ・日付など）
export const state = {
  tab: 'home',
  date: todayStr(),   // 食事・トレ画面が表示している日付
};

// coach（AIトレーナー）・chat（AIチャット相談）はタブバーに出さない画面。
// coachはトレ画面のカードから、chatはcoach画面のボタンから開く
const VIEWS = { home, meals, train, log, settings, coach: coachView, chat: chatView };

// タブを切り替える
export function setTab(tab) {
  state.tab = tab;
  window.scrollTo(0, 0);
  refresh();
}

// 表示中の日付を前後に動かす（n=+1で翌日、-1で前日）。矢印ボタンとスワイプで共用
export function changeDay(n) {
  state.date = addDays(state.date, n);
  const view = document.getElementById('view');
  view.classList.remove('slide-next', 'slide-prev');
  void view.offsetWidth;   // 連続で動かしてもアニメーションを再生し直すための再計算
  view.classList.add(n > 0 ? 'slide-next' : 'slide-prev');
  window.scrollTo(0, 0);
  refresh();
}

// 左右スワイプで日付を前後させる（ホーム・食事・トレ画面のみ）
// ※AIトレーナー画面では右スワイプ＝「トレ画面へ戻る」として使う
const SWIPE_TABS = ['home', 'meals', 'train'];

// ---- 日付またぎ対応 ----
// アプリを開きっぱなしにしていても（スマホのPWA・PCの常駐ウィンドウは何日も
// 生き続ける）、日付が変わったら表示を「今日」に戻す。
// これでトレ画面のAIトレーナーカードが前日の日付のまま消えず、翌日以降も
// タップすればその日のメニュー提案を受けられる。
// 設定・記録タブでは入力中の内容を消さないよう、画面の描き直しはしない
// （日付はタブを押したときに今日へ戻る）
const DATE_TABS = [...SWIPE_TABS, 'coach'];
let lastDay = todayStr();
function checkDayRollover() {
  const t = todayStr();
  if (t === lastDay) return;
  lastDay = t;
  state.date = t;
  if (DATE_TABS.includes(state.tab)) refresh();
}
// ---- 2本指のピンチで文字の大きさを変える（「あ− あ＋」と同じ値） ----
// 動かしている間は変えず、指を離したときに決める（動かしながら変えると押さえた場所を見失うため）。
// 指の幅が1.15倍以上で+10%（さらに0.3倍ごとに+10%）、0.87倍以下で−10%（さらに0.2倍ごとに−10%）。
// iPhone 自体の拡大（虫眼鏡のような拡大）は止める。1本指のスワイプ（日付の切り替え）は2本目が触れた時点で取り消される
function initPinchFont() {
  let d0 = 0, ratio = 1;
  const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  document.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) { d0 = dist(e.touches); ratio = 1; }
    else if (e.touches.length > 2) d0 = 0;   // 3本指は扱わない
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 2 || !d0) return;
    e.preventDefault();                        // 2本指の間はスクロール・本体の拡大をさせない
    ratio = dist(e.touches) / d0;
  }, { passive: false });
  const finish = () => {
    if (!d0) return;
    d0 = 0;
    const steps = ratio >= 1.15 ? Math.min(4, 1 + Math.floor((ratio - 1.15) / 0.3))
      : ratio <= 0.87 ? -Math.min(4, 1 + Math.floor((0.87 - ratio) / 0.2)) : 0;
    if (!steps) return;
    const cur = fontScale();
    const next = Math.min(140, Math.max(100, steps > 0 ? Math.floor(cur / 10) * 10 + 10 * steps : Math.ceil(cur / 10) * 10 + 10 * steps));
    if (next === cur) { toast(steps > 0 ? 'これ以上は大きくできません（140%）' : 'いちばん小さい大きさです（100%）', 1600); return; }
    setFontScale(next);
    toast(`文字 ${next}%`, 1400);
  };
  document.addEventListener('touchend', (e) => { if (e.touches.length < 2) finish(); }, { passive: true });
  document.addEventListener('touchcancel', () => { d0 = 0; }, { passive: true });
  // iPhone（Safari）の2本指の拡大を止める（user-scalable=no だけでは止まらないことがある）
  for (const ev of ['gesturestart', 'gesturechange']) document.addEventListener(ev, (e) => e.preventDefault());
}

function initSwipeNav() {
  const view = document.getElementById('view');
  let sx = 0, sy = 0, active = false;
  view.addEventListener('touchstart', (e) => {
    active = false;
    if (!SWIPE_TABS.includes(state.tab) && !['coach', 'chat'].includes(state.tab)) return;
    if (e.touches.length !== 1) return;
    // 初回設定（オンボーディング）中は無効
    if (document.querySelector('.tabbar').style.display === 'none') return;
    // スライダー・入力欄の上から始まった横操作は日付切り替えにしない
    if (e.target.closest('input, select, textarea')) return;
    sx = e.touches[0].clientX;
    sy = e.touches[0].clientY;
    active = true;
  }, { passive: true });
  view.addEventListener('touchend', (e) => {
    if (!active) return;
    active = false;
    const t = e.changedTouches[0];
    const dx = t.clientX - sx, dy = t.clientY - sy;
    // 横に56px以上、かつ縦の1.6倍以上動いたときだけ切り替える（縦スクロールと区別）
    if (Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
    // AIトレーナー画面: 右へスワイプでトレ画面へ、AIチャット画面: 右へスワイプでAIトレーナーへ戻る
    // （左スワイプは何もしない）
    if (state.tab === 'coach' || state.tab === 'chat') {
      if (dx > 0) {
        const back = state.tab === 'chat' ? 'coach' : 'train';
        view.classList.remove('slide-next', 'slide-prev');
        void view.offsetWidth;
        view.classList.add('slide-prev');
        setTab(back);
      }
      return;
    }
    changeDay(dx < 0 ? 1 : -1);   // 左へスワイプ=翌日 / 右へスワイプ=前日
  }, { passive: true });
}

// いま開いている画面を描き直す（データ変更後に呼ぶ）
export async function refresh() {
  // AIトレーナー・AIチャット画面はトレのタブを点灯したままにする（トレの一部という扱い）
  const tabOf = ['coach', 'chat'].includes(state.tab) ? 'train' : state.tab;
  document.querySelectorAll('.tabbar button').forEach(b =>
    b.classList.toggle('on', b.dataset.tab === tabOf));
  // トレ系画面だけオレンジの明るさ設定を反映し、他の画面では標準色に戻す
  await train.applyAccent(['train', 'coach', 'chat'].includes(state.tab));
  try {
    await VIEWS[state.tab].render(document.getElementById('view'));
    mountFontCtl(document.getElementById('view'));
  } catch (err) {
    console.error(err);
    document.getElementById('view').innerHTML =
      `<div class="card empty-card">画面の表示に失敗しました。<br>原因: ${err.message}<br>解決策: 再読み込みしてください。</div>`;
  }
}

// 初回起動時にトレ種目とサプリの定番を登録しておく
async function seed() {
  if (await db.getSetting('seeded')) return;
  const EX = [
    ['ベンチプレス', '胸'], ['ダンベルプレス', '胸'], ['スクワット', '脚'],
    ['レッグプレス', '脚'], ['デッドリフト', '背中'], ['ラットプルダウン', '背中'],
    ['懸垂', '背中'], ['ショルダープレス', '肩'], ['サイドレイズ', '肩'], ['アームカール', '腕'],
  ];
  for (const [name, part] of EX) await db.put('exercises', { name, part });
  for (const name of ['プロテイン', 'クレアチン', 'EAA', 'マルチビタミン'])
    await db.put('supplements', { name });
  await db.setSetting('seeded', true);
}

async function init() {
  await db.openDB();
  await seed();
  // クラウド同期の初期化（変更検知の登録・同期オンなら起動時に自動取り込み）。
  // seed()の後に登録することで、初期データ投入を「未送信の変更」として扱わない
  // （新しい端末で同期をオンにしたとき、クラウド側を正しく取り込めるようにするため）
  initSync();
  // 休憩タイマー（前回カウント中に閉じた場合はここで自動再開する）
  await initTimer({ onOpenTrain: () => { state.date = todayStr(); setTab('train'); } });

  // 下部タブのイベント
  document.querySelectorAll('.tabbar button').forEach(b => b.onclick = () => {
    // ホーム・食事・トレのタブを押したときは「今日」に戻す
    // （同じタブの再タップでも戻す＝過去の日付を見たまま迷子にならない）
    if (SWIPE_TABS.includes(b.dataset.tab)) {
      state.date = todayStr();
    }
    setTab(b.dataset.tab);
  });

  // 左右スワイプで日付移動
  initSwipeNav();
  // 2本指のピンチで文字の大きさ
  initPinchFont();

  // 日付またぎの監視: アプリに戻ってきたとき＋開きっぱなしでも1分ごとに確認
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkDayRollover();
  });
  setInterval(checkDayRollover, 60000);

  // 初回はオンボーディング（目標設定）から
  if (!(await db.getSetting('onboarded', false))) {
    document.querySelector('.tabbar').style.display = 'none';
    onboarding.render(document.getElementById('view'), () => {
      document.querySelector('.tabbar').style.display = '';
      setTab('home');
    });
  } else {
    refresh();
  }

  // Service Worker（オフライン対応）
  if ('serviceWorker' in navigator) {
    // 既にSWが動いている状態で新バージョンに切り替わったら、画面を自動で再読み込みする
    // （従来の「2回リロード」を不要にする。初回インストール時は対象外）
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded) return;
      reloaded = true;
      location.reload();
    });
    navigator.serviceWorker.register('./sw.js').catch(() => { /* http環境では失敗してよい */ });
  }
}

init();
