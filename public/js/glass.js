// 玻璃皮肤的主图与团子（皮肤契约见 css/glass.css 文件头）。
// 视觉与动作移植自团队另一套界面原型的 hero.html / hero.js：
//   · 主图只在今日页、且偏好皮肤为 glass 时注入；切走 glass 立即卸掉（不停靠 display:none 白下载/白跑 rAF）。
//   · 团子按权重随机做动作，移动是一步一蹦；减弱动效时不自主走动。
// 和团子玩（主图右下角工具条）：
//   叫助手（默认）点团子 → 呼出 AI 助理抽屉，再点一下收起（anjian:agent-toggle）；点画面别处 → 它小跑过去
//   摸摸 / 浇水（头顶发芽→长叶→开花，停手 5 秒后渐隐消失）/ 喂零食 / 挠痒痒 / 锤一锤（连锤会生气跑开）
//   Esc 退回「叫助手」。
import { toast } from './api.js';
import { getSkin } from './skin.js';

const MARKUP = `
<div class="glass-hero" aria-label="主图">
<div class="bgwrap"><img class="bg i-lh" src="/assets/glass/scene-lh.jpg" alt=""><img class="bg i-gh" src="/assets/glass/scene-gh.jpg" alt=""><img class="bg i-tr" src="/assets/glass/scene-tr.jpg" alt=""><img class="bg i-rv" src="/assets/glass/scene-rv.jpg" alt=""><img class="bg i-as" src="/assets/glass/scene-as.jpg" alt=""><img class="bg i-ck" src="/assets/glass/scene-ck.jpg" alt=""><i class="sw sw-lh wave" style="--x:50%;--y:94%;--w:120%;--h:14%;animation-delay:-0s"></i><i class="sw sw-lh wave" style="--x:28%;--y:60%;--w:60%;--h:16%;animation-delay:-3s"></i><i class="sw sw-lh rise" style="--x:73.5%;--y:15%;--w:7%;--h:22%;animation-delay:-0s"></i><i class="sw sw-lh sway" style="--x:96%;--y:50%;--w:8%;--h:20%;animation-delay:-2s"></i><i class="sw sw-gh sway" style="--x:10%;--y:46%;--w:24%;--h:36%;animation-delay:-0s"></i><i class="sw sw-gh sway" style="--x:29%;--y:50%;--w:16%;--h:26%;animation-delay:-2s"></i><i class="sw sw-gh sway" style="--x:40%;--y:50%;--w:14%;--h:24%;animation-delay:-4s"></i><i class="sw sw-gh hang" style="--x:72%;--y:9%;--w:9%;--h:22%;animation-delay:-1s"></i><i class="sw sw-gh sway" style="--x:55%;--y:50%;--w:12%;--h:40%;animation-delay:-3s"></i><i class="sw sw-gh sway" style="--x:91%;--y:26%;--w:14%;--h:22%;animation-delay:-5s"></i><i class="sw sw-tr sway" style="--x:3%;--y:22%;--w:8%;--h:30%;animation-delay:-0s"></i><i class="sw sw-tr sway" style="--x:52%;--y:36%;--w:8%;--h:22%;animation-delay:-2s"></i><i class="sw sw-tr sway" style="--x:97%;--y:44%;--w:8%;--h:40%;animation-delay:-4s"></i><i class="sw sw-tr sway" style="--x:42%;--y:75%;--w:8%;--h:12%;animation-delay:-1s"></i><i class="sw sw-tr sway" style="--x:7%;--y:80%;--w:10%;--h:14%;animation-delay:-3s"></i><i class="sw sw-rv wave" style="--x:42%;--y:42%;--w:90%;--h:34%;animation-delay:-0s"></i><i class="sw sw-rv hang" style="--x:93%;--y:8%;--w:16%;--h:30%;animation-delay:-2s"></i><i class="sw sw-rv sway" style="--x:14%;--y:8%;--w:34%;--h:22%;animation-delay:-1s"></i><i class="sw sw-rv sway" style="--x:62%;--y:12%;--w:10%;--h:22%;animation-delay:-3s"></i><i class="sw sw-rv sway" style="--x:95%;--y:48%;--w:10%;--h:22%;animation-delay:-4s"></i><i class="sw sw-rv sway" style="--x:6%;--y:82%;--w:16%;--h:30%;animation-delay:-2s"></i><i class="sw sw-rv sway" style="--x:90%;--y:90%;--w:20%;--h:22%;animation-delay:-5s"></i></div>
<div class="fx fx-lh"><i class="beam"></i><i class="lamp"></i><i class="lan l1"></i><i class="lan l2"></i><i class="st s1"></i><i class="st s2"></i><i class="st s3"></i><i class="st s4"></i><i class="st s5"></i><i class="shim"></i></div>
<div class="fx fx-gh"><i class="ray"></i><i class="cl c1"></i><i class="cl c2"></i><i class="bf b1"></i><i class="bf b2"></i><i class="po p1"></i><i class="po p2"></i><i class="po p3"></i><i class="po p4"></i></div>
<div class="fx fx-tr"><i class="cl c1"></i><i class="cl c2"></i><i class="cl c3"></i><i class="sig"></i><i class="bird"></i><i class="win"></i></div>
<div class="fx fx-rv"><i class="mist m1"></i><i class="mist m2"></i><i class="boat b1"></i><i class="boat b2"></i><i class="boat b3"></i><i class="glint"></i></div>
<div class="fx fx-as"><i class="st s1"></i><i class="st s2"></i><i class="st s3"></i><i class="st s4"></i><i class="planet"></i><i class="sat"></i><i class="gl g1"></i><i class="gl g2"></i><i class="gl g3"></i><i class="gl g4"></i><i class="winl w1"></i><i class="winl w2"></i></div>
<div class="fx fx-ck"><i class="gear ga"></i><i class="gear gb"></i><i class="pend"></i><i class="lampg"></i><i class="mote q1"></i><i class="mote q2"></i><i class="mote q3"></i></div>
<div class="bubble"></div>
<div class="pet" role="button" tabindex="0" aria-label="打开 AI 助理"><i class="shadow"></i><span class="zz">z<b>z</b><u>z</u></span><span class="nt">♪<b>♫</b></span><div class="flip"><div class="body"><img class="i-lh" src="/assets/glass/pet-lh.png" alt=""><img class="i-gh" src="/assets/glass/pet-gh.png" alt=""><img class="i-tr" src="/assets/glass/pet-tr.png" alt=""><img class="i-rv" src="/assets/glass/pet-rv.png" alt=""><img class="i-as" src="/assets/glass/pet-as.png" alt=""><img class="i-ck" src="/assets/glass/pet-ck.png" alt=""></div></div></div>
</div>
`;

const ICON = {
  call: '<svg viewBox="0 0 48 48"><rect x="6" y="7" width="36" height="26" rx="9" fill="currentColor"/><path d="M14 30 L12 41 L25 32 Z" fill="currentColor"/><circle cx="16" cy="20" r="2.6" fill="#fff"/><circle cx="24" cy="20" r="2.6" fill="#fff"/><circle cx="32" cy="20" r="2.6" fill="#fff"/></svg>',
  hand: '<svg viewBox="0 0 48 48"><g fill="#ffd8b5" stroke="#d99a6c" stroke-width="2" stroke-linejoin="round"><rect x="13" y="8" width="5.6" height="22" rx="2.8"/><rect x="19.6" y="4.5" width="5.6" height="24" rx="2.8"/><rect x="26.2" y="5.5" width="5.6" height="23" rx="2.8"/><rect x="32.6" y="10.5" width="5.2" height="19" rx="2.6"/><rect x="4" y="24" width="14" height="5.6" rx="2.8" transform="rotate(38 11 26.8)"/><rect x="12" y="19" width="26" height="24" rx="11"/></g><path d="M17 26 q3 -3 7 0" stroke="#fff" stroke-opacity=".6" stroke-width="2" fill="none" stroke-linecap="round"/></svg>',
  water: '<svg viewBox="0 0 48 48"><path d="M30 24 L43 13" stroke="#3d8fe0" stroke-width="4.2" stroke-linecap="round"/><ellipse cx="43.6" cy="12.4" rx="4" ry="2.6" fill="#2f78c4" transform="rotate(-40 43.6 12.4)"/><path d="M12 20 C12 10 28 10 28 20" fill="none" stroke="#2f78c4" stroke-width="3.6" stroke-linecap="round"/><rect x="7" y="19" width="26" height="22" rx="7" fill="#62b6ff" stroke="#2f78c4" stroke-width="2"/><rect x="10.5" y="22.5" width="6" height="14" rx="3" fill="#fff" opacity=".5"/></svg>',
  food: '<svg viewBox="0 0 48 48"><circle cx="24" cy="25" r="16" fill="#e2a65e" stroke="#b97a35" stroke-width="2"/><circle cx="18" cy="20" r="2.5" fill="#6b3f1d"/><circle cx="28.5" cy="18" r="2.1" fill="#6b3f1d"/><circle cx="30" cy="29.5" r="2.7" fill="#6b3f1d"/><circle cx="19" cy="31" r="2.1" fill="#6b3f1d"/><circle cx="24.5" cy="25" r="1.7" fill="#6b3f1d"/><path d="M14 18 a12 12 0 0 1 8 -6" stroke="#fff" stroke-opacity=".55" stroke-width="2.6" fill="none" stroke-linecap="round"/></svg>',
  feather: '<svg viewBox="0 0 48 48"><path d="M8 43 C18 32 29 19 41 5" stroke="#c98aa8" stroke-width="2.2" fill="none" stroke-linecap="round"/><path d="M41 5 C28 5 13 18 11 37 C22 35 37 22 41 5 Z" fill="#fff4f9" stroke="#e7a9c6" stroke-width="2" stroke-linejoin="round"/><path d="M36 11 L25 16 M32 18 L20.5 22.5 M27 25.5 L16 29.5" stroke="#efb9d2" stroke-width="1.7" stroke-linecap="round"/></svg>',
  hammer: '<svg viewBox="0 0 48 48"><g transform="rotate(-38 24 24)"><rect x="21" y="20" width="6.4" height="27" rx="3.2" fill="#ffd36b" stroke="#d9a53a" stroke-width="2"/><rect x="7" y="5" width="34" height="18" rx="9" fill="#ff7aa8" stroke="#e0507f" stroke-width="2"/><rect x="10" y="8" width="9" height="12" rx="4.5" fill="#fff" opacity=".5"/><rect x="36" y="7" width="3" height="14" rx="1.5" fill="#e0507f" opacity=".5"/></g></svg>',
};
const HEART = '<svg viewBox="0 0 24 22"><path d="M12 21 C5 15 1 11 1 6.5 A5.5 5.5 0 0 1 12 4 A5.5 5.5 0 0 1 23 6.5 C23 11 19 15 12 21Z" fill="#ff6b9a" stroke="#fff" stroke-width="1.4"/></svg>';
const STAR = '<svg viewBox="0 0 24 24"><path d="M12 1 L15 9 L23 9.5 L16.8 14.6 L19 23 L12 18.3 L5 23 L7.2 14.6 L1 9.5 L9 9Z" fill="#ffd34d" stroke="#e0a800" stroke-width="1.2" stroke-linejoin="round"/></svg>';
const SPROUT = '<svg viewBox="0 0 40 48"><path d="M20 48 C20 38 19 30 20 21" stroke="#3f9a4a" stroke-width="3" fill="none" stroke-linecap="round"/>'
  + '<g class="l1"><ellipse cx="13.5" cy="33" rx="7" ry="4" fill="#6fcf6a" stroke="#3f9a4a" stroke-width="1.5" transform="rotate(-28 13.5 33)"/><ellipse cx="26.5" cy="31" rx="7" ry="4" fill="#7ad874" stroke="#3f9a4a" stroke-width="1.5" transform="rotate(28 26.5 31)"/></g>'
  + '<g class="l2"><ellipse cx="11" cy="24" rx="9" ry="5" fill="#5fc25a" stroke="#3f9a4a" stroke-width="1.5" transform="rotate(-32 11 24)"/><ellipse cx="29" cy="22" rx="9" ry="5" fill="#6fcf6a" stroke="#3f9a4a" stroke-width="1.5" transform="rotate(32 29 22)"/></g>'
  + '<g class="fl"><g fill="#ffb3c7" stroke="#f28aa6" stroke-width="1.2"><circle cx="20" cy="7" r="5"/><circle cx="26.7" cy="12" r="5"/><circle cx="24.2" cy="19.6" r="5"/><circle cx="15.8" cy="19.6" r="5"/><circle cx="13.3" cy="12" r="5"/></g><circle cx="20" cy="13.8" r="4" fill="#ffd36b" stroke="#e0a800" stroke-width="1.2"/></g></svg>';

const TOOLS = [
  ['call', '叫助手'], ['hand', '摸摸'], ['water', '浇水'], ['food', '喂零食'], ['feather', '挠痒痒'], ['hammer', '锤一锤'],
];
const LINES = {
  hand: ['嘿嘿，好舒服～', '再摸摸这边！', '呼噜呼噜……', '最喜欢你了'],
  water: ['咕噜咕噜……发芽啦！', '长出叶子啦！', '开花了！谢谢你～', '喝饱啦～'],
  food: ['好吃！', '还有吗？', '嗷呜～真香', '吃饱了有力气干活！'],
  feather: ['哈哈哈好痒！', '嘻嘻嘻别闹～', '哈哈哈哈哈'],
  hammerSoft: ['哎哟！', '咚！好疼……', '你干嘛呀！'],
  hammerMad: ['再锤我要生气了！', '哼！'],
};
const pickLine = (arr) => arr[Math.floor(Math.random() * arr.length)];
// 早期版本把浇水进度存在本机（anjian-pet-sprout）；现在小芽只在浇水后短暂停留，顺手清掉旧值
try { localStorage.removeItem('anjian-pet-sprout'); } catch { /* 装饰功能，忽略 */ }
const SPROUT_FADE_AFTER = 5000;   // 浇水互动结束后多久开始渐隐（需求方定）
const SPROUT_FADE_MS = 800;

// gm-ready：仅 glass 已挂载后延迟加上（见 syncGlass），非 glass 页不加。

let agentOn = false;
document.addEventListener('anjian:agent-capability', (e) => {
  agentOn = e.detail?.enabled === true;
  paintBubble();
});

let bubbleEl = null;
function greeting() {
  const h = new Date().getHours();
  return h < 6 ? '夜深了' : h < 11 ? '早上好' : h < 13 ? '中午好' : h < 18 ? '下午好' : '晚上好';
}
function paintBubble() {
  if (!bubbleEl) return;
  bubbleEl.replaceChildren(`${greeting()}。`, document.createElement('small'));
  bubbleEl.lastChild.textContent = agentOn ? '点我叫出 AI 助理，再点一下收起；右下角还能和我玩' : '右下角的小工具，可以和我玩';
}

function openAgent() {
  if (agentOn) document.dispatchEvent(new CustomEvent('anjian:agent-toggle'));
  else toast('AI 助理还没开启（到用户中心接好模型后可用）');
}

let glassCtl = null;       // 当前团子控制器（含 stop）
let glassReadyTimer = 0;  // gm-ready 延迟
let glassWatching = false;

function isTodayPage() {
  const path = location.pathname;
  return path === '/' || path === '/index.html';
}

function unmountGlass() {
  clearTimeout(glassReadyTimer); glassReadyTimer = 0;
  document.documentElement.classList.remove('gm-ready');
  if (glassCtl) { glassCtl.stop(); glassCtl = null; }
  document.querySelector('.glass-hero')?.remove();
  bubbleEl = null;
}

function mountGlassHero() {
  const head = document.querySelector('main.page > .pagehead');
  if (!head || document.querySelector('.glass-hero')) return;
  const tpl = document.createElement('template');
  tpl.innerHTML = MARKUP.trim();
  const hero = tpl.content.firstElementChild;
  head.after(hero);
  bubbleEl = hero.querySelector('.bubble');
  paintBubble();
  const pet = hero.querySelector('.pet');
  glassCtl = initHero(hero, pet);
  initPlay(hero, pet, glassCtl);
  // 勾选弹跳等交互动效：挂载 1 秒后再开，避免一进页已勾框齐跳
  glassReadyTimer = setTimeout(() => {
    if (getSkin() === 'glass' && document.querySelector('.glass-hero')) {
      document.documentElement.classList.add('gm-ready');
    }
  }, 1000);
}

/** 按当前皮肤同步主图：仅今日页 + getSkin()==='glass' 才挂；否则卸掉。可重复调用（幂等）。 */
function syncGlass() {
  if (!isTodayPage() || getSkin() !== 'glass') {
    unmountGlass();
    return;
  }
  if (!document.querySelector('.glass-hero')) mountGlassHero();
}

/** nav 入口：同步一次，并监听本页/跨页换肤。 */
export function mountGlass() {
  syncGlass();
  if (glassWatching) return;
  glassWatching = true;
  new MutationObserver(syncGlass).observe(document.documentElement, { attributeFilter: ['data-skin'] });
  window.addEventListener('storage', (e) => {
    if (e.key === 'anjian-skin' || e.key === 'anjian-theme' || e.key === 'anjian-scene') syncGlass();
  });
}

/* ── 团子的自主动作（移植 hero.js），返回一个控制器给「和团子玩」用 ── */
function initHero(hero, pet) {
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let alive = true;
  let mv = null, x = 120, target = null, until = 0, queue = [], lastAct = '', timers = [], arrive = null, reserve = () => 0;
  const ACTS = ['walk', 'trot', 'run', 'a-doze', 'a-stretch', 'a-hop', 'a-wiggle', 'a-lean', 'a-hum',
    'r-squash', 'r-purr', 'r-drink', 'r-chew', 'r-giggle', 'r-roll', 'r-angry', 'r-sulk', 'r-happy'];
  const MENU = [['rest', 24], ['stroll', 20], ['look', 10], ['lean', 9], ['hum', 9], ['stretch', 8], ['doze', 8], ['hop', 5], ['wiggle', 4], ['zoom', 3]];
  const rnd = (a, c) => a + Math.random() * (c - a);
  const lim = (v) => Math.max(8, Math.min(hero.clientWidth - pet.offsetWidth - 8 - reserve(), v));
  const clearAct = () => { ACTS.forEach((c) => pet.classList.remove(c)); timers.forEach(clearTimeout); timers = []; };
  const face = (left) => pet.classList.toggle('left', !!left);
  function move(tx, kind, cb) {
    clearAct(); target = lim(tx); arrive = cb || null;
    const T = kind === 'run' ? .36 : kind === 'trot' ? .52 : .82;
    const sp = kind === 'run' ? 240 : kind === 'trot' ? 115 : rnd(26, 34);
    const tot = Math.abs(target - x);
    if (tot < 3) { target = null; const f = arrive; arrive = null; if (f) f(); return; }
    mv = { T, n: Math.max(1, Math.round(tot / (sp * T))), xs: x, dir: target > x ? 1 : -1, t0: null };
    mv.len = tot / mv.n;
    pet.style.setProperty('--T', T + 's'); face(target < x); pet.classList.add(kind);
  }
  function pose(cls, ms, ts) { clearAct(); if (cls) pet.classList.add(cls); until = ts + ms; }
  function pick() {
    let sum = 0;
    for (const [a, w] of MENU) if (a !== lastAct) sum += w;
    let r = Math.random() * sum;
    for (const [a, w] of MENU) { if (a === lastAct) continue; r -= w; if (r <= 0) return a; }
    return 'rest';
  }
  function next(ts) {
    if (queue.length) { move(queue.shift(), 'run'); return; }
    const a = pick(), w = hero.clientWidth; lastAct = a;
    if (a === 'rest') pose('', rnd(3500, 8000), ts);
    else if (a === 'stroll') { const d = rnd(70, 230) * (Math.random() < .5 ? -1 : 1); let tx = x + d; if (tx < 8 || tx > w - pet.offsetWidth - 8) tx = x - d; move(tx, 'walk'); }
    else if (a === 'look') { pose('', 3600, ts); const f = pet.classList.contains('left'); timers.push(setTimeout(() => face(!f), 900), setTimeout(() => face(f), 2200)); }
    else if (a === 'lean') pose('a-lean', 3000, ts);
    else if (a === 'hum') pose('a-hum', rnd(4500, 8000), ts);
    else if (a === 'stretch') pose('a-stretch', 2300, ts);
    else if (a === 'doze') pose('a-doze', rnd(8000, 15000), ts);
    else if (a === 'hop') pose('a-hop', 1900, ts);
    else if (a === 'wiggle') pose('a-wiggle', 1600, ts);
    else if (a === 'zoom') { const far = x < w / 2 ? w * rnd(.7, .9) : w * rnd(.05, .25); queue = [lim(x + (far - x) * rnd(.3, .6))]; if (Math.random() < .5) queue.push(lim(far)); move(far, 'run'); }
  }
  function tick(ts) {
    if (!alive || !document.body.contains(pet)) return;
    if (target !== null) {
      if (mv.t0 === null) mv.t0 = ts;
      const e = (ts - mv.t0) / 1000 / mv.T, k = Math.floor(e), ph = e - k;
      if (k >= mv.n) {
        x = target; target = null; clearAct(); until = ts + (queue.length ? 250 : rnd(900, 2500));
        const f = arrive; arrive = null; if (f) f();
      } else { let a = ph < .22 ? 0 : ph > .7 ? 1 : (ph - .22) / .48; a = a * a * (3 - 2 * a); x = mv.xs + mv.dir * mv.len * (k + a); }
      pet.style.transform = `translateX(${x}px)`;
    } else if (!still && ts > until && hero.clientWidth > 0 && !pet.classList.contains('jump')) next(ts);
    requestAnimationFrame(tick);
  }
  pet.style.transform = `translateX(${x}px)`;
  requestAnimationFrame((ts) => { if (!alive) return; until = ts + 2500; requestAnimationFrame(tick); });
  return {
    get x() { return x; },
    lim,
    /** 右侧留出的宽度（工具条占着步道右端，团子不走进去） */
    setReserve(fn) { reserve = fn; },
    face,
    /** 走/跑到某处，到了再回调（已在原地则立即回调） */
    moveTo(tx, kind = 'trot', cb) { queue = []; move(tx, kind, cb); },
    /** 停下手头的事，做一个反应动作 ms 毫秒，期间不自主活动 */
    react(cls, ms) {
      target = null; queue = []; arrive = null; clearAct();
      void pet.offsetWidth;   // 同一动作连点也要重播
      pet.classList.add(cls);
      until = performance.now() + ms;
      timers.push(setTimeout(() => pet.classList.remove(cls), ms));
    },
    hold(ms) { until = Math.max(until, performance.now() + ms); },
    jump() {
      target = null; queue = []; arrive = null; clearAct();
      pet.classList.remove('jump'); void pet.offsetWidth; pet.classList.add('jump');
      setTimeout(() => { if (alive) pet.classList.remove('jump'); }, 620);
      until = performance.now() + 5000;
    },
    /** 卸掉主图前调用：停 rAF 与动作定时器 */
    stop() { alive = false; target = null; queue = []; arrive = null; clearAct(); },
  };
}

/* ── 和团子玩 ── */
function initPlay(hero, pet, ctl) {
  let tool = 'call', locked = false;
  const mk = (tag, cls, html) => { const n = document.createElement(tag); if (cls) n.className = cls; if (html) n.innerHTML = html; return n; };

  // 工具条
  const tray = mk('div', 'toys');
  tray.setAttribute('role', 'toolbar');
  tray.setAttribute('aria-label', '和团子玩');
  const btns = TOOLS.map(([key, label]) => {
    const b = mk('button', '', ICON[key]);
    b.type = 'button'; b.dataset.tool = key; b.dataset.tip = label;
    b.setAttribute('aria-label', label); b.setAttribute('aria-pressed', String(key === 'call'));
    b.addEventListener('click', (e) => { e.stopPropagation(); setTool(key === tool && key !== 'call' ? 'call' : key); });
    tray.append(b);
    return b;
  });
  // 跟着鼠标走的工具
  const cur = mk('div', 'toolcur');
  const ti = mk('div', 'ti');
  cur.append(ti);
  // 团子身上：特效层、台词、头顶小芽
  const fxl = mk('div', 'fxl');
  const say = mk('div', 'say');
  const sprout = mk('div', 'sprout', SPROUT);
  pet.append(fxl);
  pet.querySelector('.body').append(sprout);
  hero.append(tray, cur, say);   // 台词放在主图层、压在工具之上，跟着团子走
  ctl.setReserve(() => tray.offsetWidth + 12);

  let stage = 0, fadeTimer = 0;
  sprout.dataset.stage = '0';
  /** 浇水结束 5 秒后：渐隐，再清回没芽的样子；期间再浇就取消 */
  function scheduleFade() {
    clearTimeout(fadeTimer);
    fadeTimer = setTimeout(() => {
      sprout.classList.add('fade');
      fadeTimer = setTimeout(() => { stage = 0; sprout.dataset.stage = '0'; sprout.classList.remove('fade'); }, SPROUT_FADE_MS);
    }, SPROUT_FADE_AFTER);
  }

  function setTool(key) {
    tool = key;
    btns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === key)));
    hero.classList.toggle('tool-on', key !== 'call');
    cur.dataset.tool = key;
    ti.innerHTML = key === 'call' ? '' : ICON[key];
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && tool !== 'call') setTool('call'); });

  const rel = (cx, cy) => { const r = hero.getBoundingClientRect(); return [cx - r.left, cy - r.top]; };
  const placeCur = (x, y) => { cur.style.transform = `translate(${x}px, ${y}px)`; };
  hero.addEventListener('pointermove', (e) => {
    if (tool === 'call' || locked) return;
    if (e.target.closest('.toys')) { cur.classList.remove('in'); return; }
    const [x, y] = rel(e.clientX, e.clientY);
    placeCur(x, y); cur.classList.add('in');
  });
  hero.addEventListener('pointerleave', () => { if (!locked) cur.classList.remove('in'); });

  /** 团子头顶在主图里的坐标 */
  function head() {
    const pr = pet.getBoundingClientRect();
    const [x, y] = rel(pr.left + pr.width * .42, pr.top);
    return { x, y, w: pr.width, h: pr.height };
  }
  /** 让工具在指定位置做一次动作（期间不跟鼠标） */
  function act(x, y, ms) {
    locked = true;
    placeCur(x, y);
    cur.classList.remove('act'); void cur.offsetWidth; cur.classList.add('act', 'in');
    setTimeout(() => { cur.classList.remove('act'); locked = false; if (!hero.matches(':hover')) cur.classList.remove('in'); }, ms);
  }
  let sayTimer = 0, sayUntil = 0;
  function followSay() {
    const h = head();
    say.style.left = Math.max(70, Math.min(hero.clientWidth - 70, h.x)) + 'px';
    say.style.top = Math.max(40, h.y - h.h * .12 - (sprout.dataset.stage !== '0' ? h.h * .25 : 0)) + 'px';
    if (performance.now() < sayUntil) requestAnimationFrame(followSay);
  }
  function speak(text, ms = 2200) {
    say.textContent = text; say.classList.add('on');
    const fresh = performance.now() >= sayUntil;
    sayUntil = performance.now() + ms + 300;
    if (fresh) followSay();
    clearTimeout(sayTimer); sayTimer = setTimeout(() => say.classList.remove('on'), ms);
  }
  /** 在团子身上放一个特效元素（坐标是团子盒子的百分比） */
  function spark(cls, html, left, top, life, extra) {
    const n = mk('span', cls, html);
    n.style.left = left + '%'; n.style.top = top + '%';
    if (extra) Object.assign(n.style, extra);
    fxl.append(n);
    setTimeout(() => n.remove(), life);
    return n;
  }
  const hearts = (k) => { for (let i = 0; i < k; i++) setTimeout(() => spark('heart', HEART, 20 + Math.random() * 45, 5 + Math.random() * 25, 1300), i * 140); };
  const word = (t, left = 60, top = 0) => spark('word', '', left, top, 950).textContent = t;

  // 摸摸：点一下拍拍；按住在团子身上来回划也算
  let pats = 0, stroking = false, strokeDist = 0, lastPt = null;
  function pat() {
    ctl.react('r-purr', 1300); hearts(1); pats++;
    if (pats % 3 === 0) { hearts(2); speak(pickLine(LINES.hand)); }
  }
  pet.addEventListener('pointerdown', (e) => { if (tool === 'hand') { stroking = true; strokeDist = 0; lastPt = [e.clientX, e.clientY]; } });
  window.addEventListener('pointerup', () => { stroking = false; });
  pet.addEventListener('pointermove', (e) => {
    if (!stroking || tool !== 'hand') return;
    strokeDist += Math.hypot(e.clientX - lastPt[0], e.clientY - lastPt[1]); lastPt = [e.clientX, e.clientY];
    if (strokeDist > 60) { strokeDist = 0; pat(); }
  });

  // 浇水：水壶在头顶左上方倾倒，水滴落下，小芽长一档
  let watering = false;
  function water() {
    if (watering) return;
    watering = true;
    clearTimeout(fadeTimer); sprout.classList.remove('fade');   // 正在淡出时又浇：留住
    const h = head();
    act(h.x - h.w * .45, h.y - h.h * .3, 1500);
    ctl.hold(2600);
    for (let i = 0; i < 9; i++) setTimeout(() => spark('drop', '', 28 + Math.random() * 30, -6 + Math.random() * 10, 600), 300 + i * 100);
    setTimeout(() => spark('splash', '', 30, 4, 520), 800);
    setTimeout(() => {
      const before = stage;
      stage = Math.min(3, stage + 1);
      sprout.dataset.stage = String(stage);
      if (stage !== before) { sprout.classList.remove('grow'); void sprout.offsetWidth; sprout.classList.add('grow'); }
      ctl.react('r-drink', 1000);
      speak(stage === before ? LINES.water[3] : LINES.water[stage - 1]);
      if (stage === 3 && before !== 3) hearts(3);
      watering = false;
      scheduleFade();
    }, 1350);
  }

  // 挠痒痒：连挠三下笑到打滚
  let tickles = 0, tickleT = 0;
  function tickle() {
    const h = head();
    act(h.x + h.w * .1, h.y + h.h * .55, 900);
    const now = performance.now();
    tickles = now - tickleT < 4000 ? tickles + 1 : 1; tickleT = now;
    if (tickles >= 3) {
      tickles = 0;
      ctl.react('r-roll', 1000); speak('哈哈哈别挠啦！'); word('哈', 70, -5); setTimeout(() => word('哈', 15, 5), 250);
    } else {
      ctl.react('r-giggle', 1100); speak(pickLine(LINES.feather), 1500);
      word(Math.random() < .5 ? '哈' : '嘻', 55 + Math.random() * 20, Math.random() * 10);
    }
  }

  // 锤一锤：压扁 + 冒星星；连锤生气，锤到第五下跑开闹别扭
  let hits = 0, hitT = 0, sulking = false;
  function bonk() {
    if (sulking) { speak('哼，不理你'); return; }
    const h = head();
    act(h.x + h.w * .28, h.y - h.h * .08, 380);
    const now = performance.now();
    hits = now - hitT < 6000 ? hits + 1 : 1; hitT = now;
    setTimeout(() => {
      word('咚', 66, -8);
      if (hits >= 5) {
        hits = 0; sulking = true;
        ctl.react('r-angry', 800); speak('不跟你玩了！哼', 2600);
        setTimeout(() => {
          const w = hero.clientWidth, far = ctl.x < w / 2 ? w * .82 : w * .06;
          ctl.moveTo(far, 'run', () => {
            ctl.face(far < w / 2);   // 跑到一边后面朝墙、背对画面中间
            ctl.react('r-sulk', 5000);
            setTimeout(() => { sulking = false; speak('好吧……原谅你了', 1800); }, 5000);
          });
        }, 800);
        return;
      }
      ctl.react('r-squash', 700);
      const dz = spark('dizzy', `<i>${STAR}</i><i>${STAR}</i><i>${STAR}</i>`, 42, -4, 1700);
      dz.style.left = '42%';
      if (hits >= 3) { setTimeout(() => ctl.react('r-angry', 800), 700); speak(pickLine(LINES.hammerMad)); }
      else speak(pickLine(LINES.hammerSoft), 1600);
    }, 170);
  }

  // 喂零食：点哪儿掉哪儿，团子跑过去吃
  let snack = null;
  function feed(px, py) {
    if (snack) return;
    const w = hero.clientWidth;
    const sx = Math.max(24, Math.min(w - 24, px));
    snack = mk('div', 'snack', ICON.food);
    snack.style.left = sx + 'px';
    const ground = hero.clientHeight * (1 - (parseFloat(getComputedStyle(hero).getPropertyValue('--walk')) || 13) / 100);
    snack.style.setProperty('--fall', Math.max(40, ground - py) + 'px');
    hero.append(snack); snack.classList.add('fall');
    const pw = pet.offsetWidth;
    const fromLeft = ctl.x + pw * .42 < sx;
    const tx = fromLeft ? sx - pw * .82 : sx - pw * .05;
    setTimeout(() => {
      speak('哇，零食！', 1200);
      ctl.moveTo(tx, 'run', () => {
        ctl.face(!fromLeft);
        ctl.react('r-chew', 1500);
        const s = snack;
        [1, 2, 3].forEach((b, i) => setTimeout(() => {
          s.classList.add('b' + b);
          for (let k = 0; k < 3; k++) spark('crumb', '', fromLeft ? 70 : 20, 60, 750, { '--dx': `${(Math.random() - .5) * 40}px` });
        }, 350 + i * 450));
        setTimeout(() => { s.remove(); snack = null; ctl.react('r-happy', 1100); hearts(2); speak(pickLine(LINES.food)); }, 1600);
      });
    }, 560);
  }

  // 统一点击分发
  hero.addEventListener('click', (e) => {
    if (e.target.closest('.toys') || e.target.closest('.bubble')) return;
    const onPet = !!e.target.closest('.pet');
    const [px, py] = rel(e.clientX, e.clientY);
    if (tool === 'call') {
      if (onPet) { ctl.jump(); openAgent(); } else ctl.moveTo(px - pet.offsetWidth / 2, 'trot');
      return;
    }
    if (tool === 'food') { feed(px, py); return; }
    if (!onPet) { ctl.moveTo(px - pet.offsetWidth / 2, 'trot'); return; }   // 拿着工具点空地：团子好奇地凑过来
    if (tool === 'hand') { if (!stroking || strokeDist === 0) { act(head().x, head().y + head().h * .15, 500); pat(); } }
    else if (tool === 'water') water();
    else if (tool === 'feather') tickle();
    else if (tool === 'hammer') bonk();
  });
  pet.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    if (tool === 'call') { ctl.jump(); openAgent(); }
    else if (tool === 'hand') pat();
    else if (tool === 'water') water();
    else if (tool === 'feather') tickle();
    else if (tool === 'hammer') bonk();
    else if (tool === 'food') { const h = head(); feed(h.x + h.w * .7, h.y); }
  });
}
