// 皮肤状态机：pro | paper | jade | glass | auto —— 取代已删除的 theme.js 三态状态机。
// glass（玻璃）另带主题 <html data-scene="lh|gh|tr|rv|as|ck">，键 anjian-scene；未存偏好 / 脏值时默认 auto；glass 须用户主动选择。
// 新代码一律 import 本模块。
//
// 与 css/style.css 层 B 的契约（改任一侧都要同步另一侧）：
//   · 显式皮肤 → <html data-skin="pro|paper|jade|glass">（glass 的样式在 css/glass.css）
//   · auto     → **移除** data-skin 属性。暗/亮的判定交给 CSS 的
//                @media (prefers-color-scheme: dark) —— OS 暗回落 jade 全套令牌，
//                OS 亮则 :root（= pro）令牌生效。JS 不代 CSS 做这个决定，
//                只负责 CSS 够不着的三件事：meta[theme-color] / color-scheme / 切换器高亮。
//   · localStorage 键 anjian-skin；旧键 anjian-theme 读到即迁移并删除。
//
// jade 是暗色主题本体——本系统不再有独立的 light/dark 开关，三选一即主题选择。

const KEY = 'anjian-skin';
const OLD_KEY = 'anjian-theme';

export const SKINS = ['pro', 'paper', 'jade', 'glass', 'auto'];
/** 没存过偏好 / 脏值时的默认皮肤（玻璃皮肤见 css/glass.css） */
const DEFAULT_SKIN = 'auto';

/** 玻璃皮肤的主题主图：灯塔 / 温室 / 列车 / 纸船与河 / 宇航员 / 钟表工坊 */
const SCENE_KEY = 'anjian-scene';
export const SCENES = ['lh', 'gh', 'tr', 'rv', 'as', 'ck'];

/** 各皮肤的 --bg-base 实际值（对齐 style.css 层 B；改 CSS 底色记得同步这里） */
const BG = { pro: '#F6F7F8', paper: '#F4EFE3', jade: '#050D0A', glass: '#e8f0fb' };

/** 旧三态 → 新皮肤。亮=专业、暗=翡翠（jade 就是暗色皮肤），auto 原样保留。 */
const LEGACY = { light: 'pro', dark: 'jade', auto: 'auto' };

const DARK_MQ = matchMedia('(prefers-color-scheme: dark)');
const bound = new WeakSet();   // 防重复绑定（initSkinSwitcher 可能被调多次）
let transTimer = 0;

// localStorage 在隐私模式 / 禁 Cookie 下会抛——皮肤是装饰，绝不能因此炸掉整页
function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch { /* noop */ } }
function lsDel(k) { try { localStorage.removeItem(k); } catch { /* noop */ } }

/**
 * 读偏好，并就地迁移旧键。
 * 与 9 页 <head> 内联防闪烁脚本同逻辑——两处谁先跑都得到同一结果（幂等）。
 * 脏值（历史污染的 "undefined" / 直写的 light|dark）一律回落 auto，杜绝 data-skin="light" 这种非法值。
 */
export function getSkin() {
  let v = lsGet(KEY);
  if (!v) {
    const old = lsGet(OLD_KEY);
    if (old !== null) {
      v = LEGACY[old] || 'auto';
      lsSet(KEY, v);
      lsDel(OLD_KEY);
    }
  }
  return SKINS.includes(v) ? v : DEFAULT_SKIN;
}

/** 玻璃皮肤当前主题（脏值回落灯塔） */
export function getScene() {
  const v = lsGet(SCENE_KEY);
  return SCENES.includes(v) ? v : SCENES[0];
}

/** 换主题（只对玻璃皮肤有意义；同时把皮肤切到玻璃） */
export function setScene(s) {
  if (!SCENES.includes(s)) return;
  lsSet(SCENE_KEY, s);
  setSkin('glass');
}

/** 偏好落地成真正生效的皮肤（auto → 跟随 OS） */
export function getResolvedSkin() {
  const pref = getSkin();
  return pref === 'auto' ? (DARK_MQ.matches ? 'jade' : 'pro') : pref;
}

/** 把偏好同步到 DOM。不写 localStorage、不加过渡类——纯投影。 */
function apply(pref) {
  const root = document.documentElement;
  const resolved = pref === 'auto' ? (DARK_MQ.matches ? 'jade' : 'pro') : pref;

  if (pref === 'auto') root.removeAttribute('data-skin');
  else root.setAttribute('data-skin', pref);
  root.setAttribute('data-scene', getScene());

  // 原生控件配色（快录条的 <input type=date> / <select> / 滚动条）——CSS 里没有 color-scheme，
  // 不设的话 jade 暗底上会弹出一个亮色系统日期选择器。auto 交回 UA 自己跟随 OS。
  root.style.colorScheme = pref === 'auto' ? 'light dark' : (resolved === 'jade' ? 'dark' : 'light');

  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', BG[resolved]);

  syncSwitchers(pref, resolved);
}

/**
 * 同步所有切换 UI。
 * · 顶栏 .sk 三键：按 **resolved** 高亮——auto 时没有第四个键位，
 *   点亮「当前实际生效」的那枚才是诚实的（aria-pressed = 该皮肤正生效）。
 * · profile 皮肤卡 .theme-card：按 **pref** 高亮——那里有 auto 卡，选的是偏好本身。
 *   同时吃新属性 data-skin-value 与旧属性 data-theme-value（旧 profile.html 尚未改造）。
 */
function syncSwitchers(pref, resolved) {
  document.querySelectorAll('.sk').forEach((btn) => {
    const on = btn.dataset.skinValue === resolved;
    btn.setAttribute('aria-pressed', String(on));
    btn.classList.toggle('on', on);
    const base = btn.dataset.skinTitle || btn.getAttribute('title') || '';
    if (!btn.dataset.skinTitle && base) btn.dataset.skinTitle = base;   // 首次记下原始 title
    if (base) btn.setAttribute('title', on && pref === 'auto' ? base + '（当前跟随系统）' : base);
  });

  const scene = getScene();
  document.querySelectorAll('.theme-card').forEach((card) => {
    const raw = card.dataset.skinValue || card.dataset.themeValue;
    const val = LEGACY[raw] || raw;
    // 玻璃皮肤的卡按「皮肤 + 主题」高亮：同是 glass，只亮当前主题那一张
    const on = val === pref && (!card.dataset.sceneValue || card.dataset.sceneValue === scene);
    card.classList.toggle('selected', on);
    card.setAttribute('aria-pressed', String(on));
  });
}

/** 切皮肤（用户动作）：写盘 + 300ms 交叉淡入 + 落地 DOM。旧值（light/dark）也吃。 */
export function setSkin(v) {
  const pref = SKINS.includes(v) ? v : (LEGACY[v] || DEFAULT_SKIN);
  const root = document.documentElement;

  // CSS: html.skin-transitioning —— prefers-reduced-motion 下 CSS 自己会禁掉过渡，这里无需判断
  root.classList.add('skin-transitioning');
  clearTimeout(transTimer);
  transTimer = setTimeout(() => root.classList.remove('skin-transitioning'), 300);

  lsSet(KEY, pref);
  lsDel(OLD_KEY);   // 迁移收尾：任何一次显式切换都顺手清掉旧键
  apply(pref);
}

/**
 * 绑定切换器并同步一次当前状态。
 * container 缺省为 document；顶栏在 nav.js 里传 nav 元素。
 * 首帧不加过渡类：<head> 内联脚本已把皮肤铺好，这里只补 JS 侧的 UI 同步。
 */
export function initSkinSwitcher(container = document) {
  container.querySelectorAll('.sk').forEach((btn) => {
    if (bound.has(btn)) return;
    bound.add(btn);
    btn.addEventListener('click', () => setSkin(btn.dataset.skinValue));
  });
  apply(getSkin());
}

// OS 配色变化：auto 时实时跟随。data-skin 依旧不设——真正的换肤由 CSS 媒体查询完成，
// 这里只补 theme-color / color-scheme / 三键高亮。
DARK_MQ.addEventListener('change', () => {
  if (getSkin() === 'auto') apply('auto');
});

// 跨标签页同步：在另一个标签里换了皮肤，本标签跟着变
window.addEventListener('storage', (e) => {
  if (e.key === KEY || e.key === OLD_KEY || e.key === SCENE_KEY) apply(getSkin());
});
