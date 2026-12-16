import { invoke } from "@tauri-apps/api/core";
// 查询封装与窗口化列表：两者都不依赖 DOM 之外的全局状态，可单独 import 测（见 test/）。
import { buildFilter, createHistoryApi } from "./history-api.js";
import { decidePurgeAction } from "./purge-decision.js";
// 动效统一入口：业务不写关键帧/时长/缓动，只说「播哪个效果、往哪个方向」
import {
  initMotion,
  play,
  swap,
  captureGhost,
  releaseGhost,
  discardGhost,
} from "./animations/index.js";
import { createTip } from "./tip.js";
import { VirtualList } from "./virtual-list.js";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  cardPreviewHtml,
  hostOf,
  esc as escFmt,
  renderMarkdown,
  highlightCode,
  sanitizeRichHtml,
} from "./formats.js";
// 键名映射与组合串格式化：与面板共用一份（面板要用同一套判断关闭键）
import {
  comboLabel,
  comboFromEvent,
  checkPanelCloseKey,
} from "./hotkeys.js";
// 悬浮预览的内容口径与面板共用（定位各自实现：主界面四个方向试，面板只上下二选一）
import {
  createPreviewBox,
  fillFiles,
  guardPreviewText,
  hasMoreToPreview,
  pickSlot,
  resetPreviewBox,
} from "./preview.js";

const appWindow = getCurrentWindow();

// ---------------------------------------------------------------------------
// 前端错误上报：JS 异常、未处理的 Promise 拒绝、console.error → Rust 日志。
//
// 2.1.10 的教训：WebView OOM 白屏后日志一片空白——渲染进程里发生的一切
// Rust 的 panic 钩子根本看不到。这个上报通道是排查前端侧问题的唯一线索。
//
// 防递归：reportFrontend 自身绝不再调 console.error（内部全 try/catch 吞掉），
// 否则上报失败→console.error→再上报→死循环。
// ---------------------------------------------------------------------------
// 启动早期 IPC 没就绪时，连「上报日志」本身都会失败 —— 最需要日志的那几秒反而一片
// 空白（2026-12-16 实测：首次启动降级成实底，日志里没有任何前端 ERROR）。
// 失败的上报先入队，IPC 通了由 flushFrontendLogBacklog 补发。上限 200 条，
// 免得 IPC 永久不可用时队列无限增长。
const frontendLogBacklog = [];
const FRONTEND_LOG_BACKLOG_MAX = 200;
let frontendLogFlushing = false;
function queueFrontendLog(entry) {
  if (frontendLogBacklog.length >= FRONTEND_LOG_BACKLOG_MAX) frontendLogBacklog.shift();
  frontendLogBacklog.push(entry);
}
async function flushFrontendLogBacklog() {
  if (frontendLogFlushing) return; // 同一时刻只跑一条补发链，避免并发 shift 漏条目
  frontendLogFlushing = true;
  try {
    while (frontendLogBacklog.length) {
      const entry = frontendLogBacklog[0];
      try {
        await invoke("frontend_log", entry);
      } catch {
        return; // 还不通就留着，下次再试
      }
      frontendLogBacklog.shift();
    }
  } finally {
    frontendLogFlushing = false;
  }
}

function reportFrontend(level, tag, msg) {
  const entry = {
    // 统一大写：调用点历史上混用了 "warn" / "WARN" / "ERROR"，检索日志时
    // 只搜大写会漏掉小写的那几条（审查 O2）。入口收口比逐个改调用点可靠 ——
    // 新写的调用忘了规范也不会再分叉。
    level: String(level).toUpperCase(),
    tag,
    msg: String(msg).slice(0, 2000),
  };
  try {
    invoke("frontend_log", entry)
      .then(() => {
        // 通道通着，顺手把之前积压的补发掉（不 await，绝不阻塞调用方）
        if (frontendLogBacklog.length) void flushFrontendLogBacklog();
      })
      .catch(() => queueFrontendLog(entry));
  } catch {
    // 启动早期 Tauri 注入未就绪时 invoke 会直接抛；同样先入队，等 IPC 通了补发
    queueFrontendLog(entry);
  }
}

/**
 * 启动期的调用：失败 / 超时就退避重试，并记录每次失败与最终结果。
 *
 * 为什么需要：启动瞬间前端脚本可能早于 IPC 通道就绪就跑起来（WebView2 冷启动更慢）。
 * 旧代码把一次失败当成了永久结论 —— `effect_info` 失败给 body 挂上 tier-solid 且
 * 再也不摘、`get_settings` 失败就带着空配置把设置页画成全关。2026-12-16 首次开机
 * 实测到的正是这个状态，只有重启才恢复。启动期的调用必须等到 IPC 就绪为止。
 */
async function withBootRetry(fn, label, { attempts = 6, timeoutMs = 1500 } = {}) {
  let lastErr;
  for (let n = 1; n <= attempts; n++) {
    try {
      const timeout = new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`timeout ${timeoutMs}ms`)), timeoutMs)
      );
      const res = await Promise.race([fn(), timeout]);
      if (n > 1) reportFrontend("INFO", "boot", `invoke.retry.ok cmd=${label} attempt=${n}`);
      return res;
    } catch (e) {
      lastErr = e;
      reportFrontend("WARN", "boot", `invoke.fail cmd=${label} attempt=${n}/${attempts} err=${e}`);
      if (n < attempts) await new Promise((r) => setTimeout(r, 150 * n));
    }
  }
  throw lastErr;
}

window.addEventListener("error", (e) => {
  // 资源加载失败（img/script/link）与 JS 运行时错误都在这里
  const what = e.target && e.target !== window
    ? `资源加载失败: ${e.target.tagName || "?"} ${(e.target.src || e.target.href || "")}`
    : `${e.message} @ ${e.filename}:${e.lineno}:${e.colno}`;
  reportFrontend("ERROR", "window.onerror", what);
});
window.addEventListener("unhandledrejection", (e) => {
  const r = e.reason;
  reportFrontend("ERROR", "unhandledrejection", r instanceof Error ? `${r.message}\n${r.stack || ""}` : String(r));
});
{
  const origError = console.error.bind(console);
  console.error = (...args) => {
    origError(...args);
    reportFrontend(
      "ERROR",
      "console.error",
      args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack || ""}` : String(a))).join(" ")
    );
  };
}

/** 材质档位 → 实际可用的圆角上限（由 Rust 端判定，前端不自行猜测） */
const TIER_CLASS = {
  "system-backdrop": "tier-system-backdrop",
  mica: "tier-mica",
  acrylic: "tier-acrylic",
  solid: "tier-solid",
};

// 全局状态
// 轻量索引：**只存 `{id, kind}`**，不存预览/文件清单（代码审查 P2-1）。
//
// 列表渲染走 `wl`（窗口 API），这份数据只服务三件事：状态栏计数、文件类条目的
// 失效检测（需要全量 id）、本地删除后同步。以前它是「全量 HistoryItem」，
// 1000 条约几百 KB，每次变更还要整表重拉。
let items = [];
let currentView = "history";

/**
 * 视图与设置页标签的"会话内记忆"。
 *
 * 为什么需要：低占用模式会**销毁并重建**主窗口（省内存），重建时页面会重新加载，
 * JS 状态全部丢失 —— 用户明明在「设置 → 外观」，回来却变成首页。
 * 存在 `sessionStorage` 而不是 config：它只该跨"窗口重建"，不该跨"程序重启"。
 */
const VIEW_KEY = "qingtie.view";
const TAB_KEY = "qingtie.settingsTab";
function rememberView() {
  // 用 localStorage 而不是 sessionStorage：低占用释放会**销毁 WebView**，
  // 重建时是一个新的浏览会话，sessionStorage 会被清空（实测就是这么丢的）。
  try {
    localStorage.setItem(VIEW_KEY, currentView);
    localStorage.setItem(TAB_KEY, settingsTab);
  } catch {}
}
/** 启动时把上次的视图/标签恢复回来；值不认识就回首页，避免出现空白页。 */
function restoreView() {
  let v = "history";
  let tab = "general";
  try {
    v = localStorage.getItem(VIEW_KEY) || "history";
    tab = localStorage.getItem(TAB_KEY) || "general";
  } catch {}
  // 用导航项校验，不依赖 `titles`（它在模块里定义得比这里晚，取用会踩 TDZ）
  const views = [...document.querySelectorAll(".nav-item")].map((n) => n.dataset.view);
  if (views.length && !views.includes(v)) v = "history";
  currentView = v;
  settingsTab = tab;
  document
    .querySelectorAll(".nav-item")
    .forEach((n) => n.classList.toggle("is-active", n.dataset.view === v));
}

// 批量删除：由右键菜单进入。进入后点击条目即切换选中（不再复制回剪贴板），
// 顶部搜索栏让位给选中操作条（见 index.html 的 .selectbar）。
let selectMode = false;
const selectedIds = new Set();
let query = "";
let settings = null; // 后端配置（get_settings）

// 设置页当前激活的分类。改这个变量只会影响「下次渲染时显示哪一组」，
// 切换标签后重新 settingsHtml() + bindSettings() 即可（见 bindSettings 里的标签点击）。
let settingsTab = "general";

// 「切换时记住位置」用：设置页各栏目记 scrollTop（像素）；列表页各记**锚点**
// （{ id, dy } —— 虚拟窗口要按 id 对齐数据，单记像素会「中间被当成顶部」）。
// 只在设置开关打开时读写；关掉时清空，行为回到「换内容回顶部」。
const viewScrollMemo = new Map(); // 视图名 / "tab:<栏目>" → scrollTop 像素
const viewAnchorMemo = new Map(); // 列表视图 → { id, dy } | null（null = 当时在顶部）
// 本次切换要恢复到的位置。null = 不恢复（正常回顶部）。
// 由 bindNav / 设置页标签点击写入，由 render 的收尾处消费并清空。
let pendingScrollRestore = null;
/**
 * 本次切换要还原到的**目标视图自己的**锚点（位置 + 那条的 id）。
 *
 * 为什么不能只记像素：列表是虚拟窗口，数据从 `from` 开始取。只还原 scrollTop
 * 会让视口停在中间、数据仍从第 0 条开始 —— 表现就是「切回来中间被当成顶部」。
 * 为什么是「各记各的」：旧实现把**离开的页面**的锚点带到新页面，导致切回历史时
 * 按别的页面的条目定位，位置总是偏一点（2026-12-16 用户实测「切换后上滑一点」）。
 */
let pendingAnchor = null;

// 更新检查结果。Rust 在启动时会自检一次并（有新版本时）推 update-available；
// 前端其余时候只读缓存（update_state），**只有用户点按钮才重新联网**。
let updateInfo = null;
// 下载进度。存成模块状态是为了「切走再切回来」时还能把进度条画回去。
let dlState = { running: false, percent: 0, error: "" };

/** 窗口圆角上限（后端按材质档位下发，Win10 acrylic = 20px） */
let maxRadius = 20;

async function applyEffectInfo() {
  let info;
  try {
    info = await withBootRetry(() => invoke("effect_info"), "effect_info");
  } catch (e) {
    // 重试耗尽才按兜底处理（正常不会走到：IPC 恢复后由更早的调用把日志补发出去）
    reportFrontend("ERROR", "ui", `effect_info.failed err=${e}`);
    document.body.classList.add("tier-solid");
    document.getElementById("effect-debug").textContent =
      "读取材质档位失败（按 solid 处理）：" + e;
    return;
  }

  // **先摘旧档位类再挂新的**：classList.add 只增不减，一旦挂过 tier-solid（或重复
  // 调用换了档位），CSS 里旧规则仍命中、solid 永远赢 —— 之后怎么切高级材质都是
  // 实底，只能重启（2026-12-16 实测）。
  for (const cls of Object.values(TIER_CLASS)) document.body.classList.remove(cls);
  document.body.classList.add(TIER_CLASS[info.tier] || "tier-solid");

  maxRadius = info.tier === "system-backdrop" ? 12 : Math.min(info.maxRadius || 20, 20);
  // 圆角模式在启动时就同步，避免首帧闪一下模糊或直角
  applyRoundMode(info.round);

  document.getElementById("effect-debug").textContent =
    `build ${info.build} · tier ${info.tier} · radius ${maxRadius}px`;
  reportFrontend(
    "INFO",
    "ui",
    `effect_info.ok tier=${info.tier} build=${info.build} round=${!!info.round}`
  );
}

function applyTheme(dark) {
  const wasDark = document.body.classList.contains("dark");
  document.body.classList.toggle("dark", !!dark);
  syncThemeToggleLabel();
  applyThemeDependentAlpha(wasDark, !!dark);
}

/**
 * 把浓度同步到设置页滑块：值 + 读数 + 自绘轨道的已填充比例（--fill）。
 * 滑块不在页面上时静默跳过 —— 深浅切换的后台路径也走这里。
 *
 * 之前有四处各自 `el.value = …; lab.textContent = …`，自绘轨道引入 --fill 后
 * 每处还得再多写一行，按「同一逻辑只留一份」收拢。
 */
function setMaterialSlider(v) {
  const el = document.getElementById("set-material");
  const lab = document.getElementById("material-val");
  if (el) {
    el.value = String(v);
    el.style.setProperty("--fill", `${v}%`);
  }
  if (lab) lab.textContent = `${v}%`;
}

/**
 * 深色自动加浓此刻是否在「接管」浓度：
 * 深色 + 高级材质 + 开关打开，三者齐了才接管。接管时滑条改的是
 * `settings.darkAlpha`（深色专属值），日常浓度（浅色用）原封不动。
 *
 * 可传一份快照（设置页渲染时手里那份就是 `s`），不传就用模块级 `settings`。
 */
function darkBoostActive(s = settings) {
  return (
    document.body.classList.contains("dark") &&
    !!s?.roundMode &&
    s.autoAlphaDark !== false
  );
}

/**
 * 此刻**应该**生效的浓度 —— 全局唯一判定入口。
 *
 * 涉及三条线，各写一份必然对不上：
 *   · `materialAlpha`：用户日常调的那一档（浅色用）；
 *   · `darkAlpha`：深色专属值（默认 100；用户在深色下拖过滑条就是那个值）；
 *   · `autoAlphaDark`：深色自动加浓开关。
 * 深色 + 高级材质 + 开关打开 → 用深色值，否则用日常值。
 */
function effectiveAlpha(s = settings) {
  return darkBoostActive(s)
    ? (s?.darkAlpha ?? 100)
    : (s?.materialAlpha ?? 35);
}

/**
 * 把「应该生效的浓度」落到界面：CSS 变量 + 设置页滑块与读数。
 *
 * 开关深色加浓、切深浅色、切高级材质**三条路径都走这里**。
 * 之前各处各写一份，结果「打开自动加浓」那条漏了应用：关掉会还原成日常值，
 * 再打开却停在日常值不动，非得再切一次深浅色才回到深色值（用户实测）。
 * 状态来自 `settings`，所以只要重新算一遍就必然自洽 —— 不需要再记「上一次是
 * 哪个模式」之类的中间态。
 */
function syncEffectiveAlpha() {
  const v = effectiveAlpha();
  applyGlassAlpha(v);
  setMaterialSlider(v);
}

/**
 * 深浅切换时把浓度连带刷新一遍。
 *
 * 深色下窗口后面往往是亮壁纸，同一浓度的色层压不住 —— 所以要有一套「深色专属
 * 浓度」（默认 100，也允许用户自己调）。这里只负责**在主题真的变了时重算一次**，
 * 用哪一档由 `effectiveAlpha` 判定。启动时 `applyTheme` 也会被调，那时不用整。
 */
function applyThemeDependentAlpha(wasDark, isDark) {
  // ⚠ 不再「深浅没变就跳过」：浓度还依赖 `body.round` / `body.tier-solid`，
  // 这两者可能在别的路径上被改过。重算是一次纯赋值，幂等且便宜 ——
  // 一旦漏算，窗口就会一直停在错的浓度上（看起来正是「材质没生效」）。
  void wasDark;
  void isDark;
  syncEffectiveAlpha();
}

/// 侧栏那个切换按钮的文案跟着当前深浅变：深色时写「浅色」，点了就去浅色。
/// 放在 applyTheme 里统一刷，跟随系统变化、手动切换都不会出现「写着深色其实已是深色」。
function syncThemeToggleLabel() {
  const el = document.getElementById("theme-toggle-label");
  if (el) el.textContent = document.body.classList.contains("dark") ? "浅色" : "深色";
}

/// 设置页三选一的高亮。存在才动 —— 侧栏按钮与设置页可能不同时可见，
/// 用同一个函数刷新，两边就不会各刷各的、各说各话。
function markThemeSeg(mode) {
  const seg = document.getElementById("set-theme");
  if (!seg) return;
  seg.querySelectorAll("button[data-theme]").forEach((b) =>
    b.classList.toggle("on", b.dataset.theme === mode)
  );
}

/// 切换主题模式的**唯一入口**：侧栏快捷按钮与设置页三选一都走这里。
///
/// 同步关系是单向收敛的：手动点了任何一边 → 模式落到 light/dark（脱离 system），
/// 设置页选中项与侧栏文案一起更新；只有选了「系统」才重新跟随 Windows，
/// 此时侧栏按钮仍按**当前实际深浅**显示它点了会去哪边。
async function setThemeMode(mode) {
  try {
    await invoke("set_theme_mode", { value: mode });
  } catch (e) {
    // 不能静默：最常见的原因是跑着旧二进制（改了 Rust 没重新编译），
    // 命令根本不存在，用户看到的就是「点了没反应」。
    toast("主题未切换，请重试");
    console.error("set theme mode failed", e);
    return;
  }
  settings = { ...(settings || {}), themeMode: mode };
  await applyThemeMode(mode);
  markThemeSeg(mode);
  // 明确回一句。侧栏那个按钮只把文字换成「下一档」，点完看不出到底切成了什么；
  // 深色下材质浓度还会跟着变，更需要一句「已切换」把因果讲清楚。
  toast(
    mode === "system"
      ? "已跟随系统主题"
      : `已切换到${mode === "dark" ? "深色" : "浅色"}模式`
  );
}

/// 侧栏深浅色快捷切换：当前是深就切浅、是浅就切深。
/// 只落 light/dark 两档 —— 「系统」是另一回事，留在设置 → 通用里选。
function bindThemeToggle() {
  const btn = document.getElementById("theme-toggle");
  if (!btn) return;
  syncThemeToggleLabel();
  btn.addEventListener("click", async () => {
    const mode = document.body.classList.contains("dark") ? "light" : "dark";
    try {
      await setThemeMode(mode);
    } catch (e) {
      console.error("set theme mode failed", e);
    }
  });
}

/**
 * 应用主题模式：浅色/深色直接钉住，system 才跟系统。
 *
 * 窗口主题在 Rust 侧已按设置钉好（`effects::apply_theme_mode`，启动时与切换时各一次），
 * 前端只负责把 `body.dark` 同步到位 —— 三档共用同一条 onThemeChanged 链路，
 * 所以手动钉住时系统主题变化不会再影响界面。
 */
async function applyThemeMode(mode) {
  // 记录「用户点了什么」—— 材质类问题只能靠操作序列定位。
  // 之前排查「材质不恢复」，日志里只有「材质应用完成」，看不出是谁触发的。
  reportFrontend("INFO", "ui", `theme.mode value=${mode}`);
  if (mode === "light") return applyTheme(false);
  if (mode === "dark") return applyTheme(true);
  // system：三个来源互相校验，并写一条日志（只靠猜已经错了好几轮）。
  //   · Rust 读注册表 AppsUseLightTheme —— 系统设置的权威值，**也是材质侧
  //     唯一用的那个值**（`effects::is_dark_now`）；
  //   · `appWindow.theme()` —— Tauri 的窗口主题；实测会滞后/给反
  //     （tao 的 ThemeChanged 日志里出现过 "Light" 而注册表是深色）；
  //   · `prefers-color-scheme` —— WebView2 自己的判断（实战项目反馈不可靠）。
  const rust = await invoke("theme_is_dark").catch((e) => {
    reportFrontend("warn", "ui", `theme.detect fail=${e}`);
    return null;
  });
  const winTheme = await appWindow.theme().catch(() => null);
  const mq = window.matchMedia("(prefers-color-scheme: dark)").matches;
  reportFrontend(
    "INFO",
    "ui",
    `theme.detect rust=${rust} window=${winTheme} mq=${mq}`
  );
  // **优先用 Rust 那一路**（注册表）。CSS 与窗口材质必须同一个来源，
  // 否则会出现「CSS 深色、backdrop 还是浅色」—— 看起来正是
  // 「深色不跟随 / 材质不应用」。窗口主题只在 Rust 拿不到值时兜底。
  // 材质：`set_theme_mode`（Rust）已同步 `refresh_after_theme_switch`，
  // 这里再 `refresh_material` 会二次值切换下发（多余 DWM 重建）。只改 CSS。
  if (rust !== null) applyTheme(rust);
  else if (winTheme === "dark" || winTheme === "light") applyTheme(winTheme === "dark");
  else applyTheme(mq);
}

/**
 * 系统深浅变化的**唯一入口**：由 Rust 侧轮询探测后推送（事件 `system-theme-changed`）。
 *
 * 为什么不用 `prefers-color-scheme`：实测系统是深色时它给 false（WebView2 上不可靠），
 * 而窗口 theme 事件在 tao 层也不一定派发。Rust 侧读注册表是唯一可信来源。
 * 材质由 Rust 的 ThemeChanged / 看门狗负责；这里只同步 CSS 与浓度。
 */
listen("system-theme-changed", (ev) => {
  if (settings?.themeMode !== "system") return;
  applyTheme(!!ev.payload);
  syncEffectiveAlpha();
  reportFrontend("INFO", "ui", `theme.changed dark=${!!ev.payload}`);
  // 材质只由 Rust 的 ThemeChanged / 看门狗负责（值切换重建）。
  // 这里再 invoke set_theme_mode / refresh_material 会重复写配置、重复下发，
  // 和「无感」冲突；前端只同步 CSS 与浓度。
});

/**
 * 材质浓度 → 控制 CSS 层 --glass-alpha（窗口主体的不透明度）。
 *
 * 为什么不再调 Rust 的 tint：SetWindowRgn 对 acrylic 无效，acrylic 恒为矩形，
 * 四角切不掉。把 acrylic 的 tint 压到 8%（只提供模糊）后，四角的矩形残留几乎
 * 看不见；窗口的明暗改由 CSS 这一层负责，浓度也就可以在这里实时调。
 */
function applyGlassAlpha(pct) {
  // 与后端 ALPHA_MIN / ALPHA_MAX 一致：1–100 无极，两端都是真极端。
  // 表面层（卡片 / 侧栏 / 控件底）由 CSS 的 --mat-k 跟着一起收敛，
  // 否则底透了、卡片还是 68% 白，「拉到 1 不够极端」。
  const a = Math.max(1, Math.min(100, Number(pct) || 0)) / 100;
  // **四种档位四条曲线**（一套值伺候不了，历史上已经因此坏了两处）：
  //   · 兜底档（tier-solid，没有系统材质）：必须接近不透明，否则直接看见桌面；
  //     但仍留 85%–100% 的可调区间 —— 原来这里直接 return，滑块等于失效。
  //   · 开高级材质（浅色）：**0.02 + 0.45×浓度** —— 1% 是通透的玻璃，
  //     **80% ≈ 0.38、95% ≈ 0.45 才是那种「薄雾感」**（用户指定这个区间），
  //     100% 略过一点。全程线性、无极，每 1% 都有变化。
  //   · 开高级材质（深色）：0.06 + 0.86×浓度 —— 深色需要更厚才压得住桌面，
  //     1% 保留一点深色底，配合 `.app` 的 brightness(0.72) 防止透上来发白。
  //   · 关高级材质：没有模糊可看，浓度就是「窗口有多实」，直通即可。
  const solid = document.body.classList.contains("tier-solid");
  const on = document.body.classList.contains("round");
  const dark = document.body.classList.contains("dark");
  const v = solid
    ? 0.85 + 0.15 * a
    : on
      ? dark
        ? 0.06 + 0.86 * a
        : 0.02 + 0.45 * a
      : a;
  document.documentElement.style.setProperty("--glass-alpha", String(v));
  // 排障：浓度是"材质看不见"的常见元凶（CSS 层太厚就把背后的模糊盖死了）。
  // 每次重算都记一行，和 Rust 侧的材质日志对时间戳即可判断是哪一层的问题。
  reportFrontend(
    "INFO",
    "ui",
    `material.alpha value=${v.toFixed(3)} pct=${Math.round(a * 100)} advanced=${on} solid=${solid} dark=${dark}`
  );
}

/**
 * 把浓度同步进模块级 `settings`（界面渲染读它）。
 *
 * 两个模式各记一档，所以要写的是**当前模式**那一档；
 * `materialAlpha` 是「当前生效值」，滑块与读数都读它，一并更新。
 */
function syncAlphaToSettings(v) {
  if (!settings) return;
  settings.materialAlpha = v;
  if (settings.roundMode) settings.alphaRound = v;
  else settings.alphaStraight = v;
}

/**
 * 高级材质（代码里沿用历史名 `round` / `roundMode`，改字段名要迁配置，故只改文案）：
 * **圆角 + 不用系统模糊**。
 *
 * Win10 的 acrylic 由 DWM 合成、恒为矩形，裁不掉圆角，所以「圆角 + 系统模糊」
 * 必然在四角留下一圈矩形残留。两种模式各自规避这个矛盾：
 *   - 开（圆角）：Rust 侧清掉 accent（无系统 blur），窗口为纯透明 layered
 *     窗口 → 四角真透明、100% 干净；
 *   - 关（直角）：保留系统 blur，窗口改用直角 → 窗口矩形与 acrylic 完全吻合，
 *     同样没有任何残留。
 * 这里只负责 CSS 侧：窗口圆角开关 + 圆角模式下的主体加厚（见 body.round）。
 */
function applyRoundMode(on) {
  document.body.classList.toggle("round", !!on);
  // 圆角的归属变了（语义反转后）：
  //   · **开高级材质** → 窗口上有系统材质。Win11 的系统圆角与 backdrop 不冲突，
  //     保留圆角；Win10 的 acrylic 恒为矩形，给它圆角会在四角露出矩形残影，
  //     所以那一档只能用直角 —— 这是平台限制，不是取舍。
  //   · **关** → 窗口是无材质的透明 layered，圆角完全由我们自己画，干净。
  const acrylic = document.body.classList.contains("tier-acrylic");
  document.documentElement.style.setProperty("--radius", (on && acrylic ? 0 : maxRadius) + "px");
}

/** 上一次的最大化状态；null = 还没同步过 */
let lastMaxState = null;

/** 卡片底色对比开关：只切 body 上的 class，卡片通过 --card-bg 自动跟随。
 *  偏好本身存在配置里（`set_card_glass`），这里只负责观感。 */
function applyCardGlass(on) {
  document.body.classList.toggle("cards-plain", !on);
}

/** 最大化 ↔ 还原：图标与提示词跟随窗口状态（需求 #6） */
async function syncMaxState() {
  const maxBtn = document.getElementById("btn-maximize");
  if (!maxBtn) return;
  const max = await appWindow.isMaximized().catch(() => false);
  // 只在状态**真的变了**时记 —— 它在每次 Resized 都会跑，拖动窗口时会狂刷日志，
  // 把真正有用的操作序列淹掉。
  if (lastMaxState !== max) {
    lastMaxState = max;
    reportFrontend("INFO", "ui", `窗口最大化 → ${max ? "是" : "否"}`);
  }
  maxBtn.classList.toggle("is-max", max);
  maxBtn.title = max ? "还原" : "最大化";
}

/** 真正执行关闭：按「关闭时清理缓存 + 退出前提醒」决定要不要先确认。 */
function doCloseWindow() {
  if (settings && settings.cleanOnClose && settings.cleanConfirmExit) {
    openExitModal();
  } else {
    appWindow.close().catch((err) => toast("无法关闭窗口，请重试"));
  }
}

function bindWindowControls() {
  const guard = (label, p) =>
    p.catch((err) => toast(label + "未保存，请重试"));
  document.getElementById("btn-minimize").onclick = () =>
    guard("最小化", appWindow.minimize());
  document.getElementById("btn-maximize").onclick = () =>
    guard("最大化", appWindow.toggleMaximize());
  document.getElementById("btn-close").onclick = () => {
    // 首次关闭先问一次「后台运行 / 直接退出」（问过就不再问，见 firstrun-close 弹窗）
    if (settings && !settings.askedTrayOnClose) {
      const ask = document.getElementById("firstrun-close");
      if (ask) {
        ask.hidden = false;
        return;
      }
    }
    // 「关闭时清理缓存」+「退出前弹窗提醒」都开启时，先确认再退出（需求 #2）
    doCloseWindow();
  };

  // 窗口尺寸变化时同步图标
  appWindow.onResized(() => syncMaxState());
  // 从最小化 / 托盘恢复时尺寸未必变化 → onResized 不触发，图标会停在旧状态，这里补一次。
  // 刻意不在这里重放材质浓度/圆角模式：它们是「即时生效」的（改设置页当场就应用了），
  // 在聚焦时重设样式变量纯属多余，还有概率引起一次重绘闪烁。
  appWindow.onFocusChanged(({ payload: focused }) => {
    if (focused) syncMaxState();
  });
  syncMaxState();
}

/**
 * 悬浮态防残留。
 *
 * Chromium 的 `:hover` 是引擎内部状态，只在收到**真实鼠标移动**时才重算。窗口最小化
 * 或隐藏到托盘时，WebView 收不到 WM_MOUSELEAVE，于是「最小化前光标停着的那个元素」
 * 会一直保持 `:hover` —— 从任务栏/托盘恢复后，右上角那几个窗口按钮就带着背景色，
 * 直到鼠标真的动一下才消失。
 *
 * 做法：窗口失焦时给 `<html>` 挂上 `.hovers-off`，CSS 里所有 `:hover` 规则都写在
 * `html:not(.hovers-off)` 之下，于是整体被屏蔽；等鼠标真的在本窗口里移动/按下之后
 * 再摘掉 —— 那时 Chromium 会按新坐标重算 hover，得到的才是真实结果。
 *
 * 注意：只在**失焦**时挂载、不在聚焦时挂载。因为点击窗口的 `mousedown` 早于 `focus`，
 * 若在 focus 时挂载，会出现「先摘掉又挂上」→ hover 再也不亮。
 */
function bindHoverGuard() {
  const html = document.documentElement;
  const off = () => html.classList.add("hovers-off");
  const on = () => html.classList.remove("hovers-off");

  appWindow.onFocusChanged(({ payload: focused }) => {
    if (!focused) off();
  });
  window.addEventListener("mousemove", on, { passive: true });
  window.addEventListener("mousedown", on, { passive: true });
  document.addEventListener("mouseleave", off);
  on();
}

// 自定义拖动（不用系统移动循环，避免 Win10 acrylic 的幽灵窗口 & 拖动变色）
function bindDrag() {
  const bar = document.querySelector(".titlebar");
  if (!bar) return;
  bar.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    if (e.target.closest(".window-controls")) return; // 窗口按钮不参与拖动
    invoke("drag_start").catch((err) => console.error("drag failed", err));
  });
  // 双击标题栏空白处 → 最大化/还原
  bar.addEventListener("dblclick", (e) => {
    if (e.target.closest(".window-controls")) return;
    appWindow.toggleMaximize().catch(() => {});
  });
}

// 窗口缩放热区：系统缩放循环在 Win10 acrylic 下无法节流（缩放滞后），
// 改由边缘热区触发自定义缩放（Rust 侧 SetCapture + 16ms 节流）
function bindResize() {
  const maxed = () =>
    document.getElementById("btn-maximize")?.classList.contains("is-max");
  document.querySelectorAll(".rz").forEach((el) => {
    el.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || maxed()) return;
      e.preventDefault();
      invoke("resize_start", { edge: Number(el.dataset.edge) }).catch((err) =>
        console.error("resize failed", err)
      );
    });
  });
}

// ---------------------------------------------------------------------------
// 退出确认弹窗（需求 #2）
// ---------------------------------------------------------------------------

function openExitModal() {
  const modal = document.getElementById("exit-modal");
  const includePinned = settings && settings.cleanIncludePinned;
  document.getElementById("exit-modal-text").textContent = includePinned
    ? "将清理全部缓存（含置顶/收藏），确定退出？"
    : "将清理缓存（保留置顶/收藏），确定退出？";
  modal.hidden = false;
}

function bindExitModal() {
  const modal = document.getElementById("exit-modal");
  document.getElementById("exit-cancel").onclick = () => {
    modal.hidden = true;
  };
  document.getElementById("exit-confirm").onclick = async () => {
    modal.hidden = true;
    try {
      await invoke("exit_app");
    } catch (e) {
      toast("退出失败，请重试");
    }
  };
}

// ---------------------------------------------------------------------------
// 清空全部历史确认弹窗
// ---------------------------------------------------------------------------

// 后端的 clear_all() 是 hist.clear()，没有任何豁免 —— 置顶与收藏也会一并删掉，
// 且磁盘上的内容文件同时被删除，无法恢复。原先这个按钮点了就直接清空、连提示都没有，
// 一次误触就是整库没了，所以这里补上二次确认，并把条数与影响范围如实写明。
async function openClearAllModal() {
  // 长时间会话里索引可能落后（新内容靠事件补、删除靠本地 filter）；清空是
  // 不可恢复操作，打开前拉一次全量索引，条数才说得准。
  try {
    items = await invoke("list_item_ids");
  } catch {
    /* 拉取失败就用现有索引，总比不弹窗好 */
  }
  const n = items.length;
  if (n === 0) {
    toast("没有可清空的内容");
    return;
  }
  document.getElementById("clear-all-modal-text").textContent =
    `共 ${n} 条，含置顶与收藏，此操作不可撤销。`;
  document.getElementById("clear-all-modal").hidden = false;
}

// 弹窗是 index.html 里的常驻元素（不在 #view 内），所以只在这里绑一次；
// 设置页那个按钮只负责把弹窗打开 —— 这样切分类标签重绘时不会丢绑定。
function bindClearAllModal() {
  const modal = document.getElementById("clear-all-modal");
  document.getElementById("clear-all-cancel").onclick = () => {
    modal.hidden = true;
  };
  document.getElementById("clear-all-confirm").onclick = async () => {
    modal.hidden = true;
    try {
      await invoke("clear_all");
      items = [];
      render();
      toast("已清空全部历史");
    } catch (e) {
      toast("清空失败，请重试");
    }
  };
}

// ---------------------------------------------------------------------------
// 清空「已失效」的文件条目
//
// 失效 = 条目里引用的原文件被移动 / 改名 / 删除，这条记录**永远贴不出来**，
// 属于净负资产：留着占地方，每次渲染还多查一次存在性。
//
// 为什么不给「手动改路径」：那条路要文件选择器、多路径编辑、路径校验，还要覆盖
// 加密的 files_path 并刷新 preview —— 成本很高，而收益只有一个：文件挪了位置还想
// 复用这条历史。可用户重新复制一次那批文件只要两三秒，比走完这套流程快得多，
// 而且「改完指向另一批文件」本质上已经是新条目了，留着旧的时间戳反而是误导。
// 真正需要的是「把死的清掉」，不是「把死的救活」。
//
// 判定完全复用 check_files_alive（给一批 id、返回失效的那些），只是把 id 的来源
// 从「当前视图」换成「全部文件条目」，不为这件事新增后端命令。
// ---------------------------------------------------------------------------

let clearMissingIds = [];

async function openClearMissingModal() {
  // 同上：靠现有索引可能漏掉新复制的条目，先拉一次再筛
  try {
    items = await invoke("list_item_ids");
  } catch {
    /* 失败就按现有索引来 */
  }
  const ids = items.filter((i) => i.kind === "files").map((i) => i.id);
  if (ids.length === 0) {
    toast("没有文件条目");
    return;
  }
  let dead;
  try {
    // 只做 exists()，不读内容 —— 几百条也是毫秒级
    dead = await invoke("check_files_alive", { ids });
  } catch (e) {
    toast("检测失败，请重试");
    return;
  }
  if (dead.length === 0) {
    toast("没有已失效的条目");
    return;
  }
  clearMissingIds = dead;
  document.getElementById("clear-missing-modal-text").textContent =
    `共 ${dead.length} 条记录的原文件已不存在，无法再粘贴。此操作不可撤销。`;
  document.getElementById("clear-missing-modal").hidden = false;
}

// ── 删除文件条目时的「本地文件」确认窗 ────────────────────────────────────
// 删除对象是用户磁盘上的真实文件，所以：
//   · 只在设置里开了「删除时同时删本地文件」之后才可能弹（默认关，文件不被动）
//   · 每次删除都弹，不做「不再询问」——误点一次就是真删了一次
//   · 文案必须写清「几个文件 + 用什么方式」，回收站与永久删除的后果完全不同
let purgeResolve = null;

/// 三态返回，**不能再是布尔**：
///   `"purge"`  用户确认连本地文件一起处理
///   `"records"` 无需处理文件，只删记录（设置没开 / 没有文件条目 / 文件全失效）
///   `"abort"`  用户在确认框点了取消 → **整个删除中止**
///
/// 旧版只有 true/false，`false` 同时表示「不删文件」和「用户取消」，调用方一律
/// 继续删记录 —— 于是点「取消」后条目照样消失，还弹「已删除 N 项」，而文件没动
/// （实测反馈）。破坏性操作里「取消」必须是全取消，不能退化成「换个删法」。
///
/// **入参是 id 列表，不是条目对象**：批量删除的选中项来自渲染卡片（`wlState`），
/// 前端另有一份 `{id, kind}` 轻量索引（`items`）。两份数据源的同步只要断一次
/// （启动加载失败、清理后未刷新、空视图误清），这里就会判成「没有文件条目」
/// → 不弹确认框 → 关联的本地文件静默不删（代码审查 F1，与 `e70a802` 同类）。
/// 改为按 id 回查后端真源：前端索引再过期，这条破坏性路径也不受影响。
async function askPurgeFiles(ids) {
  const enabled = !!settings?.deleteFilesWithItem;
  // 不依赖后端的三条判断（设置关 / 空选 / 重入）先走一遍，省掉白跑的探针 IPC。
  // 决策本身在 `purge-decision.js`，那里有单测钉住每个分支 —— 这段逻辑历史上
  // 静默错过三次，靠手测抓不住（审查 T1）。
  const pre = decidePurgeAction({
    enabled,
    idsCount: ids.length,
    busy: !!purgeResolve,
    probe: null,
  });
  if (pre.action !== "probe") return pre.action;

  let probe;
  try {
    probe = await invoke("probe_purge_targets", { ids });
  } catch (e) {
    // 探针失败**不能**当成「没有文件」——那正是静默跳过删除。
    // 按「可能有文件」处理：多问一句的代价，远小于该删的没删。
    reportFrontend("warn", "purge", "探针失败：" + e);
    probe = { files: ids.length, alive: ids.length };
  }
  const { action, reason } = decidePurgeAction({
    enabled,
    idsCount: ids.length,
    busy: false,
    probe,
  });
  // 关联文件全都不在了：没有可删的东西，按普通删除走
  if (reason === "all-missing") toast("关联的本地文件已不存在，只删除记录");
  if (action !== "ask") return action;

  const perm = !!settings.deleteFilesPermanent;
  const tail = perm ? "（不可恢复）" : "（之后可从回收站还原）";

  document.getElementById("purge-modal-text").textContent =
    `将处理 ${probe.alive} 条文件记录对应的本地文件${tail}。`;
  document.getElementById("purge-confirm").textContent = perm ? "永久删除" : "移入回收站";
  document.getElementById("purge-modal").hidden = false;
  return new Promise((resolve) => {
    purgeResolve = resolve;
  });
}

function bindPurgeModal() {
  const modal = document.getElementById("purge-modal");
  const done = (v) => {
    modal.hidden = true;
    // 先清空再 resolve：避免回调里再次弹窗时旧的 resolve 被覆盖
    const r = purgeResolve;
    purgeResolve = null;
    r?.(v);
  };
  document.getElementById("purge-cancel").onclick = () => done("abort");
  document.getElementById("purge-confirm").onclick = () => done("purge");
}

// 与清空全部历史弹窗同理：常驻元素，只绑一次，切分类重绘不会丢绑定
function bindClearMissingModal() {
  const modal = document.getElementById("clear-missing-modal");
  document.getElementById("clear-missing-cancel").onclick = () => {
    modal.hidden = true;
    clearMissingIds = [];
  };
  document.getElementById("clear-missing-confirm").onclick = async () => {
    modal.hidden = true;
    const ids = clearMissingIds;
    clearMissingIds = [];
    if (ids.length === 0) return;
    try {
      await invoke("delete_items", { ids, deleteLocalFiles: false });
      // 失效集合整体作废，让下次渲染重新检测，避免残留已删除条目的 id
      missingFiles = new Set();
      removeCards(ids);
      toast(`已清空 ${ids.length} 条失效条目`);
    } catch (e) {
      toast("清空失败，请重试");
    }
  };
}

// ---------------------------------------------------------------------------
// 工具栏垃圾桶：搜索时只清搜索结果，否则清当前视图（需求 #3）
// ---------------------------------------------------------------------------

// 本次弹窗待清理的三组条目；确认时按勾选状态拼出最终 id 列表
let clearViewTargets = null;

// ---------------------------------------------------------------------------
// 批量删除
// ---------------------------------------------------------------------------

/**
 * 批量模式的纯 UI 切换：只改类，**不重绘**。
 *
 * 原来 `enterSelectMode` / `exitSelectMode` 都调 `render({ keepScroll: true })` ——
 * 为了切一个工具栏状态，把整张列表重新取页、拆掉、重建，进出各闪一下（实测反馈）。
 * 列表内容和「是否处于批量模式」没有任何关系：
 *   · 搜索栏 ↔ 操作条：`.toolbar.is-selecting`
 *   · 侧栏/状态栏置灰：`body.is-selecting`（在 `syncSelectBar` 里）
 *   · 某条已选：`.card.is-selected`（`toggleSelect` 直接改那一张）
 * 三者都是类，切换它们不需要碰 DOM 结构，也不需要再问后端要数据。
 */
function applySelectModeUi() {
  document
    .querySelector(".toolbar")
    ?.classList.toggle("is-selecting", selectMode && currentView !== "settings");
  syncSelectBar();
  // 工具栏高度变了 → 视口高度跟着变，补渲染一次露出来的行（只画视口，不重建）
  wl?.scheduleRender();
  schedulePrefetch();
}

/** 行池里的卡片会被复用，退出模式时不清掉高亮，下一个条目会带着别人的选中框出现。 */
function clearRenderedSelection() {
  if (!wl) return;
  for (const el of wl.rendered.values()) {
    el.querySelector(":scope > .card")?.classList.remove("is-selected");
  }
}

function enterSelectMode() {
  if (selectMode) return;
  selectMode = true;
  selectedIds.clear();
  clearRenderedSelection();
  applySelectModeUi();
}

function exitSelectMode() {
  if (!selectMode) return;
  selectMode = false;
  selectedIds.clear();
  clearRenderedSelection();
  applySelectModeUi();
}

/**
 * 切换一条的选中状态。
 *
 * 只改这张卡片的 class 并同步操作条，**不整表重绘** —— 重绘会把滚动位置和
 * 已渲染的批次全部丢掉，选几条第 200 行开外的内容就得重新滚回去。
 */
function toggleSelect(id, card) {
  if (selectedIds.has(id)) selectedIds.delete(id);
  else selectedIds.add(id);
  card.classList.toggle("is-selected", selectedIds.has(id));
  syncSelectBar();
}

function syncSelectBar() {
  // 批量选择时给 body 打标：侧栏/状态栏由 CSS 置灰并禁用点击（见 styles.css）
  document.body.classList.toggle("is-selecting", selectMode);
  const n = selectedIds.size;
  const count = document.getElementById("select-count");
  if (count) count.textContent = `已选 ${n} 项`;
  const del = document.getElementById("select-delete");
  if (del) del.disabled = n === 0;
}

async function deleteSelected() {
  const ids = [...selectedIds];
  if (ids.length === 0) return;
  // **重入闸**：`askPurgeFiles` 内部要 await 探针，这期间按钮还活着。
  // 连点两次会让两个 Promise 抢同一个 `purgeResolve` 槽，先到的那个永远挂着
  // （代码审查 F2）。整段期间禁用按钮，退出/异常都在 finally 里恢复。
  const del = document.getElementById("select-delete");
  const prevDisabled = del ? del.disabled : false;
  if (del) del.disabled = true;
  try {
    // 先问「要不要连本地文件一起处理」——异步，必须放在拿 ids 之后、调删除之前。
    // **点取消等于整个操作不做**：记录也不删、不弹「已删除」。
    const action = await askPurgeFiles(ids);
    if (action === "abort") return;
    try {
      const note = await invoke("delete_items", {
        ids,
        deleteLocalFiles: action === "purge",
      });
      if (note) toast(note);
    } catch (e) {
      toast("删除失败，请重试");
      return;
    }
    selectMode = false;
    selectedIds.clear();
    // **必须显式同步**：这之后的 `removeCards` 走 `renderWindow`，不经过 `render()`，
    // 而 `syncSelectBar` 原来只在 `render()` 里调 —— 于是 `body.is-selecting` 残留，
    // 侧栏与状态栏被永久禁用，用户只能再点一次「取消」才恢复（实测反馈）。
    applySelectModeUi();
    // 保留滚动位置：删几条不该把人踹回列表顶部（与单条删除同一口径）
    removeCards(ids);
    toast(`已删除 ${ids.length} 项`);
  } finally {
    // 已退出选择模式时按钮不再可见，别去改它；仍在该模式（用户取消/出错）才恢复
    if (del && selectMode) del.disabled = prevDisabled;
  }
}

function bindSelectBar() {
  const cancel = document.getElementById("select-cancel");
  if (cancel) cancel.onclick = () => exitSelectMode();
  const del = document.getElementById("select-delete");
  if (del) del.onclick = () => deleteSelected();
}

// 「清空当前视图」：按钮 → 分组 → 弹窗或直接清

function bindClearView() {
  // 直接绑，不走事件委托：图标按钮被点到的是内部那个 <svg>，委托里判断 id
  // 容易落空（改成 closest 也仍受别的处理器影响）。与「清空」按钮保持一致。
  document.getElementById("btn-clean-age").onclick = async () => {
    const modal = document.getElementById("age-clean-modal");
    if (!modal) return;
    await refreshAgeCleanPreview(modal);
    modal.hidden = false;
  };
  document.getElementById("btn-clear-view").onclick = () => {
    // 不在前端算 id：交给后端按同一套筛选自己删（10 万条也不必把 id 传一圈）
    void clearViewWindow();
  };
}

/**
 * 窗口模式的「清空当前视图」。
 *
 * 与旧实现的差别只在「id 从哪来」：旧的是 `filtered()` 给出全量 id，新的由后端
 * 按同一个筛选条件自己算 —— 10 万条页面不需要把 10 万个 id 传到前端再传回去。
 * 分组与口径（默认保留置顶与收藏、两者都没有时直接清不弹窗）完全照旧。
 */
async function clearViewWindow() {
  const filter = currentFilter();
  let stats;
  try {
    stats = await invoke("filter_stats", { filter });
  } catch (e) {
    toast("读取失败，请重试");
    return;
  }
  if (!stats || stats.total === 0) {
    toast("没有可清理的条目");
    return;
  }
  if (stats.pinned === 0 && stats.favorites === 0) {
    await doClearViewFilter({ includePinned: false, includeFavorites: false });
    return;
  }
  openClearViewModalWindow(filter, stats);
}

/** 弹窗（复用同一套 DOM，只把内容换成计数）。 */
function openClearViewModalWindow(filter, stats) {
  clearViewTargets = { window: true, filter, stats };
  document.getElementById("clear-view-modal-text").textContent =
    stats.normal > 0
      ? `将清除 ${stats.normal} 条${query ? "搜索结果" : "内容"}，默认保留置顶与收藏。`
      : "范围内没有普通条目（全是置顶或收藏），勾选下方选项可一并清除。";
  const pinRow = document.getElementById("clear-view-pinned-row");
  const favRow = document.getElementById("clear-view-fav-row");
  pinRow.hidden = stats.pinned === 0;
  favRow.hidden = stats.favorites === 0;
  document.getElementById("clear-view-pinned-label").textContent =
    `同时清除置顶（${stats.pinned} 条）`;
  document.getElementById("clear-view-fav-label").textContent =
    `同时清除收藏（${stats.favorites} 条）`;
  document.getElementById("clear-view-pinned").checked = false;
  document.getElementById("clear-view-fav").checked = false;
  document.getElementById("clear-view-checks").hidden =
    stats.pinned === 0 && stats.favorites === 0;
  document.getElementById("clear-view-modal").hidden = false;
}

/** 按筛选删除（窗口模式）。返回后整表重取，锚点归零到顶部。 */
async function doClearViewFilter({ includePinned, includeFavorites }) {
  try {
    const res = await api.deleteByFilter(currentFilter(), false, {
      includePinned,
      includeFavorites,
    });
    render({ keepScroll: false });
    const n = res?.deleted ?? 0;
    // 按筛选删除拿不到「删了哪些 id」，只能整表刷新索引 ——
    // 不刷的话这些条目会留在 items 里变成幽灵 id（复核点出的根因）。
    try {
      items = await invoke("list_item_ids");
    } catch {
      /* 刷新失败不影响已完成的清理 */
    }
    toast(query ? `已清理 ${n} 条搜索结果` : `已清理 ${n} 条`);
  } catch (e) {
    toast("清理失败，请重试");
  }
}

// 弹窗是 index.html 的常驻元素（不在 #view 内），启动时绑一次即可，
// 与退出弹窗 / 清空全部历史弹窗同理。
function bindClearViewModal() {
  const modal = document.getElementById("clear-view-modal");
  document.getElementById("clear-view-cancel").onclick = () => {
    modal.hidden = true;
  };
  document.getElementById("clear-view-confirm").onclick = async () => {
    modal.hidden = true;
    const t = clearViewTargets;
    if (!t) return;
    if (!t.window) {
      // 目前 `clearViewTargets` 只有「整窗 / 当前筛选」一种赋值（`:746`），所以这条
      // 分支现在走不到。写出来而不是留空 else：将来加第二种清空入口（按时间范围、
      // 按分类）时，漏实现会在这里留下一条日志，而不是「点了确认什么都没发生」。
      reportFrontend("WARN", "clear-view", "未知的清空目标类型，已忽略");
      return;
    }
    await doClearViewFilter({
      includePinned: document.getElementById("clear-view-pinned").checked,
      includeFavorites: document.getElementById("clear-view-fav").checked,
    });
  };
}

/// 侧栏切换的入场方向：+1 从下进来，-1 从上进来，0 表示不是导航触发的重绘。
/// 列表渲染是异步的（`renderWindow` 里 await 取页），所以方向先记下来，
/// 等真正画完再播 —— 直接在点击处播会在旧内容上动画。
let navSwapDir = 0;

/// 点击导航那一刻克隆的旧页面快照。渲染是异步的（await 取页），
/// 所以捕获放在点击处、释放放到渲染完成处 —— 中间旧内容还真实地留在屏幕上，
/// 用户不会看到「点了没反应」。
let pendingGhost = null;

/**
 * 渲染完成后统一广播一次切换：新内容入场 + 旧页面快照离场（交叉淡出）。
 * 非导航触发的重绘（删除/置顶/新内容到达）既没有方向也没有快照，直接跳过。
 */
function flushNavSwap(el) {
  const from = navSwapDir;
  const ghost = pendingGhost;
  navSwapDir = 0;
  pendingGhost = null;

  // 渲染被作废（token 对不上 / 提前 return）：别把快照留在屏幕上
  if (!el) {
    discardGhost();
    return;
  }
  if (ghost) releaseGhost(ghost, { axis: "y", from: from || 1 });
  if (from) play(el, "slide-in", { axis: "y", from });
}

function bindNav() {
  // 监听整个侧栏：历史/收藏/图片/文件 与 底部「设置」都在 .sidebar 内
  document.querySelector(".sidebar").addEventListener("click", (e) => {
    // 只认带 data-view 的项。侧栏里「深色/浅色」按钮也用了 .nav-item 的样式，
    // 但它不是导航 —— 之前它被这个委托一起处理，`currentView` 被赋成 undefined，
    // 于是点一下深浅色，界面就跳回了别的页面（用户实测）。
    const item = e.target.closest(".nav-item[data-view]");
    if (!item) return;
    // 方向要在改选中态之前算：往下（后）切，新内容从下方进来
    const navItems = [...document.querySelectorAll(".nav-item[data-view]")];
    const prevIdx = navItems.findIndex((n) => n.classList.contains("is-active"));
    navSwapDir = navItems.indexOf(item) >= prevIdx ? 1 : -1;
    // 「切换时记住位置」：必须在改 DOM **之前**读旧容器 —— 一旦 innerHTML 被换掉，
    // 旧位置就没了。**每个页面各记各的**：当前页记下自己的位置，目标页取出自己的
    // 记忆；没去过的页面从顶部开始。旧实现把「离开的页面」的锚点带到新页面，
    // 切回历史时按别的页面的条目定位，位置会偏一点（2026-12-16 实测「上滑一点」）。
    const targetView = item.dataset.view;
    if (settings?.keepScroll) {
      const oldView = document.getElementById("view");
      const oldHist = oldView.querySelector(".history");
      if (oldHist && wl) {
        // 列表页：记锚点；当时就在顶部则记 null（下次回来从顶部开始）
        const saved = oldHist.scrollTop <= TOP_EPS ? null : wl.getAnchor();
        viewAnchorMemo.set(currentView, saved);
        reportFrontend(
          "INFO",
          "scroll",
          `save view=${currentView} anchor=${saved?.id ?? "-"} dy=${Math.round(saved?.dy ?? 0)} ` +
            `first=${wl.firstVisible?.() ?? "-"} top=${Math.round(oldHist.scrollTop)} ` +
            `total=${wl.total} start=${wl.start}`
        );
      } else {
        const cur = oldView.querySelector(".settings-body")?.scrollTop ?? 0;
        viewScrollMemo.set(currentView, cur);
      }
      const targetIsSettings = targetView === "settings";
      pendingAnchor = targetIsSettings ? null : (viewAnchorMemo.get(targetView) ?? null);
      pendingScrollRestore = targetIsSettings
        ? (viewScrollMemo.get("tab:" + settingsTab) ?? 0)
        : null;
    } else {
      viewAnchorMemo.clear();
      pendingAnchor = null;
      pendingScrollRestore = null;
    }
    // 旧页面快照要在改 DOM 之前拍：等渲染完成时它已经被 innerHTML 换掉了
    pendingGhost = captureGhost(document.querySelector(".view"));
    document
      .querySelectorAll(".nav-item")
      .forEach((n) => n.classList.remove("is-active"));
    item.classList.add("is-active");
    currentView = targetView;
    rememberView();
    // 换分类 = 换了一批条目，选中集合不再对应，直接退出批量模式
    selectMode = false;
    selectedIds.clear();
    render();
  });
}

/**
 * 弹窗行为统一（期 3b）。
 *
 * 12 个弹窗的 DOM 结构本来就一致（mask > modal > title/text/actions），
 * 散的是**行为**：39 处零散的 `hidden = false/true`、Esc 只在 3 处单独处理、
 * 打开时焦点还留在背后的界面上（键盘用户按 Tab 会走到底下的列表里，
 * 而弹窗是模态的 —— 焦点跑到模态外面是明确的无障碍错误）。
 *
 * 刻意**不替换那 39 处调用点**：改动面太大，漏一处就是「半套行为」。
 * 改为观察 `.modal-mask` 的 `hidden` 变化统一接管 —— DOM 已经被动过，
 * 监听它比替换调用点可靠，而且以后新增弹窗**自动生效**，不用再记得调什么函数。
 */
function bindModalBehavior() {
  /** 打开中的弹窗栈（理论上不应嵌套，但留着以防将来从弹窗里再开弹窗） */
  const stack = [];

  /**
   * 打开时把焦点放到哪儿。
   *
   * **破坏性弹窗的默认焦点必须是「取消」**：这 12 个弹窗里 7 个的确认键是
   * 「永久删除 / 清空 / 退出并清理」，焦点若落在它上面，用户只是想用键盘关掉弹窗、
   * 或者手滑按了回车，就直接把内容删了 —— Windows 自己的删除确认框也是这么做的
   * （默认按钮是「否」）。
   *
   * 所以顺序是：取消 → 普通按钮 → 危险按钮（最后才兜底）。
   */
  const focusTargetOf = (mask) => {
    const actions = mask.querySelector(".modal-actions");
    if (!actions) return mask.querySelector(".modal button:not(:disabled)");
    return (
      actions.querySelector('[id*="cancel" i]:not(:disabled), [id*="close" i]:not(:disabled)') ||
      [...actions.querySelectorAll("button:not(:disabled)")].find((b) =>
        /^(取消|关闭|知道了|暂不)/.test(b.textContent.trim())
      ) ||
      actions.querySelector(".btn-ghost:not(:disabled)") ||
      actions.querySelector("button:not(:disabled)")
    );
  };

  const observer = new MutationObserver((records) => {
    for (const r of records) {
      const mask = r.target;
      if (!mask.classList || !mask.classList.contains("modal-mask")) continue;
      const open = !mask.hidden;
      const at = stack.findIndex((x) => x.mask === mask);

      if (open && at < 0) {
        stack.push({ mask, prev: document.activeElement });
        // 聚焦到「取消」，并**显式标记** —— 程序化 focus() 不算「键盘交互」，
        // 浏览器不会给它 :focus-visible，用户看不到焦点落在哪个按钮上
        // （实测「还是按钮不在当前步骤」）。标记由下一次真实键盘/鼠标操作清除。
        const put = () => {
          const el = focusTargetOf(mask);
          if (!el) return;
          el.focus({ preventScroll: true });
          if (document.activeElement === el) el.setAttribute("data-autofocus", "");
        };
        // 双保险：元素刚从 hidden 变可见时，下一帧有时还拿不到焦点
        requestAnimationFrame(put);
        setTimeout(put, 80);
      } else if (!open && at >= 0) {
        const [item] = stack.splice(at, 1);
        mask.querySelectorAll("[data-autofocus]").forEach((n) =>
          n.removeAttribute("data-autofocus")
        );
        // 焦点还给打开它的元素；它可能已经被列表重绘替换掉了（卡片删除后会重建）
        if (item.prev && item.prev.isConnected) item.prev.focus({ preventScroll: true });
      }
    }
  });

  document
    .querySelectorAll(".modal-mask")
    .forEach((m) => observer.observe(m, { attributes: true, attributeFilter: ["hidden"] }));

  // 用户一旦真的按键 / 点击，焦点样式就交回 :focus-visible ——
  // 标记只是「刚打开时让人看见默认焦点在哪」，不该一直粘着
  const clearAutoFocus = () =>
    document
      .querySelectorAll("[data-autofocus]")
      .forEach((n) => n.removeAttribute("data-autofocus"));
  window.addEventListener("keydown", clearAutoFocus, true);
  document.addEventListener("mousedown", clearAutoFocus, true);

  // Esc 只关**最上层**那个：底下的（例如先打开的清空确认）不该被连带关掉。
  // 冒泡阶段监听，让已有的 Esc 处理（编辑器退出、搜索清空）先跑；
  // 它们若已处理会 preventDefault，这里就不再抢。
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented || stack.length === 0) return;
    const top = stack[stack.length - 1];
    // 可能已经被别处直接关掉了，MutationObserver 还没来得及更新栈
    if (top.mask.hidden) return;

    // ⚠ **不能直接把 hidden 设成 true**：purge / clear-view 这两个弹窗的返回值是
    // Promise（`new Promise((r) => (purgeResolve = r))`），点取消才会 resolve。
    // 直接隐藏会让调用方永远 await 着 —— 表现为「点了删除，界面没反应，卡片也删不掉」。
    // 所以 Esc 等价于**点取消按钮**，走弹窗自己的关闭路径。
    const cancel =
      top.mask.querySelector('.modal-actions [id*="cancel" i], .modal-actions [id*="close" i]') ||
      [...top.mask.querySelectorAll(".modal-actions button")].find((b) =>
        /^(取消|关闭|知道了)/.test(b.textContent.trim())
      );

    if (cancel) cancel.click();
    // 没有取消键的弹窗（引导、详情）直接关；这类不返回 Promise，关掉没有副作用
    else top.mask.hidden = true;

    e.preventDefault();
  });
}

function bindSearch() {
  const el = document.getElementById("search");
  const clear = document.getElementById("search-clear");
  // × 按钮只在确实有输入时出现（按 trim 判断：只敲空格视为无输入）
  const sync = () => {
    if (clear) clear.hidden = el.value.trim() === "";
  };
  let searchTimer = null;
  el.addEventListener("input", () => {
    // 窗口模式：搜索词原样交给后端归一（前端不再 toLowerCase，否则 filterKey
    // 会因大小写差异反复失效）。120ms 去抖 —— 每按一个键就取一页没有意义。
    sync();
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      query = el.value.trim();
      render({ keepScroll: false });
    }, 120);
  });
  if (clear)
    clear.addEventListener("click", () => {
      el.value = "";
      query = "";
      sync();
      if (searchTimer) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      render(); // 换回完整列表，不回顶部保留位置
      el.focus();
    });
  sync();
}

// ---------------------------------------------------------------------------
// 历史渲染
// ---------------------------------------------------------------------------

/** 「文件复制」是否开启。默认关闭：不采集文件、也不展示任何文件条目。 */
function fileCopyOn() {
  return !!(settings && settings.fileCopy);
}

/** `pinnedViews` 里的通配项：表示所有分类都置顶（设置里开了「置顶互通」时写入） */
const PIN_ALL = "*";

/** 这条内容是否在 view 这个分类里置顶。通配项对所有分类都成立。 */
function isPinnedIn(item, view) {
  const vs = item.pinnedViews;
  return Array.isArray(vs) && (vs.includes(PIN_ALL) || vs.includes(view));
}



function timeStr(ts) {
  const now = Date.now();
  const diff = now - ts;
  if (diff < 0) return "刚刚";
  const s = Math.floor(diff / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  // 1 秒起 → 秒；满 60 秒 → 分钟；满 60 分 → 小时；满 3 小时 → 绝对时间
  if (s < 60) return `${Math.max(1, s)} 秒前`;
  if (m < 60) return `${m} 分钟前`;
  if (h < 3) return `${h} 小时前`;
  const d = new Date(ts);
  const t = new Date(now);
  const p = (n) => String(n).padStart(2, "0");
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const sameDay =
    d.getFullYear() === t.getFullYear() &&
    d.getMonth() === t.getMonth() &&
    d.getDate() === t.getDate();
  return sameDay ? hm : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`;
}

/** 每秒刷新相对时间标签（只改文本，不重渲染列表，避免图片闪烁） */
function startTimeTicker() {
  setInterval(() => {
    document.querySelectorAll(".card-time").forEach((el) => {
      const ts = Number(el.dataset.ts);
      if (!ts) return;
      const next = timeStr(ts);
      if (el.textContent !== next) el.textContent = next;
    });
  }, 1000);
}

const KIND_LABEL = { text: "文本", image: "图片", files: "文件" };
// 文本的子类型标签：只用于卡片徽章与搜索匹配，**不是分类**
// （链接/代码仍然是文本条目，侧栏里不会单独出现）
const SUBTYPE_LABEL = { link: "链接", code: "代码", markdown: "Markdown" };
// 徽章样式：markdown 与 code 同属「源码」，共用一套配色，靠文字区分 ——
// 再开一个色相会让九个徽章挤在一起分不清（颜色已经排满了）。
const SUBTYPE_BADGE = {
  link: ["tag-link", "链接"],
  code: ["tag-code", "代码"],
  markdown: ["tag-code", "Markdown"],
};

/**
 * 重绘列表。
 *
 * @param {{keepScroll?: boolean}} [opts]
 *   keepScroll：保留当前滚动位置。适用于「列表就地变化」的场景——删除条目、
 *   置顶/取消置顶、收藏、后台来了新内容。这些都不会改变用户正在看的位置，
 *   跳回顶部属于纯粹的干扰。
 *   切视图、改搜索词时**不要**开：那是换了一批数据，本来就该从头看。
 *
 * 为什么需要这个参数：本函数会 `view.innerHTML = ""` 并新建 `.history` 容器，
 * 容器一换，scrollTop 必然归零。所以必须在重建**之前**把位置记下来。
 */

/** 一页多少条。200 条约 100 KB，与设计文档的 IPC 预算是同一个数量级。 */
const WINDOW_LIMIT = 200;

/**
 * 「算在顶部」的容差（px）。
 *
 * 不能写 `<= 0`：滚轮/触控板停下来常留 1–2px 残留，这时若走锚点路径，锚点还原与
 * 标定重排会叠在同一帧，顶部那条会抖一下（实测：复制时置顶那条闪）。不足半行的
 * 偏移一律当作「已经在顶部」，直接按归零处理 —— 代价是丢掉那 1–2px，看不出来。
 */
const TOP_EPS = 8;

const api = createHistoryApi(invoke, { cachePages: 10 });

let wl = null; // VirtualList 实例
let wlTotal = 0; // 过滤后的总条数（后端给）
let wlState = null; // 已加载的连续片段 { start, items }
let wlToken = 0; // 渲染序号：异步回来晚了的旧结果直接丢弃
let wlBusy = false; // 取页中（同一时刻只允许一个请求，避免重复页）
/** 待执行的重绘句柄：连续到达的 clipboard-update 合并成一次，避免连闪 */
let pendingWindowRender = null;

/** 请求一次列表重绘，80ms 内合并。设置页与列表无关，不发。 */
function scheduleWindowRender() {
  if (currentView === "settings" || pendingWindowRender) return;
  pendingWindowRender = setTimeout(() => {
    pendingWindowRender = null;
    api.invalidate();
    void renderWindow({ keepScroll: true });
  }, 80);
}

/**
 * 回到顶部：每个列表页都有（设置页由 hideToTop 收起），页面向下滚过一点就出现。
 *
 * 旧条件 `scrollTop > clientHeight`（滚过一屏才出现）会让短列表永远没有这个按钮 ——
 * 图片 / 文件页只有十几条，最大滚动量还不到一屏高（2026-12-16 用户实测）。
 * 监听用 `passive` 即可：只读 `scrollTop`、只切一个 class，滚动事件本身已按帧合并；
 * 滚动高度被浏览器夹在有效范围里，所以只看 scrollTop 即可，不需要再算能否滚动。
 */
function bindToTop(scroller) {
  const btn = document.getElementById("to-top");
  if (!btn) return;
  const update = () => {
    btn.classList.toggle("is-on", scroller.scrollTop > 2);
  };
  scroller.addEventListener("scroll", update, { passive: true });
  btn.onclick = () => {
    // **不能用 `behavior: "smooth"`**：这是虚拟列表，平滑滚动会连续几十帧触发
    // 行重建与行高标定，浏览器只能把动画一帧一帧拖着走 —— 实测表现就是
    // 「一点一点往上挪」，最后还未必到顶。直接归零，一帧到位。
    scroller.scrollTop = 0;
  };
  update();
}

/** 非列表视图（设置页 / 文件说明页）要收起回到顶部按钮。 */
function hideToTop() {
  document.getElementById("to-top")?.classList.remove("is-on");
}

/** 当前筛选条件。搜索词原样传 —— 后端负责 trim 与折叠大小写。 */
function currentFilter() {
  return buildFilter({ view: currentView, query });
}

/** 建滚动容器 + 虚拟列表。**每次重建**，状态干净（见 `renderWindow` 里的时序说明）。 */
function ensureWindow(view) {
  // 早先的「复用实例」写法（`wl.scroller.isConnected` 就 return）在这里被撤回：
  // 行池、`known`（下标→实测高度）、`classHeights`、`dataset.vlFilled` 全是跨帧
  // 状态，换一批数据后下标含义整体平移，任何一处没同步就会排成「行距小于卡片高度
  // → 相邻卡片叠在一起」（实测：文本卡内容压到下一张的标签上、图片卡被压成一条）。
  // 消除闪烁不靠复用，靠时序 —— 见 `renderWindow`：取页完成后才拆建。
  // 行高类表**跨实例搬运**：它只由 kind/subtype 的样式决定，与下标无关。
  // 不搬的话，新实例首帧按硬编码默认值排版（图片类默认 112，真实约 74），
  // 新内容会先出现在离置顶那条几十像素的位置，等标定/图片加载完再挪过去 ——
  // 实测反馈就是「新内容像从置顶那条里钻出来，再滑到下面」（审查 S1）。
  const prevClasses = wl ? wl.classHeights.slice() : null;
  if (wl) {
    wl.destroy();
    wl = null;
  }
  const scroller = document.createElement("div");
  scroller.className = "history";
  view.innerHTML = "";
  view.appendChild(scroller);
  bindToTop(scroller);
  wl = new VirtualList({
    scroller,
    classHeights: prevClasses,
    // 行是**容器**，卡片是它里面的元素 —— 不能把 vl-row 和 card 用同一个节点。
    //
    // fillCard 会重写 className（`card.className = "card …"`），直接把它用在行节点上
    // 会把 `vl-row` 这个类覆盖掉；而正是 vl-row 提供 `position:absolute`。类一没，
    // 卡片就回到 .vl-inner 的流式布局里，translateY(偏移量) 又叠在流位置之上 ——
    // 间距变成偏移值本身（实测约 90px，露出窗口的透明材质），偏移偏小时又互相重叠。
    fillRow: (el, item) => {
      let card = el.querySelector(":scope > .card");
      if (!card) {
        // 骨架行把 innerHTML 换成过 .vl-skeleton-bar，这里重建卡片
        card = document.createElement("div");
        el.innerHTML = "";
        el.appendChild(card);
      }
      fillCard(card, item);
    },
    keyOf: (item) => item.id,
    onNeedRange: () => schedulePrefetch(),
    onRendered: (rows) => {
      // 行池复用后有两件事必须重做：图片懒加载的观察（新节点换了 data-img-id）、
      // 文件失效徽章（新节点没有上一轮留下的 class）。
      // **只处理这一帧新填的行**：列表每帧只换几十行，全量扫与重建 Observer 都是白费
      // （审查 B2/B3）。
      observeImages(scroller, rows);
      for (const row of rows) applyMissingMarks(row);
    },
  });
  scroller.addEventListener(
    "scroll",
    () => {
      wl?.scheduleRender();
      schedulePrefetch();
    },
    { passive: true }
  );
}

/** 把一页并进已加载片段（只支持相邻拼接；不连续就丢掉旧窗口重建）。 */
function absorbPage(offset, pageItems) {
  if (!pageItems || pageItems.length === 0) return;
  if (!wlState) {
    wlState = { start: offset, items: pageItems.slice() };
  } else if (offset === wlState.start + wlState.items.length) {
    wlState.items.push(...pageItems);
  } else if (offset + pageItems.length === wlState.start) {
    wlState.items = pageItems.concat(wlState.items);
    wlState.start = offset;
  } else {
    wlState = { start: offset, items: pageItems.slice() };
  }
  if (wl) {
    // 并页后偏移表会变：未加载区按「平均估值」排的行，在新窗口里换成了真实类高度，
    // 视口里正在看的内容会整体平移（实测：121 条、锚点在第 37 条，补回第 0 页后顶行
    // 跳到第 45 条）。先记下视口顶端的锚点，并完页按 id 还原。
    const anchor = wl.getAnchor();
    wl.setTotal(wlTotal);
    wl.setWindow(wlState.start, wlState.items);
    if (anchor) wl.restoreAnchor(anchor);
    reportFrontend(
      "INFO",
      "scroll",
      `absorb offset=${offset} n=${pageItems.length} start=${wlState.start} ` +
        `anchor=${anchor?.id ?? "-"} dy=${Math.round(anchor?.dy ?? 0)} first=${wl.firstVisible()} top=${Math.round(wl.scroller.scrollTop)}`
    );
  }
}

let prefetchRaf = null;
function schedulePrefetch() {
  if (prefetchRaf) return;
  prefetchRaf = requestAnimationFrame(() => {
    prefetchRaf = null;
    void prefetchNow();
  });
}

/** 视口缺数据就补一页：往上缺补上一页，往下缺补下一页。 */
async function prefetchNow() {
  if (!wl || wlBusy || wlTotal === 0 || !wlState) return;
  const need = wl.needRange();
  const start = wlState.start;
  const end = wlState.start + wlState.items.length;
  let target = null;
  if (need.first < start) {
    target = Math.max(0, Math.floor(need.first / WINDOW_LIMIT) * WINDOW_LIMIT);
  } else if (need.last >= end && end < wlTotal) {
    target = end;
  }
  if (target == null) return;

  wlBusy = true;
  const token = wlToken;
  try {
    const res = await api.fetchWindow({
      filter: currentFilter(),
      offset: target,
      limit: WINDOW_LIMIT,
      anchorId: null,
      wantTotal: false,
    });
    if (token !== wlToken) return; // 期间换了视图/搜索词
    absorbPage(res.offset, res.items);
    wl.scheduleRender();
    refreshMissing(wlState.items);
  } catch (e) {
    reportFrontend("warn", "list", "取页失败：" + e);
  } finally {
    wlBusy = false;
  }
}

/** 状态栏：总数由后端给（`wantTotal=true` 的那次返回）。 */
function refreshStatusCount() {
  const el = document.getElementById("status-count");
  if (!el) return;
  el.textContent = query ? `找到 ${wlTotal} 条结果` : `共 ${wlTotal} 条`;
}

/**
 * 窗口化渲染入口。与旧路径共享 render() 的前半段（工具栏/设置页/空态）。
 *
 * `keepScroll` 的语义与旧路径一致：保位置。只是实现从「记 scrollTop 数值并做高度
 * 补偿」换成了「记住视口顶端那条的 id 与像素偏移」，插入/删除都不用再补高度。
 */
async function renderWindow({ keepScroll = false } = {}) {
  // 与 `render()` 对齐：任何渲染入口都刷新一次选择条，避免 body 类与状态脱节
  syncSelectBar();
  const view = document.getElementById("view");
  const token = ++wlToken;
  const wasAtTop = !wl || wl.scroller.scrollTop <= TOP_EPS;
  // 切视图回来时优先用记下的锚点：它带着 id，取页会从那条所在页开始，
  // 数据窗口与视口才对得上（只还原像素会出现「中间被当成顶部」）。
  const navAnchor = pendingAnchor;
  pendingAnchor = null;
  const anchor = navAnchor ?? (keepScroll && wl && !wasAtTop ? wl.getAnchor() : null);
  // 取页起点：
  //   · keepScroll（同一视图内重绘）：锚点下标在旧列表的 idToIndex 里查得到，
  //     从它所在页（页对齐）开始取；
  //   · navAnchor（切回某视图）：锚点是**目标视图自己的**记忆，旧列表里查不到它的
  //     下标 —— 只传 anchorId、offset 传 0，由后端按锚点校正给出它所在的那一页。
  let from = 0;
  let anchorId = null;
  let anchorAt = null;
  if (anchor && anchor.id != null) {
    if (navAnchor) {
      anchorId = anchor.id;
    } else if (keepScroll && wl) {
      const at = wl.idToIndex.get(anchor.id);
      if (at !== undefined) {
        anchorAt = at;
        from = Math.max(0, Math.floor(at / WINDOW_LIMIT) * WINDOW_LIMIT);
        anchorId = anchor.id;
      }
    }
  }

  // 每次完整重绘都重新问一次后端：置顶 / 收藏 / 删除 / 新内容到达这些操作
  // 散在十几个处理函数里，与其要求每一处都记得「失效缓存」，不如在这里统一失效。
  // 代价是一次取页（1–2 ms）；页缓存真正的作用是滚动时的相邻页与回滚，不受影响。
  api.invalidate();
  // **先取页、后拆建**（U1 的正确修法）。
  //
  // 原来是「`ensureWindow(view)` → await 取页」：拆掉到重新渲染之间隔着一次 IPC，
  // 浏览器把这段空白画了出来，就是「复制时列表闪一下」。把重建挪到数据到手之后，
  // 拆与建落在同一个同步块里，中间不会产生绘制帧 —— 取页期间旧列表一直可见。
  // 这样既没有空帧，也不必跨帧复用虚拟列表状态（复用的代价见 `ensureWindow`）。
  refreshStatusCount();
  wlBusy = true;
  let res;
  try {
    res = await api.fetchWindow({
      filter: currentFilter(),
      offset: from,
      limit: WINDOW_LIMIT,
      anchorId,
      wantTotal: true,
    });
  } catch (e) {
    if (token === wlToken) {
      view.innerHTML = `<div class="empty"><div class="empty-title">列表加载失败</div>
        <div class="empty-sub">请重试，或查看日志</div></div>`;
      flushNavSwap(view);
      hideToTop();
      if (wl) {
        wl.destroy();
        wl = null;
      }
    }
    return;
  } finally {
    wlBusy = false;
  }
  if (token !== wlToken) return; // 期间又渲染了一次

  wlTotal = res.total;
  refreshStatusCount();

  if (wlTotal === 0) {
    view.innerHTML = emptyHtml();
    if (wl) {
      wl.destroy();
      wl = null;
    }
    wlState = null;
    flushNavSwap(view);
    hideToTop();
    // **不要在这里清 items**：它是全量轻量索引，与「当前视图/搜索是否有结果」
    // 无关。清掉之后搜 0 条再清搜索，索引就空了 → 批量勾选文件条目删除时
    // askPurgeFiles 筛不到目标 → 确认框被跳过 → 开了「同时删本地文件」也不删
    // （复核 P1-终审-1，与 e70a802 同一类静默失效）。
    return;
  }

  // 切页回来时记忆里的那条可能已经不在了（被删 / 被清理）：此时从顶部开始，
  // 不能拿 anchor.dy 当 scrollTop —— 那是行内偏移（几十像素），会把页面停在顶部附近。
  let restoreAnchor = anchor;
  if (
    navAnchor &&
    restoreAnchor &&
    restoreAnchor.id != null &&
    !res.items.some((it) => it.id === restoreAnchor.id)
  ) {
    restoreAnchor = null;
  }

  wlState = { start: res.offset, items: res.items.slice() };
  // 数据到手，才拆掉旧列表并重建：与随后的 setWindow/render 同处一个同步块，
  // 浏览器没有机会画出中间态。`keepScroll` 的位置由 `restoreAnchor` 还原，
  // 所以这里统一归零后按锚点摆放。
  ensureWindow(view);
  if (!keepScroll) wl.scroller.scrollTop = 0;
  wl.setTotal(wlTotal);
  wl.setWindow(wlState.start, wlState.items);
  wl.render();
  if (restoreAnchor) {
    // **必须在行进 DOM 之后**再设 scrollTop。新容器刚 appendChild、行还没填时，
    // 浏览器算出的 scrollHeight / clientHeight 都是 0，赋进去的值会被静默夹回 0
    // —— 表现就是「点了收藏 / 来了新内容，列表跳回顶部」，而且不报任何错。
    const wanted = restoreAnchor;
    wl.restoreAnchor(wanted);
    // 图片行的高度要等首帧标定，个别情况下这一帧仍被夹住 → 下一帧再对齐一次。
    const restoreToken = wlToken;
    requestAnimationFrame(() => {
      if (restoreToken === wlToken && wl?.scroller) wl.restoreAnchor(wanted);
    });
  }
  // 「切换时记住位置」：必须在内容进 DOM **之后**设置，否则高度还是 0，
  // 浏览器会把 scrollTop 夹回 0（赋值不报错，表现为「开关开了也没用」）。
  // 像素还原只作兜底：锚点已经能精确定位，再叠一次像素会把位置带偏
  if (!restoreAnchor && pendingScrollRestore !== null) {
    wl.scroller.scrollTop = pendingScrollRestore;
  }
  pendingScrollRestore = null;
  // 滚动排障一行摘要：保位置出问题时按时间戳找这一行，就能看出断在哪一步
  // （是否走了锚点、后端是否把窗口平移了、还原后视口第一条是谁）。
  reportFrontend(
    "INFO",
    "scroll",
    `refresh keep=${keepScroll ? 1 : 0} nav=${navAnchor ? 1 : 0} atTop=${wasAtTop ? 1 : 0} ` +
      `anchor=${restoreAnchor?.id ?? (anchor ? String(anchor.id) : "-")} dy=${Math.round(restoreAnchor?.dy ?? 0)} at=${anchorAt ?? "-"} ` +
      `from=${from} got=${res.offset}+${res.items.length}/${wlTotal} ` +
      `first=${wl?.firstVisible?.() ?? "-"} top=${Math.round(wl?.scroller.scrollTop ?? 0)} ` +
      `max=${Math.round((wl?.scroller.scrollHeight ?? 0) - (wl?.scroller.clientHeight ?? 0))}`
  );
  schedulePrefetch();
  // 文件失效检测只查**已加载**的行 —— 全量查一次 10 万个 id 是旧路径的成本
  refreshMissing(wlState.items);
  flushNavSwap(view);
}

/** 列表变了之后保持位置重绘（删除、置顶、收藏、新内容到达都走这里）。 */
function rerenderNow() {
  void renderWindow({ keepScroll: true });
}

function render({ keepScroll = false } = {}) {
  hideHoverPreview(); // 重绘后旧卡片已销毁，避免浮层残留
  // 卡片底色开关。放在 render 里而不是只在设置页绑定：任何一次重绘都保证
  // body 上的 class 与配置一致（启动首帧、切主题、外部改配置都能跟上）。
  applyCardGlass(settings?.cardGlass !== false);
  const view = document.getElementById("view");
  const toolbar = document.querySelector(".toolbar");
  const isSettings = currentView === "settings";
  // 设置页不需要搜索栏（需求 #1）
  toolbar.style.display = isSettings ? "none" : "";
  // 批量选中模式下搜索栏让位给选中操作条
  toolbar.classList.toggle("is-selecting", selectMode && !isSettings);
  syncSelectBar();
  // 设置页底部状态栏只留版本号：左侧条数与右侧垃圾桶按钮隐藏。
  // 用 visibility 而不是 display —— 网格是 1fr/auto/1fr 三列，display:none 会让版本号
  // 掉进第一列（1fr）而不再居中；隐藏但占位才能保持居中。
  document.querySelector(".statusbar").classList.toggle("is-settings", isSettings);
  if (isSettings) {
    // 作废在途的列表渲染：`renderWindow` 现在是「取页完成后才拆建」，
    // 若不拦住，切到设置页后回来的那次渲染会把设置页整个覆盖成列表。
    wlToken++;
    if (!settings) {
      // 配置没读到就不能按默认值整页渲染 —— 那会把所有开关画成「关」，让用户以为
      // 设置被重置（2026-12-16 实测）。给出明确状态并重新拉取，成功后重画本页。
      view.innerHTML = `<div class="empty"><div class="empty-title">设置读取中…</div>
        <div class="empty-sub">正在重新读取配置，稍等片刻</div></div>`;
      flushNavSwap(view);
      hideToTop();
      withBootRetry(() => invoke("get_settings"), "get_settings")
        .then((s) => {
          settings = s;
          if (currentView === "settings") render();
        })
        .catch(() => {});
      return;
    }
    // 设置页的滚动容器是 .settings-body，与列表的 .history 不是同一个。
    // 不单独保住它的话，任何一次重绘都会把设置页弹回顶部 —— 用户正看着
    // 某一项时后台来了新内容，页面就自己跳了。
    const prevBodyTop = keepScroll
      ? (view.querySelector(".settings-body")?.scrollTop ?? 0)
      : 0;
    // 切栏目时用「记住位置」的值；同一栏目内的重绘仍用 prevBodyTop
    const restoreTo =
      pendingScrollRestore !== null ? pendingScrollRestore : prevBodyTop;
    view.innerHTML = settingsHtml();
    bindSettings(view);
    const nextBody = view.querySelector(".settings-body");
    pendingScrollRestore = null;
    if (restoreTo > 0 && nextBody) nextBody.scrollTop = restoreTo;
    // 设置页整块是新 DOM：滑块要重新挂载（挂载是幂等的，重复调无副作用）
    initMotion(view);
    flushNavSwap(view);
    hideToTop();
    return;
  }

  // 「文件」入口保留，但文件复制关闭时（默认）只给一个说明页，不列任何条目
  if (currentView === "files" && !fileCopyOn()) {
    // 同上：说明页不是列表，别让在途的列表渲染回来覆盖它
    wlToken++;
    pendingAnchor = null; // 说明页不渲染列表，切页锚点别留给后面的重绘
    document.getElementById("status-count").textContent = "共 0 条";
    view.innerHTML = `<div class="empty">
      <div class="empty-title">文件复制已关闭</div>
      <div class="empty-sub">可在「设置 → 数据 → 记录」里打开</div>
    </div>`;
    hideToTop();
    return;
  }

  // 列表真相在后端：重绘统一交给窗口路径（旧的全量 filtered 渲染已移除）
  void renderWindow({ keepScroll });
}

/**
 * 局部删除：只摘掉被删的那几张卡片，不整表重绘。
 *
 * 为什么不用 `render({ keepScroll: true })`：那会 `view.innerHTML = ""` 重建
 * 整张列表，中间有一帧是空的（观感就是「跳一下」）；而且它恢复的是相同
 * scrollTop 数值 —— 删掉视口上方的条目时，正在看的内容会整体上移一条。
 *
 * 这里改成：摘掉 DOM 后浏览器自然让下方内容上提填补；若被删的卡片原本在
 * 视口上方，把这段高度从 scrollTop 扣回来，其余内容的视觉位置纹丝不动。
 */
function removeCards(ids) {
  const drop = new Set(ids);
  if (drop.size === 0) return;
  // 索引同步：批量删除 / 清失效之后，这些 id 在 `items` 里已经不存在了。
  // 原先这行写在 `return` 之后的死区里，于是它们变成幽灵 id（下次批量删会带上
  // 一起发给后端、后端忽略；但「共 N 条」和上限判断会偏大）。
  items = items.filter((i) => !drop.has(i.id));
  // 数据在后端：重取当前窗口并按锚点还原位置（不需要手工扣高度）
  rerenderNow();
}

/** 各视图的空态文案（需求 #5），搜索时显示「暂无 xxx 相关内容」（需求 #3） */
function emptyHtml() {
  const trunc = (s, n = 12) =>
    s.length > n ? s.slice(0, n) + "..." : s;
  if (query) {
    return `<div class="empty"><div class="empty-title">暂无 ${escFmt(
      trunc(query)
    )} 相关内容</div></div>`;
  }
  const titles = {
    history: ["暂无内容", "复制点东西试试，会自动记录到这里"],
    text: ["暂无文本", "复制的文本会出现在这里"],
    favorites: ["暂无收藏", "右键条目选「收藏」即可"],
    images: ["暂无图片", "复制的图片会出现在这里"],
    files: ["暂无文件", "复制的文件会出现在这里"],
  };
  const [title, sub] = titles[currentView] || titles.history;
  // 历史视图补第三条操作提示：巡览是「事先讲」，这里是「当场讲」——
  // 用户第一次真正需要知道「还能右键」的时刻，就是他盯着这张空列表的时候。
  // 其余分类不加：那里已经在讲自己的事了，再堆一句反而乱。
  const tip =
    !query && currentView === "history"
      ? `<div class="empty-tip">右键卡片有更多操作 · 悬停 1 秒看更多内容</div>`
      : "";
  return `<div class="empty"><div class="empty-title">${title}</div>
    <div class="empty-sub">${sub || ""}</div>${tip}</div>`;
}

/**
 * 把一条内容填进**已有的**卡片节点（行池复用就是反复调它）。
 *
 * 与旧写法的区别只有两处：清空旧内容、事件用属性赋值而不是 addEventListener ——
 * 后者在复用节点上会越绑越多，滚一遍列表就绑出几十个回调。
 */
function fillCard(card, item) {
  card.innerHTML = "";
  const pinned = isPinnedIn(item, currentView); // 置顶按分类独立，只看当前分类
  card.className =
    "card" +
    (pinned ? " is-pinned" : "") +
    (selectMode && selectedIds.has(item.id) ? " is-selected" : "");
  card.dataset.id = item.id;

  // 内容区
  const body = document.createElement("div");
  body.className = "card-body";
  const meta = document.createElement("div");
  meta.className = "card-meta";
  // 徽章统一用 .tag（几何一致、颜色区分语义）。
  // 「视图本身已经隐含」的标签不再显示，否则整列重复同一个词反而更吵：
  //   文本/图片/文件 视图 → 不显示类型徽章；收藏视图 → 不显示「已收藏」。
  //   历史视图是混合的，全部显示；置顶是按分类独立的，任何视图都显示。
  const hideKind =
    currentView === "text" || currentView === "images" || currentView === "files";
  const hideFav = currentView === "favorites";
  // kind 同时进 class 与文案，必须白名单：外部字符串不能原样拼进 innerHTML
  const kind = KIND_LABEL[item.kind] ? item.kind : "text";
  meta.innerHTML =
    (hideKind
      ? ""
      : `<span class="tag tag-kind tag-kind-${escFmt(kind)}">${KIND_LABEL[kind]}</span>`) +
    // 子类型徽章：任何视图都显示（它不是分类，而是「这条内容是什么」的提示，
    // 在「文本」视图里尤其有用 —— 那里所有条目都叫文本，靠它才分得出代码和链接）
    (SUBTYPE_BADGE[item.subtype]
      ? `<span class="tag ${SUBTYPE_BADGE[item.subtype][0]}">${SUBTYPE_BADGE[item.subtype][1]}</span>`
      : "") +
    (pinned ? '<span class="tag tag-pinned">已置顶</span>' : "") +
    (item.favorite && !hideFav ? '<span class="tag tag-fav">已收藏</span>' : "") +
    // 「截图」= 微信 / QQ / 系统截图工具或轻贴 Alt+Q 截的图。分类只体现在磁盘
    // 目录上，列表里看不出来；给个徽章才分得清「我截的」和「我复制的」。
    (item.shot ? '<span class="tag tag-shot">截图</span>' : "") +
    // 「已编辑」= 在全文编辑里改过并保存后落成的新条目。原文条目始终保留不动，
    // 两条内容相近、挨在一起，靠这个徽章才能一眼分清哪条是自己改过的。
    (item.edited ? '<span class="tag tag-edited">已编辑</span>' : "") +
    // 时间放最后，靠 CSS 的 margin-left:auto 推到最右
    `<span class="card-time" data-ts="${item.ts}">${timeStr(item.ts)}</span>`;
  body.appendChild(meta);

  if (item.kind === "image") {
    // 图片条目：内容区放小缩略图（不显示「[图片]」占位字），
    // 大图仍由鼠标悬浮时的浮层给出（见 bindHoverPreview）
    const img = document.createElement("img");
    img.className = "card-image";
    img.alt = "图片";
    // 不在此处读图：交给 observeImages() 等卡片滚入可视区再加载，
    // 否则一次渲染几十张图会同时产生几十个大 BMP 字符串（内存峰值飙升）
    img.dataset.imgId = item.id;
    body.appendChild(img);
  } else {
    const preview = document.createElement("div");
    // 按子类型给不同排版：代码/Markdown 用等宽字体并着色，链接整体染成链接色。
    // 富文本（html_path）在卡片上仍显示纯文本 —— 小卡片里排版 HTML 收益低、
    // 而且高度会失控；完整排版放在「查看」里做。
    const sub = item.subtype;
    preview.className = "card-preview" + (sub ? ` is-${sub}` : "");
    if (sub === "code" || sub === "markdown") {
      // cardPreviewHtml 内部对每一段都做了转义，可以安全赋给 innerHTML
      preview.innerHTML = cardPreviewHtml(item.preview || "", sub);
    } else if (sub === "link") {
      preview.textContent = item.preview || "";
      // 域名单独提出来做视觉锚点（不改变文本内容）
      const host = hostOf(item.preview || "");
      if (host) preview.title = host;
    } else {
      preview.textContent = item.preview || "";
    }
    body.appendChild(preview);
  }
  card.appendChild(body);

  // 悬浮 1s 弹补充内容：图片给大图、文本给更多行、文件给路径清单。
  // 三种类型共用同一个浮层 —— 定位 / 显隐 / 延迟这套逻辑与类型无关，只该有一份。
  bindHoverPreview(card, item);

  // 左键 → 复制回剪贴板；批量选中模式下改为切换选中
  card.onclick = () => {
    if (selectMode) {
      toggleSelect(item.id, card);
      return;
    }
    copyBack(item);
  };
  card.oncontextmenu = (e) => {
    e.preventDefault();
    e.stopPropagation();
    openContextMenu(e.clientX, e.clientY, item);
  };
}

// ---------------------------------------------------------------------------
// 悬浮补充信息浮层（图片 / 文本 / 文件 共用一份）
//
// 卡片本体只能放一张小缩略图或 2 行摘要，鼠标停留 1s 后按类型补更多内容：
//   图片 → 卡片旁弹大图
//   文本 → 比卡片预览多几行，超出截断
//   文件 → 前 5 条路径，其余折叠成「…另有 N 个」
//
// 只做**一个**浮层盒子：定位、显隐、延迟这套逻辑跟内容类型无关。
// 若按类型各造一个浮层，这份逻辑就会变成三份，日后改延迟 / 改边界必然不同步。
// ---------------------------------------------------------------------------

/**
 * 图片缓存：key = 条目 id，value = **降采样后**的小尺寸 JPEG dataURL。
 *
 * ⚠️ 关键约束：`get_image` 返回的是**未压缩的 BMP**（1080p 一张 ≈ 8MB，
 * base64 后 ≈ 11MB）。若把原图直接缓存或塞进 <img>，几十张图就能吃掉几百 MB
 * —— 实测 WebView2 峰值 528MB，元凶就在这里。所以一律先用 canvas 缩到
 * 最长边 ≤ IMAGE_MAX_EDGE 再缓存，单张降到几十 KB；原始字符串只是局部变量，
 * 函数返回后即可回收，绝不常驻。
 */
const imageCache = new Map();
const IMAGE_CACHE_MAX = 16;
// 卡片缩略图最大 160×60、悬浮预览最大 340×260；512 对 1.5x 高 DPI 也够用。
// 注意：dataURL 字符串很小，但 Chromium 会为每张图保留**解码后的位图**
// （RGBA 约 边长²×4 字节），512 时约 1MB/张、30 张约 30MB；若放到 720
// 则约 2MB/张、60 张可达 120MB —— 这才是图片真正吃掉的内存。
const IMAGE_MAX_EDGE = 512;
let previewBox = null;
let previewTimer = null;

/** 把原始 dataURL 降采样成小尺寸 JPEG（最长边 ≤ maxEdge） */
function shrinkImage(dataUrl, maxEdge, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth;
        const h = img.naturalHeight;
        if (!w || !h) return reject(new Error("图片尺寸无效"));
        const scale = Math.min(1, maxEdge / Math.max(w, h));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(w * scale));
        canvas.height = Math.max(1, Math.round(h * scale));
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", quality));
      } catch (e) {
        reject(e);
      }
    };
    img.onerror = () => reject(new Error("图片解码失败"));
    img.src = dataUrl;
  });
}

/** 读取图片（返回降采样后的 dataURL）；命中缓存则不再走 IPC / 磁盘。缩略图与预览共用。 */
async function loadImage(id) {
  const hit = imageCache.get(id);
  if (hit) return hit;
  // 2.1.10 灾难修复：这里原先走 get_image——整张未压缩 BMP（微信原图可达
  // 上百 MB）base64 后经 IPC 进来，<img> 解码峰值直接打爆 WebView2（页面
  // 「内存不足」白屏，且每次启动列表都会重演）。现改用 Rust 侧生成的缩略图
  // （PNG 长边 ≤512，几十 KB），原图永远不进前端；回贴走 copy_back 在
  // Rust 侧读文件，不受影响。
  const raw = await invoke("get_image_thumb", { id: id });
  // Rust 已保证 ≤512px；shrinkImage 保留为兜底（万一未来返回大图）
  const url = await shrinkImage(raw, IMAGE_MAX_EDGE).catch(() => raw);
  imageCache.set(id, url);
  if (imageCache.size > IMAGE_CACHE_MAX) {
    imageCache.delete(imageCache.keys().next().value);
  }
  return url;
}

/**
 * 缩略图：按需加载 + 视野外释放解码位图。
 *
 * 为什么必须做「释放」：渲染进程的内存大头不是 DOM 节点，而是**图片的解码位图**
 * （canvas 降采样后仍是 ≤512px 的位图，每张约 0.5–1MB；实测 54 张图滚过一遍后
 * 渲染进程专用工作集从 ~40MB 涨到 ~110MB）。Chromium 只要 <img> 还挂着 src，
 * 就会一直持有解码数据，所以必须主动清掉。
 *
 * 释放前先把图片盒子的实际尺寸写进行内样式：清掉 src 后盒子不会塌陷，
 * **布局与滚动条位置完全不变**，观感零影响。再次滚回来时从 imageCache 命中
 * dataURL（不再走 IPC/磁盘），重新解码即可。
 */
let imgObserver = null;
let imgObserverRoot = null;

/**
 * 拿到当前滚动容器对应的观察器，**能复用就复用**。
 *
 * 原先每次 `onRendered` 都 `disconnect()` + `new IntersectionObserver()`：图片列表
 * 快滚时每帧拆挂一次，白白重建观察器（审查 B2）。只有 root 换了才需要重建 ——
 * root 是 `.history` 滚动容器，而 `ensureWindow` 每次渲染都会建新的，旧 scroller
 * 脱离文档后旧 observer 也就跟着废了。
 */
function ensureImgObserver(rootEl) {
  if (imgObserver && imgObserverRoot === rootEl) return imgObserver;
  imgObserver?.disconnect();
  imgObserverRoot = rootEl;
  imgObserver = new IntersectionObserver(
    (entries) => {
      for (const en of entries) {
        const img = en.target;
        if (!img.isConnected) continue;
        const state = img.dataset.imgLoaded;

        if (en.isIntersecting) {
          // 已加载 / 正在加载 → 无需处理
          if (state === "1" || state === "loading") continue;
          const id = img.dataset.imgId;
          if (!id) continue;
          img.dataset.imgLoaded = "loading";
          loadImage(id)
            .then((url) => {
              if (!img.isConnected) return;
              img.src = url;
              img.dataset.imgLoaded = "1";
            })
            .catch((e) => {
              img.dataset.imgLoaded = "0";
              // 失败两种可能：文件缺失/损坏（老行为，移除）；或图片超大被
              // get_image 拒绝（2.1.10 灾难条目，需保留占位让用户能选中删除）
              if (String(e).includes("过大")) {
                img.removeAttribute("src");
                img.textContent = "图片过大，无法显示\n可右键删除";
                img.classList.add("is-oversize");
              } else {
                img.remove(); // 文件缺失/损坏 → 不占位
              }
            });
        } else if (state === "1") {
          // 远离视野（>700px）→ 固化尺寸后释放解码位图
          const r = img.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            img.style.width = r.width + "px";
            img.style.height = r.height + "px";
          }
          img.removeAttribute("src");
          img.dataset.imgLoaded = "0";
        }
      }
    },
    { root: rootEl, rootMargin: "700px 0px" }
  );
  return imgObserver;
}

/**
 * 登记图片懒加载。
 *
 * `rows` 为空时扫整个容器（首次渲染 / 容器重建）；传了行列表就只处理这几行 ——
 * `onRendered` 每帧只新填几十行，没有必要全量扫（审查 B3）。
 */
function observeImages(rootEl, rows = null) {
  const ob = ensureImgObserver(rootEl);
  const targets = rows
    ? rows.flatMap((row) => [...row.querySelectorAll(".card-image[data-img-id]")])
    : [...rootEl.querySelectorAll(".card-image[data-img-id]")];
  for (const el of targets) {
    // 行池节点被复用时 innerHTML 会重建，新节点没有这个标记，自然会重新登记
    if (el.dataset.imgObserved === "1") continue;
    el.dataset.imgObserved = "1";
    ob.observe(el);
  }
}

/** 主界面只维护「有没有建过」这一份状态，骨架与内容槽由 `preview.js` 提供。 */
function ensurePreviewBox() {
  if (!previewBox) previewBox = createPreviewBox();
  return previewBox;
}

function hideHoverPreview() {
  if (previewTimer) {
    clearTimeout(previewTimer);
    previewTimer = null;
  }
  if (previewBox && !previewBox.hidden) resetPreviewBox(previewBox);
}

/** 浮层与卡片之间的间距 / 与窗口边缘的安全距离 */
const PREVIEW_GAP = 12;
const PREVIEW_EDGE = 8;

/**
 * 给浮层找位置：**四个方向挨个试，谁放得下就用谁**。
 *
 * 为什么不只做「右 → 左 → 夹回视口」：窗口只有 1060×690，卡片常常贴在列表底部。
 * 这时卡片右侧垂直方向根本放不下（`y + h` 会超出窗口），旧逻辑的做法是算出坐标
 * 再硬夹回视口 —— 结果是浮层压在卡片自己身上，用户正看着的那条被盖住了。
 *
 * 顺序按「离鼠标近、又不挡内容」排：
 *   右 → 左（与卡片垂直居中对齐，视线不用上下跳）
 *   → 下 → 上（横向与卡片左对齐；上下方向通常离鼠标更远，但至少不挡卡片）
 *   → 最后兜底：居中并夹进视口（宁可盖住一点也不跑到窗口外）
 *
 * 判定用「完整放得下」而不是「部分可见」：这个浮层是纯展示层，被裁掉一角就等于
 * 内容丢了，不像提示气泡那样可以容忍。
 */
function placePreview(box, card) {
  const r = card.getBoundingClientRect();
  const w = box.offsetWidth;
  const h = box.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const midY = r.top + r.height / 2 - h / 2;
  const midX = r.left + r.width / 2 - w / 2;

  const candidates = [
    { x: r.right + PREVIEW_GAP, y: midY }, // 右
    { x: r.left - PREVIEW_GAP - w, y: midY }, // 左
    { x: r.left, y: r.bottom + PREVIEW_GAP }, // 下
    { x: r.left, y: r.top - PREVIEW_GAP - h }, // 上
    { x: midX, y: midY }, // 兜底
  ];

  const fits = ({ x, y }) =>
    x >= PREVIEW_EDGE &&
    y >= PREVIEW_EDGE &&
    x + w <= vw - PREVIEW_EDGE &&
    y + h <= vh - PREVIEW_EDGE;

  const pick = candidates.find(fits) || candidates[candidates.length - 1];
  const clamp = (v, min, max) => Math.max(min, Math.min(v, max));
  box.style.left = `${clamp(pick.x, PREVIEW_EDGE, Math.max(PREVIEW_EDGE, vw - w - PREVIEW_EDGE))}px`;
  box.style.top = `${clamp(pick.y, PREVIEW_EDGE, Math.max(PREVIEW_EDGE, vh - h - PREVIEW_EDGE))}px`;
}



function bindHoverPreview(card, item) {
  // 复用节点：上一次绑的回调必须清掉，否则鼠标一进会拿到旧条目
  card.onmouseenter = null;
  card.onmouseleave = null;
  if (!hasMoreToPreview(item)) return;
  // 悬浮多久才弹浮层。
  //
  // 演进：120ms（一碰就弹，扫过列表连弹十几次，晃眼且白触发缩略图加载）
  //   → 2000ms（用户嫌长）→ 1000ms。
  // 1s 是个平衡点：快速扫过列表不会触发，停下来看一眼时也不觉得迟。
  // 图片 / 文本 / 文件统一 1s，同一份列表里弹得快慢不一会显得很随意。
  const HOVER_DELAY_MS = 1000;
  card.onmouseenter = () => {
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = setTimeout(() => showHoverPreview(card, item), HOVER_DELAY_MS);
  };
  card.onmouseleave = hideHoverPreview;
}

async function showHoverPreview(card, item) {
  previewTimer = null;
  if (!card.isConnected || !card.matches(":hover")) return;

  const box = ensurePreviewBox();

  if (item.kind === "image") {
    let url;
    try {
      url = await loadImage(item.id);
    } catch {
      return; // 图片文件缺失/损坏 → 不弹预览
    }
    // 读取期间鼠标可能已移开
    if (!card.isConnected || !card.matches(":hover")) return;
    const { img } = pickSlot(box, "image");
    // 图片尺寸只有加载完才准，加载后重新定位一次
    img.onload = () => {
      if (!box.hidden) placePreview(box, card);
    };
    img.src = url;
    box.hidden = false;
    placePreview(box, card);
    return;
  }

  if (item.kind === "files") {
    const { files } = pickSlot(box, "files");
    fillFiles(files, item);
    box.hidden = false;
    placePreview(box, card);
    return;
  }

  // 文本：卡片上只有 2 行摘要，这里多给几行。
  // 必须读全文 —— `item.preview` 本身就是截断过的摘要，拿它渲染等于把卡片内容重复一遍。
  let data;
  try {
    data = await invoke("get_full_content", { id: item.id });
  } catch {
    return;
  }
  if (!card.isConnected || !card.matches(":hover")) return;
  const { text } = pickSlot(box, "text");
  text.textContent = guardPreviewText(data.text || "");
  box.hidden = false;
  placePreview(box, card);
}

/// `plain = true` 表示「只要文字、不要格式」。
///
/// 默认 `false` 走原格式：用户当初复制的是带格式的内容，粘回去理应是带格式的。
/// 纯文本入口放在右键菜单里（记事本、终端、代码编辑器这类场景才需要）。
async function copyBack(item, plain = false) {
  try {
    // copy_back 返回可选的提示串（文件条目：部分原文件已失效；文本条目：用了哪种格式）
    const warn = await invoke("copy_back", { id: item.id, plain });
    toast(warn || "已复制到剪贴板");
  } catch (e) {
    toast("复制失败，请重试");
  }
  // 复制完立刻重查这一条：原文件可能刚被删或挪走，而列表上的「已失效」是**渲染时**
  // 算出来的 —— 不在这里补一刀，用户看到的就是「提示已经不存在，但卡片上没有任何标记」，
  // 两个信息互相打架，还得手动触发重绘才一致。
  // 部分失效（只跳过其中一个）同样要标，因为失效的判定本来就是「有一个不存在就算」。
  if (item.kind === "files") await recheckMissing([item.id]);
}

// ---------------------------------------------------------------------------
// 文件条目失效检测
//
// 文件条目存的是**路径引用**（files/<id>.txt），不是文件副本。原文件被移动、改名或
// 删除后，条目还在，但粘贴不出来。这里在渲染后异步查一次存在性，给失效的卡片打标记。
// 只做 exists()（元数据查询，不读内容），开销可以忽略。
// ---------------------------------------------------------------------------

let missingFiles = new Set();

async function refreshMissing(list) {
  const ids = list.filter((i) => i.kind === "files").map((i) => i.id);
  if (ids.length === 0) {
    if (missingFiles.size) {
      missingFiles = new Set();
      applyMissingMarks();
    }
    return;
  }
  try {
    missingFiles = new Set(await invoke("check_files_alive", { ids }));
  } catch {
    return; // 查询失败就不标记，不能因此打断列表渲染
  }
  applyMissingMarks();
}

/**
 * 只重查这几个 id，把结论并进 missingFiles 并**增量**刷新徽章。
 *
 * 与 `refreshMissing` 的分工：那个是「整屏重算」，只在渲染之后跑一次；
 * 这个是「事后补一刀」，用于复制失败这类**刚刚才知道**状态变了的情形。
 *
 * 走增量而不是整屏重渲：用户正看着列表，不能因为一次复制失败就把滚动位置顶掉 ——
 * 这也正是「无感」的含义，标记自己浮出来，画面不动。
 */
async function recheckMissing(ids) {
  if (ids.length === 0) return;
  let dead;
  try {
    dead = await invoke("check_files_alive", { ids });
  } catch {
    return; // 查询失败就不动标记，不能因此打断复制流程
  }
  const deadSet = new Set(dead);
  for (const id of ids) {
    if (deadSet.has(id)) missingFiles.add(id);
    else missingFiles.delete(id); // 文件又回来了（撤销删除/移回来）也要能恢复
  }
  applyMissingMarks();
}

/** 把失效状态同步到已渲染的卡片上（新追加的批次也要过一遍） */
/**
 * 给卡片打「已失效」徽章。
 *
 * `root` 为空时扫整页 —— 数据变化后必须全量重标（`refreshMissing` 回来、清失效之后）。
 * 传元素时只处理这一行：`onRendered` 每帧都有新填的行，原来无参调用会把「填充几十行」
 * 变成「扫全表」（审查 B3）。
 */
function applyMissingMarks(root = document) {
  const cards = root.matches?.(".card")
    ? [root]
    : [...root.querySelectorAll(".card")];
  for (const el of cards) {
    const missing = missingFiles.has(el.dataset.id);
    el.classList.toggle("is-missing", missing);
    const meta = el.querySelector(".card-meta");
    if (!meta) continue;
    const tag = meta.querySelector(".tag-missing");
    if (missing && !tag) {
      const s = document.createElement("span");
      s.className = "tag tag-missing";
      s.textContent = "已失效";
      // 必须插到时间**之前**：时间是 margin-left:auto 推到最右的，
      // 若用 appendChild 它会落到时间右边，破坏「徽章在左、时间靠右」的布局。
      const time = meta.querySelector(".card-time");
      if (time) meta.insertBefore(s, time);
      else meta.appendChild(s);
    } else if (!missing && tag) {
      tag.remove();
    }
  }
}

// ---------------------------------------------------------------------------
// 右键上下文菜单
// ---------------------------------------------------------------------------

let ctxMenuEl = null;

/** 右键菜单图标（16×16 描边风格，与侧栏 .nav-icon 同一套语言）。
 *  颜色不写死 —— stroke 用 currentColor，于是危险项的红色图标自动跟着 `.danger` 走。 */
const CTX_ICONS = {
  // 眼睛 = 查看
  view: '<svg viewBox="0 0 16 16"><path d="M1.6 8s2.4-4.6 6.4-4.6S14.4 8 14.4 8s-2.4 4.6-6.4 4.6S1.6 8 1.6 8z"/><circle cx="8" cy="8" r="2"/></svg>',
  // 两张叠起来的纸 = 复制
  copy: '<svg viewBox="0 0 16 16"><rect x="5.6" y="5.6" width="8.4" height="8.4" rx="1.6"/><path d="M10.4 5.6V3.6A1.6 1.6 0 008.8 2H3.6A1.6 1.6 0 002 3.6v5.2a1.6 1.6 0 001.6 1.6h2"/></svg>',
  // 铅笔 = 编辑
  edit: '<svg viewBox="0 0 16 16"><path d="M2.2 13.8l.9-3.3 7.2-7.2a1.5 1.5 0 012.4 0l1 1a1.5 1.5 0 010 2.4l-7.2 7.2z"/><path d="M9.4 4.1l2.5 2.5"/></svg>',
  // 图钉 = 置顶
  pin: '<svg viewBox="0 0 16 16"><path d="M9.6 1.6l4.8 4.8-1.3 1.2-.7-.2-2.3 2.3.3 2.5-1.5 1.5-2.2-2.2-3.2 3.2-.9-.9 3.2-3.2-2.2-2.2 1.5-1.5 2.5.3 2.3-2.3-.2-.7z"/></svg>',
  // 星星 = 收藏
  star: '<svg viewBox="0 0 16 16"><path d="M8 1.9l1.9 4.2 4.4.5-3.3 3 .9 4.5L8 11.9l-3.9 2.2.9-4.5-3.3-3 4.4-.5z"/></svg>',
  // 方框打勾 = 批量选中
  select:
    '<svg viewBox="0 0 16 16"><rect x="2.2" y="2.2" width="11.6" height="11.6" rx="2.4"/><path d="M5.4 8.2l1.9 1.9 3.5-4"/></svg>',
  // 垃圾桶 = 删除
  trash:
    '<svg viewBox="0 0 16 16"><path d="M2.5 4h11M6.5 2h3M4 4l.7 9a1.5 1.5 0 001.5 1.4h3.6a1.5 1.5 0 001.5-1.4L12 4M6.7 7v4.5M9.3 7v4.5"/></svg>',
};

function closeContextMenu() {
  if (ctxMenuEl) {
    ctxMenuEl.remove();
    ctxMenuEl = null;
  }
}

/** 通用浮层菜单。entries = [{ label, act, icon?, danger?, disabled? } | { sep: true }] */
function showMenu(x, y, entries) {
  closeContextMenu();

  const menu = document.createElement("div");
  menu.className = "ctx-menu";

  for (const entry of entries) {
    if (entry.sep) {
      const sep = document.createElement("div");
      sep.className = "ctx-sep";
      menu.appendChild(sep);
      continue;
    }
    const btn = document.createElement("button");
    btn.className = "ctx-item" + (entry.danger ? " danger" : "");
    if (entry.icon) {
      const ic = document.createElement("span");
      ic.className = "ctx-icon";
      ic.innerHTML = entry.icon;
      btn.appendChild(ic);
    }
    // 文字单独占一格（flex:1）：这样整行都是可点区域，长文案也不会把图标挤扁
    const label = document.createElement("span");
    label.className = "ctx-label";
    label.textContent = entry.label;
    btn.appendChild(label);
    btn.disabled = !!entry.disabled;
    btn.onclick = () => {
      closeContextMenu();
      entry.act();
    };
    menu.appendChild(btn);
  }

  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(x, window.innerWidth - rect.width - 8)) + "px";
  menu.style.top = Math.max(4, Math.min(y, window.innerHeight - rect.height - 8)) + "px";
  ctxMenuEl = menu;
}

// ---------------------------------------------------------------------------
// 全文详情弹窗（查看态 + 编辑态）
//
// 起因：列表只显示 preview（**开头几行的摘要**），长文本根本看不全。
// 方案参考 CopyQ 的「Show Item Content」：用一个独立窗口显示全文。
// 正文用 <pre> 保留换行与缩进，并且可选中 —— 这个弹窗的主要用途就是
// 「读一遍」或「挑一段复制」，两者都要求格式不乱。
//
// 编辑按「**编辑副本**」设计：保存 = 写剪贴板，**不改历史里那条记录**。
// 理由：历史必须忠实反映「当初复制了什么」，能原地改会让人怀疑
// 「我明明复制的是 A，怎么变成 B 了」；且剪贴板历史常被当安全网，改动不可逆是大事。
// ---------------------------------------------------------------------------

let detailItem = null;
/// 编辑缓冲的**原始内容**：用于「取消编辑」与判断是否有未保存改动
let detailOriginal = "";
/// 后端是否因过长而截断了正文。截断时**禁止编辑** —— 否则保存会把
/// 截断后的内容写回剪贴板，等于静默丢数据。
let detailTruncated = false;
/// 弹窗是不是**直接以编辑态打开的**（右键「编辑」进来）。
///
/// 决定「取消编辑」落到哪里：从查看态点「编辑」进来的，取消应当退回查看态
/// （刚才还在读，退回去才顺）；一进来就是编辑态的，压根没有「刚才读到的画面」
/// 可回，再退回查看态等于凭空多出一屏用户没要的内容 —— 所以取消直接关窗。
let detailEnteredInEdit = false;

const $detail = (id) => document.getElementById(id);

/** 当前详情条目能否编辑：只有文本可以。
 *
 * 与右键菜单同一条规则，两处必须一致 —— 菜单里不给「编辑」的文件条目，
 * 若在「查看」弹窗里又冒出个编辑按钮，等于留了条小路绕过规则。
 * 根因：文件条目存的是路径清单，编辑后写回剪贴板会退化成一段纯文本，
 * 粘出去不再是一批文件，语义整个丢了。 */
function canEditDetail() {
  return detailItem?.kind === "text";
}

/** 查看态 / 编辑态互斥切换 */
/// 当前详情弹窗的上下文（退出编辑态要重放渲染）
let detailCtx = null;

/// 按格式渲染详情正文，返回是否用了「排版」而不是纯文本。
///
/// 优先级刻意如此：
///   Markdown 排版 > 富文本白名单 > 代码高亮 > 纯文本
/// Markdown 条目即使带着 html 也优先排版源码 —— 用户的原话是「查看里怎么还是一堆
/// markdown 原符号」，他要的就是渲染后的样子。
/// 图片未显示时的说明条。
///
/// 三种原因分开讲，因为用户的处置方式完全不同：
///   external —— 网页外链图，我们不替用户发请求（隐私）；想保留就回原网页另存为
///   too-large —— 单张太大，超过保留上限
///   missing   —— 文件丢了（被清理或手动删过）
function richImageNote(drops) {
  const count = (k) => drops.filter((d) => d === k).length;
  const ext = count("drop-img:external");
  const big = count("drop-img:too-large");
  const lost = count("drop-img:missing");
  if (!ext && !big && !lost) return null;

  const box = document.createElement("div");
  box.className = "detail-note";

  const head = document.createElement("strong");
  const facts = [];
  if (ext) facts.push(`${ext} 张外链图片未显示`);
  if (big) facts.push(`${big} 张图片体积过大未保留`);
  if (lost) facts.push(`${lost} 张图片文件已不存在`);
  head.textContent = facts.join("，").trim();
  box.appendChild(head);

  const why = document.createElement("div");
  why.className = "detail-note-why";
  const lines = [];
  if (ext) {
    lines.push("外链图片来自网页。轻贴不会替你访问这些地址——那样等于告诉对方服务器你在读什么。");
    lines.push("需要这些图时：在原网页上右键图片 →「图片另存为」保存到本地，再把本地文件复制进轻贴。");
  }
  if (big) lines.push("过大的图片不落盘（单张上限约 3MB），以免一条记录占掉几十 MB。");
  if (lost) lines.push("图片文件可能已被清理或手动删除；文字与排版仍在，复制出去不会带图。");
  why.textContent = lines.join(" ");
  box.appendChild(why);

  return box;
}

function renderDetailBody(item, data) {
  const body = $detail("detail-body");
  if (!body || !data) return false;
  body.className = "detail-body";
  body.replaceChildren();

  const sub = item?.subtype;

  if (sub === "markdown" && data.text) {
    body.classList.add("is-rich");
    // renderMarkdown 内部对每一段都做了转义，可以安全赋给 innerHTML
    body.innerHTML = renderMarkdown(data.text);
    return true;
  }

  if (data.html) {
    const drops = [];
    // 内联图在存储时被拆成独立文件（`data-qt-img="n"`），这里按编号取回 data URL
    const richMap = new Map(Object.entries(data.rich_images || {}));
    const frag = sanitizeRichHtml(data.html, (kind) => drops.push(kind), richMap);
    // 丢弃项汇总成一条日志（复用现成的前端上报通道，不另造一套）。
    // 逐项上报会让一条内容刷几十行，把真正有用的上下文挤掉。
    if (drops.length) {
      const kinds = [...new Set(drops)].slice(0, 5).join(",");
      reportFrontend("WARN", "format", `富文本过滤丢弃 ${drops.length} 项：${kinds}`);
    }
    // 片段为空不能直接返回：那会摆出一个空白面板，用户以为内容丢了。
    // 典型来源是「只有 CF_HTML 头、正文缺失」的坏数据 —— 落到下面按纯文本显示，
    // 至少还能看到文字。
    if (frag.childNodes.length > 0) {
      body.classList.add("is-rich");
      body.appendChild(frag);
      // 有图没显示出来，要说明「为什么」以及「怎么办」——
      // 否则用户只会觉得「这软件把图弄丢了」。
      const note = richImageNote(drops);
      if (note) body.insertBefore(note, body.firstChild);
      return true;
    }
  }

  if (sub === "code") {
    body.classList.add("is-rich");
    body.innerHTML = `<pre class="md-code"><code>${highlightCode(data.text)}</code></pre>`;
    return true;
  }

  body.textContent = data.text;
  return false;
}

function setDetailMode(mode) {
  const editing = mode === "edit";
  $detail("detail-body").hidden = editing;
  $detail("detail-editor").hidden = !editing;
  $detail("detail-select").hidden = editing;
  // 不可编辑的条目连「编辑」按钮都不给，且**退出编辑态时也不能重新冒出来**
  $detail("detail-edit").hidden = editing || !canEditDetail();
  $detail("detail-copy").hidden = editing;
  $detail("detail-copy-plain").hidden = editing;
  $detail("detail-close").hidden = editing;
  $detail("detail-revert").hidden = !editing;
  $detail("detail-save").hidden = !editing;
  if (editing) {
    $detail("detail-editor").focus();
  } else {
    // 退出编辑时丢弃改动，视图回到原文
    $detail("detail-editor").value = detailOriginal;
    // 必须走渲染而不是直接塞纯文本：否则「编辑一次再退出」，Markdown / 富文本的
    // 排版就退回成源码，用户会以为渲染只生效一次。
    if (!detailCtx || !renderDetailBody(detailCtx.item, detailCtx.data)) {
      $detail("detail-body").textContent = detailOriginal;
    }
    window.getSelection()?.removeAllRanges();
    $detail("detail-select").textContent = "全选";
  }
}

function isDetailEditing() {
  const ed = $detail("detail-editor");
  return !!ed && !ed.hidden;
}

function enterDetailEdit() {
  if (!detailItem || !canEditDetail()) return;
  // 截断的内容不能编辑：保存会把截断结果写回去 → 静默丢数据
  if (detailTruncated) {
    toast("内容过长，不便在此编辑；可先「复制全文」到别处处理");
    return;
  }
  setDetailMode("edit");
}

async function openDetail(item, { startEdit = false } = {}) {
  const mask = $detail("detail-modal");
  const body = $detail("detail-body");
  const meta = $detail("detail-meta");
  const title = $detail("detail-title");
  if (!mask || !body || !meta || !title) return;

  title.textContent = item.kind === "files" ? "全部路径" : "全文";
  meta.textContent = "读取中…";
  body.textContent = "";

  let data;
  try {
    data = await invoke("get_full_content", { id: item.id });
  } catch (err) {
    toast("读取失败，请重试");
    return;
  }

  detailItem = item;
  detailOriginal = data.text;
  detailTruncated = !!data.truncated;
  detailCtx = { item, data };
  renderDetailBody(item, data);
  $detail("detail-editor").value = data.text;

  // 规模信息：帮助判断内容大小，也是「有没有被截断」的唯一提示
  const parts = [
    `共 ${data.totalChars.toLocaleString()} 字`,
    `${data.totalLines.toLocaleString()} 行`,
  ];
  if (data.truncated) parts.push("超出显示上限，仅显示前 20 万字");
  meta.textContent = parts.join(" · ");

  setDetailMode("view");
  mask.hidden = false;
  body.scrollTop = 0;
  // 聚焦正文：用户多半想紧接着 Ctrl+A / Ctrl+C 或直接滚动
  body.focus();
  // 每次打开都回到「未选中」状态 —— 上一次的选区可能还残留，
  // 那样按钮文案会显示成「取消全选」，与实际不符。
  window.getSelection()?.removeAllRanges();
  $detail("detail-select").textContent = "全选";

  // 右键「编辑」→ 打开即进入编辑态，省一次点击
  if (startEdit) enterDetailEdit();
  // 以**实际结果**为准：内容超长时 enterDetailEdit 会拒绝并停在查看态，
  // 那种情况不能算「以编辑态打开」，否则取消编辑会把窗口直接关掉。
  detailEnteredInEdit = isDetailEditing();
}

/**
 * 取消编辑：回到「进来时的样子」。
 *
 * 从查看态点「编辑」进来的 → 退回查看态（用户刚才在阅读，退回去是连续的）；
 * 右键「编辑」直接进来的 → 关窗（没有阅读上下文可回，凭空显示一屏查看界面
 * 反而像多走了一步）。
 */
function cancelDetailEdit() {
  if (detailEnteredInEdit) {
    closeDetail();
    return;
  }
  setDetailMode("view");
}

/**
 * 「请求关闭」：查看态下直接关；编辑态下要看是怎么进来的。
 *
 * - 从查看态进入编辑 → **先退回查看态**，第二次才关。编辑缓冲里可能有敲了一半的
 *   内容，直接关等于静默丢弃；多一道确认比丢内容好。
 * - 右键「编辑」直接进来 → 直接关。用户本来就没在看，关掉才是他要的，
 *   此时「先退回查看态」会平白多出一屏他没要的内容。
 */
function requestCloseDetail() {
  if (isDetailEditing() && !detailEnteredInEdit) {
    setDetailMode("view");
    return;
  }
  closeDetail();
}

function closeDetail() {
  const mask = $detail("detail-modal");
  if (mask && !mask.hidden) {
    mask.hidden = true;
    detailItem = null;
    detailOriginal = "";
    detailTruncated = false;
    detailEnteredInEdit = false;
  }
}

function bindDetailModal() {
  const mask = document.getElementById("detail-modal");
  const body = document.getElementById("detail-body");
  const btnSelect = document.getElementById("detail-select");
  if (!mask || !body || !btnSelect) return;

  document.getElementById("detail-close").onclick = requestCloseDetail;

  // 点遮罩关闭（点弹窗本体不关）——这是「查看类」弹窗的通用预期。
  // 编辑态下是否直接关，交给 requestCloseDetail 按「怎么进来的」判断。
  mask.addEventListener("mousedown", (e) => {
    if (e.target === mask) requestCloseDetail();
  });

  document.getElementById("detail-edit").onclick = enterDetailEdit;
  document.getElementById("detail-revert").onclick = cancelDetailEdit;

  document.getElementById("detail-save").onclick = async () => {
    const text = $detail("detail-editor").value;
    try {
      // 保存 = 写剪贴板 + **改过的内容记一条新条目**，原条目原样不动（编辑副本原则）。
      // 历史必须忠实反映「当初复制了什么」，所以不允许原地改原条目；
      // 但编辑后的内容若在历史里找不到就等于白改，因此落成新条目并带「已编辑」徽章。
      const changed = text !== detailOriginal;
      await invoke("set_clipboard_text", { text, changed });
      // 一个字没改就保存 ≡ 复制原文：只写剪贴板，不记历史，避免多出一模一样的一条。
      toast(changed ? "已保存并记入历史" : "已保存");
      closeDetail();
    } catch (err) {
      toast("未保存，请重试");
    }
  };

  // 渲染出来的链接（Markdown / 富文本）用事件委托交给系统浏览器。
  // WebView 内的 <a href> 会被当作应用内导航（点了直接白屏），必须拦下 ——
  // 与关于页更新日志里的链接同一套处理。
  document.getElementById("detail-body")?.addEventListener("click", (e) => {
    const a = e.target.closest("a[data-ext]");
    if (!a) return;
    e.preventDefault();
    e.stopPropagation();
    invoke("open_external", { url: a.dataset.ext });
  });

  // 「复制纯文本」：与右键菜单里的同名项走**同一条命令**（copy_back + plain），
  // 不另写一套读写逻辑 —— 否则格式处理规则会在两处漂移。
  document.getElementById("detail-copy-plain").onclick = async () => {
    if (!detailItem) return;
    try {
      await invoke("copy_back", { id: detailItem.id, plain: true });
      toast("已复制纯文本");
    } catch (e) {
      toast("复制失败，请重试");
    }
  };

  document.getElementById("detail-copy").onclick = async () => {
    if (!detailItem) return;
    const id = detailItem.id;
    try {
      // ⚠️ 走 copy_back：它在 Rust 侧**直接读盘**写剪贴板，不经过前端，
      // 所以即使上面的正文因为超长被截断显示，复制出去的仍是**完整原文**。
      const hint = await invoke("copy_back", { id, plain: false });
      toast(hint || "已复制全文");
      closeDetail();
    } catch (err) {
      toast("复制失败，请重试");
    }
  };

  // 「全选」是**切换**语义：全选后文案变「取消全选」，再点即取消选中。
  //
  // ⚠️ 状态**不靠布尔量硬记**。用户随时会手动拖选、或点正文别处取消选区，
  // 硬记的标记必然与真实选区失配（以为还在「全选」态，其实早变了）。
  // 直接问「当前选区是不是正好等于整个正文」—— O(1) 且永远准确：
  // 正文是单个文本节点，全选时 range 落在 <pre> 自身、起点 0、终点 = 子节点数。
  const isAllSelected = () => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount !== 1 || !body.childNodes.length) return false;
    const r = sel.getRangeAt(0);
    return (
      r.startContainer === body &&
      r.startOffset === 0 &&
      r.endContainer === body &&
      r.endOffset === body.childNodes.length
    );
  };
  const syncSelectLabel = () => {
    btnSelect.textContent = isAllSelected() ? "取消全选" : "全选";
  };

  // ⚠️ 点按钮会移动焦点、从而清掉选区 —— 必须在 mousedown 阶段
  // preventDefault 把它按住。否则「取消全选」会点了没反应：
  // 选区在 click 触发之前就已经被清空了，isAllSelected() 永远读到 false。
  btnSelect.addEventListener("mousedown", (e) => e.preventDefault());
  btnSelect.onclick = () => {
    if (isAllSelected()) {
      window.getSelection().removeAllRanges();
    } else {
      const range = document.createRange();
      range.selectNodeContents(body);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      body.focus();
    }
    syncSelectLabel();
  };

  // 手动拖选 / 点击别处改动选区时，同步按钮文案
  document.addEventListener("selectionchange", () => {
    if (!mask.hidden) syncSelectLabel();
  });
}

function openContextMenu(x, y, item) {
  const pinnedHere = isPinnedIn(item, currentView);
  const viewName = { history: "历史", text: "文本", images: "图片", files: "文件", favorites: "收藏" }[currentView] || currentView;
  // 带同步标记的条目是互通产生的「同步置顶」，它只有有/没有两个状态：取消即整条取消。
  // 文案不能带分类名，否则看起来像只动了当前分类。
  const synced = Array.isArray(item.pinnedViews) && item.pinnedViews.includes(PIN_ALL);
  const pinLabel = synced
    ? settings?.pinGlobal
      ? "取消置顶"
      : "取消同步置顶"
    : (pinnedHere ? "取消置顶" : "置顶") + (settings?.pinGlobal ? "" : `（${viewName}）`);
  // 菜单分组（顺序按「使用频次 + 语义亲疏」排，见分组间的分隔线）：
  //   一、阅读与复制：查看 → 复制 → 编辑
  //       「编辑」是从「复制」派生出来的动作，必须紧挨着「复制」，
  //       中间隔了别的项会让用户以为是另一类操作。
  //   二、状态变更：置顶（改排序）→ 收藏（改归属）
  //   三、危险操作：批量删除 → 删除
  // 文案只留动词：「查看」「编辑」本身就够清楚，加「全文」「全部路径」「并复制」
  // 只是把同一件事说得更长，菜单位宽反而被撑开（2026-10-23 用户要求精简）。
  const entries = [];
  if (item.kind === "text" || item.kind === "files") {
    entries.push({
      label: "查看",
      icon: CTX_ICONS.view,
      act: () => openDetail(item),
    });
  }
  // 「复制」对所有类型都有意义，永远排在阅读项之后、置顶之前。
  // 文案就是「复制」——不带「保留格式」这类前缀：主路径本来就是保留格式，
  // 不需要在菜单里解释一遍（用户 2026-10-26 要求去掉）。
  entries.push({
    label: "复制",
    icon: CTX_ICONS.copy,
    act: () => copyBack(item, false),
  });
  // 「编辑」只给文本条目。
  // 文件条目的内容是**路径清单**，编辑它再写回剪贴板会退化成一段纯文本
  // （文件语义丢失，粘贴出去不再是文件）—— 那不是用户要的。
  if (item.kind === "text") {
    entries.push({
      label: "编辑",
      icon: CTX_ICONS.edit,
      act: () => openDetail(item, { startEdit: true }),
    });
  }
  // 「复制为纯文本」只对带格式的文本条目出现，位置紧跟「编辑」——
  // 它和「复制」是同一件事的两种结果，让它们分处「编辑」两侧是刻意的：
  // 主路径在上、降级路径在下，中间隔着用户最常用的编辑入口。
  const rich = item.kind === "text" && (item.html_path || item.rtf_path);
  if (rich) {
    entries.push({
      label: "复制为纯文本",
      icon: CTX_ICONS.copy,
      act: () => copyBack(item, true),
    });
  }
  entries.push({ sep: true });
  entries.push(
    {
      label: pinLabel,
      icon: CTX_ICONS.pin,
      act: async () => {
        // 新集合由后端按当前模式算好回传，前端不再重复实现一遍置顶规则
        item.pinnedViews = await invoke("toggle_pin", { id: item.id, view: currentView });
        render({ keepScroll: true });
      },
    },
    {
      label: item.favorite ? "取消收藏" : "收藏",
      icon: CTX_ICONS.star,
      act: async () => {
        await invoke("toggle_favorite", { id: item.id });
        item.favorite = !item.favorite;
        render({ keepScroll: true });
      },
    }
  );
  // 危险操作单独成组：低频，但一旦点错代价最大，分组能靠肌肉记忆避开
  entries.push({ sep: true });
  entries.push(
    {
      // 批量删除是个模式：进入后左键改为选中，再点一次同一项即取消选中
      label: selectMode ? "退出批量选中" : "批量删除",
      icon: CTX_ICONS.select,
      act: () => (selectMode ? exitSelectMode() : enterSelectMode()),
    },
    {
      label: "删除",
      icon: CTX_ICONS.trash,
      danger: true,
      act: async () => {
        // 与批量删除同一口径：失败必须有提示。原来没有 try/catch，后端一失败
        // 整段静默中断 —— 用户以为没点上反复点，或以为已删而列表还活着（代码审查 F3）。
        try {
          const action = await askPurgeFiles([item.id]);
          // 取消 = 什么都不做（记录也保留），与批量删除同一口径
          if (action === "abort") return;
          const note = await invoke("delete_item", {
            id: item.id,
            deleteLocalFiles: action === "purge",
          });
          items = items.filter((i) => i.id !== item.id);
          render({ keepScroll: true });
          if (note) toast(note);
        } catch (e) {
          reportFrontend("warn", "delete", "右键删除失败：" + e);
          toast("删除失败，请重试");
        }
      },
    }
  );
  showMenu(x, y, entries);
}

// 点空白处 / 滚动 / Esc → 关闭；非卡片区域右键 → 只关不弹
document.addEventListener("click", closeContextMenu);
document.addEventListener(
  "scroll",
  () => {
    closeContextMenu();
    hideHoverPreview();
  },
  true
);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    // 功能导览是最上层的阻断式遮罩，优先级最高；Esc 等同于「跳过」
    if (!document.getElementById("feature-tour")?.hidden) {
      closeFeatureTour();
      return;
    }
    // 详情弹窗次之：编辑态是否直接关，由 requestCloseDetail 按「怎么进来的」决定
    if (!document.getElementById("detail-modal")?.hidden) {
      requestCloseDetail();
      return;
    }
    closeContextMenu();
    hideHoverPreview();
    exitSelectMode();
  }
});
document.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  closeContextMenu();
});

let toastTimer = null;
/**
 * 缓存迁移进度遮罩。第一次调用时创建，之后只更新数字与条宽。
 *
 * 迁移成功后应用会自行重启，所以没有「完成后隐藏」这一支；失败时由调用方
 * 调 `hideMoveProgress` 收掉。
 */
function showMoveProgress(done, total) {
  let mask = document.getElementById("move-mask");
  if (!mask) {
    mask = document.createElement("div");
    mask.id = "move-mask";
    mask.className = "move-mask";
    mask.innerHTML = `
      <div class="move-box">
        <div class="move-title">正在迁移缓存</div>
        <div class="move-bar"><div class="move-fill"></div></div>
        <div class="move-sub"></div>
      </div>`;
    document.body.appendChild(mask);
  }
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  mask.querySelector(".move-fill").style.width = pct + "%";
  const mb = (n) => (n / 1048576).toFixed(0);
  mask.querySelector(".move-sub").textContent =
    total > 0 ? `${mb(done)} / ${mb(total)} MB` : "准备中…";
}

function hideMoveProgress() {
  document.getElementById("move-mask")?.remove();
}

/**
 * 缓存目录迁移完成后的确认框。
 *
 * 用自绘而不是系统消息框：原生框与轻贴的玻璃界面是两套视觉语言。
 * 后端在等前端这一步（最多 20 秒），点「重启」才真正重启 —— 用户得先知道
 * 「自动重启不会清除任何数据」，否则换目录看起来像一次危险操作。
 */
function showCacheMoved(path) {
  hideMoveProgress();
  const mask = document.createElement("div");
  mask.id = "move-mask";
  mask.className = "move-mask";
  mask.innerHTML = `
    <div class="move-box">
      <div class="move-title">缓存目录已迁移</div>
      <div class="move-path"></div>
      <div class="move-desc">即将自动重启以使用新目录。<br>自动重启不会清除任何数据。</div>
      <div class="move-actions">
        <button class="btn-primary" id="move-restart">重启</button>
      </div>
    </div>`;
  // 路径用 textContent 而不是拼进模板：目录名里可能出现尖括号之类的字符
  mask.querySelector(".move-path").textContent = path;
  document.body.appendChild(mask);
  mask.querySelector("#move-restart").onclick = () => {
    const btn = mask.querySelector("#move-restart");
    btn.textContent = "正在重启…";
    btn.disabled = true;
    invoke("confirm_cache_move").catch(() => {
      btn.textContent = "重启";
      btn.disabled = false;
    });
  };
}

function toast(msg) {
  let el = document.querySelector(".toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 1800);
}

// ---------------------------------------------------------------------------
// 设置页
// ---------------------------------------------------------------------------

// 设置页的分类。原先 10 个配置项 + 缓存块 + 危险按钮平铺成一长条，既杂又
// 容易被 .view 的 overflow:hidden 裁掉（且无法滚动）。改成分页后每页只显示一组，
// 组内仍保持平铺（不折叠）—— 视觉密度下来了，但不会多出「先点开才能改」这一步。
//
// 「记录」与缓存相关项同属「数据」页：记什么（文件复制）→ 留多久（保留天数）→ 存在哪
// （缓存目录）→ 怎么清（清理缓存 / 清空全部），本就是同一条链路，拆成两页反而跳。
const SETTINGS_TABS = [
  { id: "general", label: "常规" },
  { id: "appearance", label: "外观" },
  { id: "data", label: "数据" },
  { id: "about", label: "关于" },
];

function settingsHtml() {
  const s = settings || {};
  // 有新版时「关于」标签本身带一个小红点（侧栏的「设置」红点在 applyUpdateState 里处理）
  const hasUpd = !!updateInfo?.hasUpdate;
  const dotTip = hasUpd ? `有新版本 v${updateInfo.latest}，点击查看` : "";
  const tabBar = `<div class="settings-tabs">${SETTINGS_TABS.map(
    (t) => {
      const dot = t.id === "about" && hasUpd;
      return (
        `<button class="tab${t.id === settingsTab ? " is-active" : ""}` +
        `${dot ? " has-dot" : ""}" data-tab="${t.id}"` +
        `${dot ? ` data-tip="${esc(dotTip)}"` : ""}>${t.label}</button>`
      );
    }
  ).join("")}</div>`;

  // 只渲染当前分类 —— 其余分类的控件这一刻**不在 DOM 里**，所以 bindSettings 里
  // 每一个 querySelector 都必须做存在性保护，否则会 null.onclick / null.onchange 报错。
  let body = "";
  rememberView();
  if (settingsTab === "appearance") body = settingsAppearanceHtml(s);
  else if (settingsTab === "about") body = settingsAboutHtml();
  // "record" 已并入 "data"；带上这个旧值兜底，万一 settingsTab 还是它，
  // 也不会停在已经不存在的分类上。
  else if (settingsTab === "data" || settingsTab === "record")
    body = settingsDataHtml(s);
  else body = settingsGeneralHtml(s);

  return `<div class="settings">
    <h2>设置</h2>
    ${tabBar}
    <div class="settings-body">${body}</div>
  </div>`;
}

// ── 设置页的排版基元 ──────────────────────────────────────────────────────
// 设置页一律「区块（卡片）→ 行 → 标题 + 说明 + 右侧控件」三段式。
// 抽成这三个函数而不是每个模板手写：一页十几行，手写必然出现某行少了 row-text、
// 某个 label 忘了 for、某个子项忘了 is-sub —— 这类不一致正是上一版看起来"乱"的原因。
//
// `sub = true` 表示这一项从属于上一项（缩进 + 左侧竖线），取代原来用全角空格
// 「　└ 」伪装层级的写法。
function rowText(title, desc, id) {
  const t = id
    ? `<label class="row-title" for="${id}">${title}</label>`
    : `<span class="row-title">${title}</span>`;
  return `<div class="row-text">${t}${desc ? `<div class="row-desc">${desc}</div>` : ""}</div>`;
}

function rowCheck(id, title, desc, checked, sub = false) {
  return `<div class="row${sub ? " is-sub" : ""}">${rowText(title, desc, id)}<div class="row-ctrl"><input type="checkbox" id="${id}" ${checked ? "checked" : ""} /></div></div>`;
}

/// 右侧是自定义控件（分段控件 / 按钮 / 数字框 / 滑块）的行
function rowCtl(title, desc, ctl, sub = false, id) {
  return `<div class="row${sub ? " is-sub" : ""}">${rowText(title, desc, id)}<div class="row-ctrl">${ctl}</div></div>`;
}

function block(title, inner, opts = {}) {
  const cls = ["block", opts.danger ? "is-danger" : ""].filter(Boolean).join(" ");
  return `<section class="${cls}">${title ? `<h3 class="block-h">${title}</h3>` : ""}${inner}</section>`;
}

/// 绑定一组「开关 + 快捷键录制」控件。
///
/// 录制期间必须临时注销全局热键（`hotkey_suspend`）：注册过的组合会被系统**先**
/// 截走，WebView 根本收不到 keydown，用户永远录不进「与当前相同」的组合。
function bindHotkeyRow(view, opts) {
  const enabled = view.querySelector("#" + opts.enabledId);
  const btn = view.querySelector("#" + opts.btnId);
  if (!enabled || !btn) return;

  let recording = false;
  const label = () => comboLabel(opts.get() || opts.fallback);

  const endRecording = async () => {
    if (!recording) return;
    recording = false;
    btn.classList.remove("is-recording");
    btn.textContent = label();
    try {
      await invoke("hotkey_resume");
    } catch {
      /* 恢复失败体现在「按了没反应」，日志里已有记录，这里没地方提示 */
    }
  };

  enabled.onchange = async () => {
    try {
      await invoke(opts.cmd, { combo: opts.get() || opts.fallback, enabled: enabled.checked });
      settings = await invoke("get_settings");
      btn.disabled = !enabled.checked;
      toast(`${enabled.closest(".row")?.querySelector(".row-title")?.textContent?.trim() || "快捷键"}${
        enabled.checked ? "已开启" : "已关闭"
      }`);
    } catch (e) {
      toast("快捷键未保存，请重试");
      enabled.checked = !enabled.checked;
    }
  };

  btn.onclick = async () => {
    if (recording) return;
    recording = true;
    btn.classList.add("is-recording");
    btn.textContent = "按下组合键…";
    btn.focus();
    try {
      await invoke("hotkey_suspend");
    } catch (e) {
      toast("无法准备录制，请重试");
    }
  };
  // 点到别处 = 放弃录制
  btn.onblur = () => void endRecording();

  btn.onkeydown = async (e) => {
    if (!recording) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      void endRecording();
      return;
    }
    // 只按住修饰键：先显示出来，等主键落下
    if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) {
      const pre = [];
      if (e.ctrlKey) pre.push("Ctrl");
      if (e.altKey) pre.push("Alt");
      if (e.shiftKey) pre.push("Shift");
      if (e.metaKey) pre.push("Win");
      btn.textContent = pre.length ? pre.join(" + ") + " + …" : "按下组合键…";
      return;
    }
    const parsed = comboFromEvent(e);
    if (!parsed) {
      toast("这个键暂不支持，请用字母、数字、F1–F12、空格或 `");
      return;
    }
    if (parsed.mods.length === 0) {
      toast("至少需要一个修饰键（Ctrl / Alt / Shift / Win）");
      return;
    }
    const combo = parsed.combo;
    recording = false;
    btn.classList.remove("is-recording");
    btn.textContent = comboLabel(combo);
    try {
      await invoke(opts.cmd, { combo, enabled: true });
      settings = await invoke("get_settings");
      toast("快捷键已改为 " + comboLabel(combo));
    } catch (err) {
      // 后端已回滚并重注册旧组合，这里只把界面拉回去
      toast("该组合已被占用，请换一个");
      btn.textContent = label();
    }
  };
}

/// 面板关闭键的录制。
///
/// 与 `bindHotkeyRow` 分开，因为两者差别在两处：那个绑定的是**全局热键**（要注册、
/// 会因被占用而失败、录制前要暂停注册），这个只存一个字符串，按键由面板页面自己比对；
/// 录制规则也不同 —— 这里允许裸绑 Esc / F5 / Home，字符键仍要求带修饰键。
function bindPanelCloseKey(view) {
  const btn = view.querySelector("#set-panel-close");
  if (!btn) return;

  let recording = false;
  const stop = () => {
    recording = false;
    btn.classList.remove("is-recording");
    btn.textContent = comboLabel(settings?.panelCloseKey || "esc");
  };

  btn.onclick = () => {
    if (recording) return;
    recording = true;
    btn.classList.add("is-recording");
    btn.textContent = "按下要用的键…";
    btn.focus();
  };
  // 点到别处 = 放弃录制
  btn.onblur = () => recording && stop();

  btn.onkeydown = async (e) => {
    if (!recording) return;
    e.preventDefault();
    e.stopPropagation();
    // 录制里 Esc 一律是「取消」：它本来就是默认关闭键，想用它不必重录
    if (e.key === "Escape") {
      stop();
      return;
    }
    // 只按住修饰键：先显示出来，等主键落下
    if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) {
      const pre = [];
      if (e.ctrlKey) pre.push("Ctrl");
      if (e.altKey) pre.push("Alt");
      if (e.shiftKey) pre.push("Shift");
      if (e.metaKey) pre.push("Win");
      btn.textContent = pre.length
        ? pre.join(" + ") + " + …"
        : "按下要用的键…";
      return;
    }
    const parsed = comboFromEvent(e, { extended: true });
    if (!parsed) {
      toast("这个键不支持，请用 Esc / Tab / F1–F12 / Home 等，或带修饰键的组合");
      return;
    }
    const bad = checkPanelCloseKey(parsed.combo, {
      callUpHotkey: settings?.hotkey || "",
    });
    if (bad) {
      toast(bad);
      return;
    }
    try {
      await invoke("set_panel_close_key", { combo: parsed.combo });
      settings = await invoke("get_settings");
      stop();
      toast("关闭键已改为 " + comboLabel(parsed.combo));
    } catch (err) {
      toast("未保存，请重试");
      stop();
    }
  };
}

function settingsGeneralHtml(s) {
  return [
    block(
      "启动",
      // 说明行不是必需的：标题已经说清的事（如「开机后自动运行」之于「开机自启」）
      // 只增加噪声，一律留空。只有标题看不出来、或含副作用/推荐值时才写。
      rowCheck("set-autostart", "开机自启", "", s.autoStart) +
        rowCheck(
          "set-tray",
          "关闭时收进托盘",
          "",
          s.trayOnClose
        ) +
        rowCheck(
          "set-release-idle",
          "后台释放",
          "",
          (s.releaseIdleSecs || 0) > 0
        ) +
        rowCtl(
          "释放等待",
          "收起后多久释放界面",
          `<div class="seg" id="set-release-secs">
            <button type="button" data-secs="1" ${
              s.releaseIdleSecs === 1 ? 'class="on"' : ""
            }>立即</button>
            <button type="button" data-secs="30" ${
              s.releaseIdleSecs === 30 ? 'class="on"' : ""
            }>30 秒</button>
            <button type="button" data-secs="300" ${
              s.releaseIdleSecs === 300 ? 'class="on"' : ""
            }>5 分钟</button>
          </div>`,
          true,
          "set-release-secs"
        )
    ),
    block(
      "快捷操作",
      // 两个热键共用一套「开关 + 录制」控件，绑定逻辑也只写一份（见 bindHotkeyRow）。
      rowCheck(
        "set-hotkey-enabled",
        "快捷面板",
        "按下快捷键后列出最近内容面板；在输入状态时点击条目或按回车，直接粘贴到输入框，焦点不在输入框时则复制到剪贴板",
        s.hotkeyEnabled
      ) +
        rowCtl(
          "快捷键",
          "点击后按下想要的组合（至少含一个修饰键）；按 Esc 取消",
          `<button type="button" class="btn-ghost hotkey-btn" id="set-hotkey"${
            s.hotkeyEnabled ? "" : " disabled"
          }>${comboLabel(s.hotkey || "ctrl+alt+v")}</button>`,
          true,
          "set-hotkey"
        ) +
        // 从属项：它调的正是上一行那个面板的失焦行为，所以缩进一级
        rowCheck(
          "set-panel-stay",
          "失焦不收起",
          "默认点别处即收起；打开后可先去别的窗口看一眼再回来选。Esc 或再按一次快捷键收起",
          s.panelStayOnBlur,
          true
        ) +
        // 再深一层：选中一条之后的行为。它依赖上面的「失焦不收起」——
        // 粘贴会把焦点还给原窗口，失焦即收起时面板留不住，开关等于无效。
        rowCheck(
          "set-panel-keep",
          "点选后保持打开",
          "粘进输入框后不收起，可以接着选下一条；需先打开上面的「失焦不收起」",
          s.panelKeepAfterCopy,
          true
        ) +
        rowCtl(
          "关闭键",
          "面板里按这个键收起。Esc 始终可用；字母、数字需带修饰键",
          `<button type="button" class="btn-ghost hotkey-btn" id="set-panel-close">${comboLabel(
            s.panelCloseKey || "esc"
          )}</button>`,
          true,
          "set-panel-close"
        ) +
        rowCheck(
          "set-shot-hotkey-enabled",
          "截图",
          "按下后框选屏幕区域，截完自动记进轻贴（默认 Alt + Q）",
          s.screenshotHotkeyEnabled
        ) +
        rowCtl(
          "截图快捷键",
          "点击后按下想要的组合（至少含一个修饰键）；按 Esc 取消",
          `<button type="button" class="btn-ghost hotkey-btn" id="set-shot-hotkey"${
            s.screenshotHotkeyEnabled ? "" : " disabled"
          }>${comboLabel(s.screenshotHotkey || "alt+q")}</button>`,
          true,
          "set-shot-hotkey"
        ) +
        rowCtl(
          "截图方式",
          "系统：使用 Windows 自带截图；内置：使用轻贴截图",
          `<div class="seg" id="set-shot-mode">
            <button type="button" data-mode="builtin" ${
              s.screenshotMode === "builtin" ? 'class="on"' : ""
            }>内置</button>
            <button type="button" data-mode="system" ${
              (s.screenshotMode || "system") === "system" ? 'class="on"' : ""
            }>系统</button>
          </div>`,
          true,
          "set-shot-mode"
        ) +
        rowCtl(
          "截图格式",
          "仅影响截图；PNG 体积与速度更均衡",
          `<div class="seg" id="set-shot-format">
            <button type="button" data-fmt="bmp" ${
              (s.shotFormat || "bmp") === "bmp" ? 'class="on"' : ""
            }>BMP</button>
            <button type="button" data-fmt="png" ${
              s.shotFormat === "png" ? 'class="on"' : ""
            }>PNG</button>
            <button type="button" data-fmt="jpg" ${
              s.shotFormat === "jpg" ? 'class="on"' : ""
            }>JPG</button>
          </div>`,
          true,
          "set-shot-format"
        ) +
        // 只对系统截图有意义：内置覆盖层本来就能右键取消
        rowCheck(
          "set-shot-rclick",
          "截图时右键取消",
          "在系统截图上点右键即取消（等同 Esc）；内置截图本身已支持",
          s.screenshotRightClickCancel,
          true
        )
    ),
    block(
      "置顶",
      rowCheck(
        "set-pin-global",
        "置顶互通",
        "任一分类置顶或取消，其它分类同步；关闭后各分类独立记录",
        s.pinGlobal
      ) +
        rowCheck(
          "set-pin-cancel",
          "关闭互通时取消同步置顶",
          "勾选则关掉互通时连同它产生的同步置顶一起取消；不勾选则永久保留",
          s.pinCancelOnDisable,
          true
        )
    ),
    block(
      "帮助",
      rowCtl(
        "功能导览",
        "",
        `<button class="btn-ghost" id="replay-tour">重新查看</button>`
      )
    ),
  ].join("");
}

function settingsAppearanceHtml(s) {
  // 滑条首帧显示的必须是**当前实际生效**的那个值：深色接管期间它是深色值，
  // 否则显示日常值 —— 用户会以为「开了加浓却没生效」。
  // 与拖动、切主题共用同一个判定（`effectiveAlpha`），不再各拼一份。
  const shownAlpha = effectiveAlpha(s);
  return [
    block(
      "主题",
      rowCtl(
        "深浅模式",
        "",
        `<div class="seg" id="set-theme">
          <button type="button" data-theme="light" ${s.themeMode === "light" ? 'class="on"' : ""}>浅色</button>
          <button type="button" data-theme="dark" ${s.themeMode === "dark" ? 'class="on"' : ""}>深色</button>
          <button type="button" data-theme="system" ${(s.themeMode || "system") === "system" ? 'class="on"' : ""}>系统</button>
        </div>`
      )
    ),
    block(
      "窗口",
      rowCtl(
        "材质浓度",
        "",
        `<input type="range" id="set-material" min="1" max="100" value="${shownAlpha}" /><span class="hint" id="material-val">${shownAlpha}%</span>`
      ) +
        rowCheck(
          "set-round",
          "高级材质",
          // 原名「圆角模式」有歧义：Win11 上直角模式窗口也是圆角的（系统给的），
          // 用户会以为关掉会变直角。它实际控制的是**用不用系统背景模糊**。
          "开启后使用系统毛玻璃，并叠加一层自研增强（更浓的模糊与色彩）。关闭则用不透明底色，更省电、文字更稳",
          s.roundMode
        ) +
        rowCheck(
          "set-auto-dark-alpha",
          "深色自动加浓",
          "高级材质下切至深色模式浓度自动升至 80%，支持手动调整；切回浅色模式自动恢复。推荐：浅色 35%，深色 80%",
          s.autoAlphaDark
        ) +
        rowCheck(
          "set-card-glass",
          "卡片与侧栏同色",
          "开启后列表卡片与侧栏共用一层底色，更通透、材质更连贯；关闭则用更实的白色卡片，条目之间更好区分",
          s.cardGlass !== false
        )
    ),
    block(
      "显示",
      rowCheck(
        "set-ignore-dpi",
        "不跟随系统缩放",
        "界面固定按 100% 显示。Windows 调整缩放后窗口与布局不再跟着变（含托盘菜单）；关掉则恢复跟随",
        s.ignoreDpiScale
      ) +
        rowCheck(
          "set-keep-scroll",
          "保留滚动位置",
          "",
          s.keepScroll === true
        )
    ),
  ].join("");
}

// 「保留 N 天 / 永久保存」的展示文案。0 在语义上是「永久保留」，
// 直接拼数字会得到「仅保留近 0 天内容」这种像 bug 的文案。
function retentionLabel(days) {
  const n = days ?? 3;
  return n === 0 ? "永久保存" : `仅保留近 ${n} 天内容`;
}

// 数据页按同一条链路排：记什么 → 留多久 → 存在哪 → 怎么清 → 删条目的连带动作。
// 最后「危险操作」单独成块并用红色标题隔离 —— 清空全部历史与「文件复制」这种
// 普通开关并列时，视觉上完全分不出哪一个是不可撤销的。
function settingsDataHtml(s) {
  return [
    block(
      "记录",
      rowCheck(
        "set-file-copy",
        "文件复制",
        "",
        s.fileCopy
      ) +
        // 相同内容怎么处理：默认 60 秒内合并并置顶（Windows 剪贴板 / Ditto 的语义）。
        // 只比较内容完全相同的条目，不同内容不受影响。
        rowCtl(
          "相同内容去重",
          "",
          `<div class="seg" id="set-dedup-mode">
            <button type="button" data-mode="window" ${(s.dedupMode || "window") === "window" ? 'class="on"' : ""}>60 秒内</button>
            <button type="button" data-mode="always" ${s.dedupMode === "always" ? 'class="on"' : ""}>不限时间</button>
            <button type="button" data-mode="off" ${s.dedupMode === "off" ? 'class="on"' : ""}>关闭</button>
          </div>`,
          false,
          "set-dedup-mode"
        ) +
        rowCtl(
          "保留天数",
          "到期自动清理，<b>默认 3 天</b>；填 0 表示永久保存。<b>置顶与收藏默认豁免</b>，见下方选项",
          `<input type="number" id="set-retention" min="0" value="${s.retentionDays ?? 3}" /><span class="hint">0 = 永久保存</span>`,
          false,
          "set-retention"
        ) +
        // 置顶/收藏默认豁免到期清理：用户把它们标成「要留着」，到期自动删掉
        // 等于违背这个意图。要连它们一起清，必须在这里显式勾选。
        rowCheck(
          "set-prune-pinned",
          "到期清理置顶/收藏",
          "不勾选（默认）则置顶与收藏<b>不会</b>因到期被删；勾选后到期一并清理（不可恢复）",
          s.pruneIncludePinned,
          true
        )
    ),
    block(
      "存储位置",
      `<div class="cache-box">
        <div class="cache-title">缓存目录 <span class="hint">${retentionLabel(s.retentionDays)}</span></div>
        <div class="cache-path" id="cache-path">${s.cacheDir || "加载中…"}</div>
        <div class="cache-stats" id="cache-stats"></div>
        <div class="btn-row">
          <button class="btn-ghost" id="btn-pick-dir">更改目录</button>
          <button class="btn-ghost" id="btn-open-dir">打开目录</button>
          <button class="btn-ghost" id="btn-open-log">日志目录</button>
        </div>
        <div class="cache-log-hint">日志不会被自动清理，只能手动删除。</div>
      </div>` +
        rowCheck(
          "set-images-split",
          "图片分类存放",
          "截图与其它图片分文件夹存放",
          s.imagesSplitDirs
        )
    ),
    block(
      "清理",
      rowCheck(
        "set-clean",
        "关闭时清理缓存",
        "退出时清理缓存与历史（默认保留置顶/收藏）",
        s.cleanOnClose
      ) +
        rowCheck(
          "set-clean-pinned",
          "同时清理置顶/收藏",
          "不勾选则置顶/收藏不受清理影响",
          s.cleanIncludePinned,
          true
        ) +
        rowCheck(
          "set-clean-confirm",
          "退出前弹窗提醒",
          "退出前先确认一次",
          s.cleanConfirmExit,
          true
        )
    ),
    block(
      "删除文件条目",
      rowCheck(
        "set-delete-files",
        "同时处理本地文件",
        "开启后删除记录时，一并把本地文件移入回收站（每次都会确认）",
        s.deleteFilesWithItem
      ) +
        rowCtl(
          "处理方式",
          "回收站可还原；永久删除不可恢复",
          `<div class="seg" id="set-delete-mode" ${s.deleteFilesWithItem ? "" : "data-disabled"}>
            <button type="button" data-perm="0" ${s.deleteFilesPermanent ? "" : 'class="on"'}>移入回收站</button>
            <button type="button" data-perm="1" ${s.deleteFilesPermanent ? 'class="on"' : ""}>永久删除</button>
          </div>`,
          true
        )
    ),
    block(
      "危险操作",
      `<div class="row"><div class="row-text"><span class="row-title">删除条目</span>
         <div class="row-desc">无法撤销</div></div>
         <div class="row-ctrl">
           <button class="btn-ghost" id="clear-missing">清空已失效</button>
           <button class="btn-danger" id="clear-all">清空全部历史</button>
         </div></div>`,
      { danger: true }
    ),
  ].join("");
}

// ── 关于页 ────────────────────────────────────────────────────────────────
// 版本 / 检查更新 / 运行环境自检 / 快捷入口。
// 材质在不同 Windows 版本上表现不一致，所以把「系统 build + 实际生效档位」直接
// 摆在页面上——出问题时一眼能看到，不用再去翻日志找 [effects] 那几行。
const TIER_LABEL = {
  "system-backdrop": "系统材质（Mica / SystemBackdrop）",
  mica: "Mica",
  acrylic: "亚克力（Acrylic）",
  solid: "纯色（Solid，材质不可用时的兜底）",
};

// 关于页会渲染缓存目录、Release 更新说明等外部文本，统一转义后再插 innerHTML。
// 转义统一走 formats.js（渲染模块自己也要用同一份，不能各写一遍）
const esc = escFmt;

// ── 极简 Markdown 渲染 ──────────────────────────────────────────────────
// Release 说明是 Markdown，纯文本显示会满屏 ** 和 -。不引第三方库（项目取向是
// 依赖极少，且 CSP 禁了外部 CDN），只支持写 Release 时实际会用到的语法：
// 标题、列表、粗体、行内代码、链接、代码块。
//
// 安全前提：先整体 esc 再做标签替换，所以任何标签/属性都不可能从输入注入；
// 链接额外只放行 http(s)，挡掉 javascript: 之类。
function mdInline(t) {
  return (
    t
      // 行内代码优先，内容不再做后续替换，避免代码里的 * _ 被误当强调
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, text, url) => {
        const u = esc(url);
        // 只允许 http/https，其余降级成纯文本
        return /^https?:\/\//i.test(url)
          ? `<a href="${u}" data-ext="${u}">${text}</a>`
          : text;
      })
  );
}

function md(src) {
  const lines = String(src ?? "").replace(/\r\n?/g, "\n").split("\n");
  let out = "";
  let list = null; // 当前是否在列表中
  let inCode = false;
  let codeBuf = [];

  const closeList = () => {
    if (list) {
      out += `</${list}>`;
      list = null;
    }
  };

  for (const raw of lines) {
    // 围栏代码块：原样输出，不做任何行内解析
    if (/^\s*```/.test(raw)) {
      if (inCode) {
        out += `<pre><code>${esc(codeBuf.join("\n"))}</code></pre>`;
        codeBuf = [];
        inCode = false;
      } else {
        closeList();
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(raw);
      continue;
    }

    const line = esc(raw);
    if (!line.trim()) {
      closeList();
      continue;
    }

    // 标题：### / ## / #
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      closeList();
      const lv = Math.min(h[1].length + 2, 5); // h1 当 h3 用，避免抢页面标题层级
      out += `<h${lv}>${mdInline(h[2])}</h${lv}>`;
      continue;
    }

    // 列表项：- / * / + / 数字.
    const li = /^(\s*)(?:[-*+]|\d+\.)\s+(.*)$/.exec(line);
    if (li) {
      const want = "ul";
      if (list !== want) {
        closeList();
        out += `<${want}>`;
        list = want;
      }
      out += `<li>${mdInline(li[2])}</li>`;
      continue;
    }

    closeList();
    out += `<p>${mdInline(line)}</p>`;
  }

  // 未闭合的围栏代码块：补上，避免内容丢失
  if (inCode) out += `<pre><code>${esc(codeBuf.join("\n"))}</code></pre>`;
  closeList();
  return out;
}

function settingsAboutHtml() {
  return `
    <div class="about-hero">
      <div class="about-hero-l">
        <div class="about-name">轻贴</div>
        <p class="about-slogan">安静常驻托盘的剪贴板历史 · 只存本机，无账号、不上传</p>
      </div>
      <div class="about-hero-r">
        <div class="about-badge">
          <div class="about-badge-l">当前版本</div>
          <div class="about-badge-v" id="about-ver">读取中…</div>
        </div>
        <div class="about-state" id="about-update">尚未检查更新</div>
        <div class="about-actions">
          <button class="btn-ghost" id="btn-check-update">${updateBtnLabel()}</button>
          <button class="btn-ghost" id="btn-repo">项目主页</button>
          <button class="btn-ghost" id="btn-feedback">问题反馈</button>
          <button class="btn-ghost" id="btn-diag" data-tip="复制版本、系统、材质、数据目录等排查信息">复制诊断信息</button>
        </div>
      </div>
    </div>

    <!-- 隐私承诺集中在一条：这软件的核心卖点就是「只在你自己的机器上」，
         但原来的关于页一个字都没讲，用户只能靠 README 猜。 -->
    <div class="about-privacy">
      <span class="about-privacy-i">只存本机</span>
      <span class="about-privacy-i">Windows 账户级加密</span>
      <span class="about-privacy-i">无账号 · 不上传</span>
      <span class="about-privacy-i">剪贴板正文不进日志</span>
    </div>

    <div class="about-facts">
      <div class="about-fact">
        <span class="about-fact-k">系统</span>
        <span class="about-fact-v" id="ab-os">—</span>
      </div>
      <div class="about-fact">
        <span class="about-fact-k">材质档位</span>
        <span class="about-fact-v" id="ab-tier">—</span>
      </div>
      <div class="about-fact">
        <span class="about-fact-k">高级材质</span>
        <span class="about-fact-v" id="ab-round">—</span>
      </div>
      <div class="about-fact">
        <span class="about-fact-k">开机自启</span>
        <span class="about-fact-v" id="ab-auto">—</span>
      </div>
      <div class="about-fact">
        <span class="about-fact-k">内存占用</span>
        <span class="about-fact-v" id="ab-mem">—</span>
      </div>
      <div class="about-fact">
        <span class="about-fact-k">许可</span>
        <span class="about-fact-v">MIT 开源许可</span>
      </div>
      <div class="about-fact">
        <span class="about-fact-k">缓存目录</span>
        <span class="about-fact-v about-path" id="ab-dir">—</span>
      </div>
    </div>

    <div class="about-log">
      <div class="about-log-h">
        <h3 class="about-log-t" id="about-log-t">更新日志</h3>
        <span class="about-log-v" id="about-log-v"></span>
      </div>
      <div id="about-notes" class="about-notes">正在读取…</div>
    </div>`;
}

function setTxt(id, v) {
  const el = document.getElementById(id);
  if (el) el.textContent = v;
}

// 渲染更新日志：标题带上版本号，让「常驻的是哪一版」一眼可辨。
// 拉不到（离线/私有库）时给一句人话，不留空白。
function renderNotes(tag, notes) {
  const box = document.getElementById("about-notes");
  const vt = document.getElementById("about-log-v");
  if (vt) vt.textContent = tag ? "v" + tag : "";
  if (!box) return;
  if (!notes) {
    box.className = "about-notes is-empty";
    box.textContent = "暂无版本说明。";
    return;
  }
  box.className = "about-notes";
  box.innerHTML = md(notes);
}

// 关于页的更新区域只做「渲染」，不发请求 —— 数据来自 updateInfo（启动自检的缓存
// 或用户手动检查的结果）。这样进关于页不会联网、不会卡，也不会再闪黑窗口。
/**
 * 主按钮文案：区分三种情况。
 *
 * 「已下好待装」和「有新版本待下」是完成同一次更新的两步，所以共用主按钮；
 * 而「已是最新」时主按钮回归「检查更新」—— 不能因为本地躺着一份安装包
 * 就把主按钮占死，那样用户既没法复查更新，看着也很莫名。
 */
/// 主按钮文案三态，与下方点击分发一一对应（顺序也必须一致）：
///   1. 本地已有下载好的安装包（上次取消过安装）→「立即安装」
///   2. 有新版但没下载                          →「下载最新版」
///   3. 其余（已是最新 / 未检查）                →「检查更新」
/// 「重新安装」不再抢占主按钮：装成功后 prune_stale_installers 会清掉
/// 本地包，按钮自动回到「检查更新」，不会挡住检查更新的入口。
function updateBtnLabel() {
  if (updateInfo?.downloadedPath) return "立即安装";
  if (updateInfo?.hasUpdate) return "下载最新版";
  return "检查更新";
}

function renderUpdatePanels() {
  const info = updateInfo;
  const cur = info?.displayCurrent || info?.current || "";
  const has = !!info?.hasUpdate;

  const btn = document.getElementById("btn-check-update");
  if (btn) {
    if (dlState.running) {
      setDownloadUi(dlState.percent);
    } else {
      btn.classList.remove("is-downloading");
      btn.disabled = false;
      btn.textContent = updateBtnLabel();
    }
  }

  const tip = document.getElementById("about-update");
  if (!tip) return;

  if (dlState.running) {
    tip.className = "about-state is-new";
    tip.textContent = `正在下载 v${info?.latest || ""}…`;
  } else if (dlState.error) {
    tip.className = "about-state is-err";
    tip.textContent = "下载失败，请检查网络";
  } else if (has && info?.downloadedPath) {
    // 已就绪：包装好了但不自动装。提前说清「安装时会退出」，让用户自己决定何时点。
    tip.className = "about-state is-new";
    tip.innerHTML = `新版本 <b>v${esc(info.latest)}</b> 已下载，安装时轻贴会退出`;
  } else if (has) {
    tip.className = "about-state is-new";
    tip.innerHTML = `发现新版本 <b>v${esc(info.latest)}</b>，当前 v${esc(cur)}`;
  } else if (info?.latest) {
    tip.className = "about-state is-ok";
    // 不带版本号：上方大字已经显示了当前版本，这里再写一遍是重复。
    tip.textContent = "已是最新版本";
  } else {
    tip.className = "about-state";
    tip.textContent = "尚未检查更新";
  }

  // 更新日志：标题带版本号，所以「这条说明属于哪一版」一眼可辨。
  //   有新版        → 显示新版本的说明（这才是你要不要升级的依据）；
  //   没有新版但远端正文就是本版 → 显示它。**它与发布页同源**，所以应用内和网页
  //                    看到的是同一份用户向日志，用户不必跳出去看；
  //   远端对不上本版（beta 等还没发 Release 的版本）→ 用随包内置的说明；
  //   两者都没有     → 回退到远端最近一个版本的说明。
  if (has) {
    renderNotes(info.latest, info.notes);
  } else if (info?.notes && info.latest && info.latest === info.current) {
    // 版本号必须**完全一致**才采用：`latest` 是纯版本号，预发布版不等于 `current`，
    // 那时落到下面的 localNotes 分支，仍能看到自己这版的说明，不会显示上一版的。
    //
    // 优先级放在 localNotes 之前是有意的：localNotes 读的是随包的 CHANGELOG，
    // 那是写给人维护者看的详细记录；发布正文才是面向用户的版本。两者都全量，
    // 但只有后者不会出现内部措辞。离线或首次启动（没有缓存）仍走 localNotes。
    renderNotes(cur, info.notes);
  } else if (info?.localNotes) {
    // 跨版本升级：标题显示区间（`v2.3.0 → v2.4.1`），一眼看出这次跨了几版。
    // 没有起点时（老配置里没这个字段）后端会退化为「最近几节」，
    // 标题相应写成 `v2.4.1 及之前 3 个版本`，免得只写一个版本号却列了好几节。
    const from = info.localNotesFrom;
    const to = info.localTag || cur;
    const count = info.localNotesCount || 1;
    let tag = to;
    if (from && from !== to) tag = `${from} → ${to}`;
    else if (count > 1) tag = `${to} 及之前 ${count - 1} 个版本`;
    renderNotes(tag, info.localNotes);
  } else {
    renderNotes(info?.latest || "", info?.notes || "");
  }
}

/**
 * 下载进度画进按钮：底色是从左向右推进的进度条。
 *
 * 进度值走 CSS 变量 `--p`，填充层与「已填充部分的文字」共用同一条裁剪线，
 * 所以两者永远同步；按钮还有一层固定的空轨底色，否则根本看不出填充从哪儿开始。
 */
function setDownloadUi(percent) {
  const btn = document.getElementById("btn-check-update");
  if (!btn) return;
  const p = Math.min(100, Math.max(0, Math.round(Number(percent) || 0)));
  if (!btn.classList.contains("is-downloading")) {
    btn.classList.add("is-downloading");
    btn.disabled = true;
    btn.innerHTML =
      `<span class="dl-fill" aria-hidden="true"></span>` +
      `<span class="dl-label dl-label-off" aria-hidden="true"></span>` +
      `<span class="dl-label dl-label-on" aria-hidden="true"></span>`;
  }
  setDownloadLabel(`正在下载 ${p}%`);
  btn.style.setProperty("--p", `${p}%`);
}

/** 进度按钮的两层文字必须同内容（一层在空轨上、一层在填充上），一起改。 */
function setDownloadLabel(text) {
  const btn = document.getElementById("btn-check-update");
  if (!btn) return;
  btn.querySelectorAll(".dl-label").forEach((el) => (el.textContent = text));
  // 两层文字都是装饰性的（aria-hidden），可读文本由按钮自己的 aria-label 承担
  btn.setAttribute("aria-label", text);
}

/** 下载完成后的那一步：进度条填满，文字换成结果（如「正在启动安装程序…」）。 */
function setDownloadDone(text) {
  const btn = document.getElementById("btn-check-update");
  if (!btn) return;
  if (!btn.classList.contains("is-downloading")) setDownloadUi(100);
  btn.style.setProperty("--p", "100%");
  setDownloadLabel(text);
}

/// 下载态按钮只有 142px 宽且 `overflow:hidden`，白字层 `white-space:nowrap`。
/// 超过约 10 个中文字就会两端被裁 —— 原「下载完成，正在启动安装程序…」实测
/// 只剩中间那段。现在只在用户主动点「立即安装」时短暂显示这句。
const INSTALL_START_LABEL = "正在启动安装…";

/**
 * 从后端重读一次更新状态。`update_state` 只读本地缓存、不联网。
 *
 * **安装失败后必须调**：`updateInfo.downloadedPath` 是前端缓存，而后端每次
 * 生成 payload 时会用 `p.is_file()` 重算「本地包是否还在」。用户手动删掉安装包
 * 后再点「立即安装」会失败，此时若不刷新，前端仍以为包在，按钮停在「立即安装」——
 * 提示让用户「重新下载」，界面上却没有这个按钮。
 */
async function refreshUpdateState() {
  try {
    updateInfo = await invoke("update_state");
  } catch (_) {
    // 拿不到后端状态时也要把按钮改对，不能留着一个点不动的「立即安装」
    if (updateInfo) updateInfo = { ...updateInfo, downloadedPath: "" };
  }
}

/** 点「下载最新版」：Rust 下到缓存目录 update/，完成后自动拉起安装器并退出本进程。 */
async function startDownload() {
  if (dlState.running) return;
  dlState = { running: true, percent: 0, error: "" };
  renderUpdatePanels();
  try {
    await invoke("download_update");
    // **下载完成不等于立刻安装**。旧实现下载一结束就 runas 拉起安装器，
    // 用户还没决定就被弹 UAC；点「否」还会被归到 dlState.error，报成
    // 「下载失败，请检查网络」。大厂做法是进入「已就绪」，由用户点「立即安装」。
    await refreshUpdateState();
    dlState = { running: false, percent: 0, error: "" };
    renderUpdatePanels();
    toast("下载完成，点「立即安装」开始更新");
  } catch (e) {
    dlState = { running: false, percent: 0, error: String(e) };
    await refreshUpdateState();
    renderUpdatePanels();
    toast("下载失败，请检查网络");
  }
}

/**
 * 「重新安装」：安装包已在本地（上次下载完成后用户取消了安装），
 * 直接拉起，不再下载。装完 update_state 里的 downloadedPath 自然消失。
 */
async function installDownloaded() {
  const path = updateInfo?.downloadedPath;
  if (!path) return;
  toast("安装时轻贴会退出，取消安装后重新打开即可");
  setDownloadDone(INSTALL_START_LABEL);
  try {
    const r = await invoke("install_downloaded", { path });
    if (r?.launched) {
      // 后端确认安装器已启动（UAC 已通过）后才退出自己，前端无需再做任何事
      toast("正在安装，轻贴即将退出");
      return;
    }
    // 用户在 UAC 点「否」：不是错误、不是下载失败，**包还在、按钮保持可重试**
    toast(r?.cancelled ? "已取消安装，可点「立即安装」重试" : "安装程序未启动，请重试");
  } catch (e) {
    // 包被删 / 校验失败：重读状态，按钮回到可下载或可安装
    toast("无法启动安装，请重新下载");
  }
  await refreshUpdateState();
  renderUpdatePanels();
}

async function loadAbout() {
  try {
    const a = await invoke("about_info");
    setTxt("about-ver", "v" + a.version);
    // 系统版本：产品名 + marketing version(26H2) + build(26300)，全部来自注册表。
    // 缺哪段就省哪段，不显示「未知/undefined」这类脏字。
    const parts = [];
    if (a.osName) parts.push(a.osName);
    if (a.osDisplay) parts.push(a.osDisplay);
    if (a.osBuildRaw) parts.push("build " + a.osBuildRaw);
    setTxt("ab-os", parts.length ? parts.join(" · ") : "Windows");
    setTxt("ab-tier", TIER_LABEL[a.tier] || a.tier);
    setTxt("ab-round", a.roundMode ? "开启" : "关闭");
    setTxt("ab-auto", a.autoStart ? "已开启" : "未开启");
    setTxt("ab-mem", `${a.memMb} MB`);
    setTxt("ab-dir", a.dataDir || "（默认）");
  } catch (e) {
    setTxt("about-ver", "读取失败");
  }
  // 更新状态只读缓存；万一启动时的自检还没落地，这里补问一次（同样不联网）
  if (!updateInfo) {
    try {
      updateInfo = await invoke("update_state");
    } catch (e) {
      updateInfo = null;
    }
  }
  renderUpdatePanels();
}

async function aboutCheckUpdate() {
  const btn = document.getElementById("btn-check-update");
  if (btn) btn.disabled = true;
  const tip = document.getElementById("about-update");
  if (tip) {
    tip.className = "about-state";
    tip.textContent = "正在检查更新…";
  }
  try {
    updateInfo = await invoke("check_update");
    dlState = { running: false, percent: 0, error: "" };
    applyUpdateState();
    toast(
      updateInfo.hasUpdate
        ? `发现新版本 v${updateInfo.latest}，当前 v${updateInfo.displayCurrent}`
        : "已是最新版本"
    );
  } catch (e) {
    if (tip) {
      tip.className = "about-state is-err";
      tip.textContent = "检查更新失败";
    }
    toast("检查更新失败，请检查网络");
  }
  renderUpdatePanels();
}

/** 更新状态 → 侧栏「设置」红点 + 「关于」标签红点 + 关于页内容。 */
function applyUpdateState() {
  const has = !!updateInfo?.hasUpdate;
  const tip = has ? `有新版本 v${updateInfo.latest}，点击查看` : "";

  // 侧栏底部「设置」是常驻 DOM，直接改类名即可
  const navSet = document.querySelector(
    '.sidebar-footer .nav-item[data-view="settings"]'
  );
  if (navSet) {
    navSet.classList.toggle("has-dot", has);
    if (has) navSet.title = tip;
    else navSet.removeAttribute("title");
  }

  // 「关于」标签在设置页里，随 settingsHtml() 渲染；这里兼顾「设置页已经开着」的情况
  const tabAbout = document.querySelector('.settings-tabs .tab[data-tab="about"]');
  if (tabAbout) {
    tabAbout.classList.toggle("has-dot", has);
    if (has) tabAbout.title = tip;
    else tabAbout.removeAttribute("title");
  }

  renderUpdatePanels();
}

// 横幅自动收起的计时器（0 = 没在计时）
let bannerTimer = 0;

/** 收起横幅：手动关闭、点「查看」、到点自动收起，三条路都走这里（顺带清掉计时器）。 */
function closeUpdateBanner() {
  if (bannerTimer) {
    clearTimeout(bannerTimer);
    bannerTimer = 0;
  }
  const el = document.getElementById("update-banner");
  if (!el) return;
  el.classList.add("is-out");
  // 等淡出走完再摘掉节点，别「啪」一下消失
  setTimeout(() => el.remove(), 200);
}

/**
 * 启动自检发现新版本时的一次性提示：窗口顶部横幅，点「查看」直接跳到关于页。
 * 出现 **10 秒后自动收起** —— 通知到就够了，不该一直占住标题栏下方。
 */
function showUpdateBanner() {
  if (!updateInfo?.hasUpdate) return;
  if (document.getElementById("update-banner")) return;

  const el = document.createElement("div");
  el.id = "update-banner";
  el.innerHTML =
    `<span class="ub-text">发现新版本 <b>v${esc(updateInfo.latest)}</b></span>` +
    `<button class="ub-btn" id="ub-go">查看</button>` +
    `<button class="ub-close" id="ub-close" data-tip="关闭" aria-label="关闭">×</button>`;
  document.body.appendChild(el);

  el.querySelector("#ub-go").onclick = () => {
    closeUpdateBanner();
    // 先定好要显示的分类，再走真实点击 —— 导航是事件委托在 .sidebar 上的，
    // 这样最不容易漏掉状态同步（render() 会按 settingsTab 渲染设置页）。
    settingsTab = "about";
    const nav = document.querySelector(
      '.sidebar-footer .nav-item[data-view="settings"]'
    );
    if (nav) nav.click();
  };
  el.querySelector("#ub-close").onclick = closeUpdateBanner;
  // 10 秒后自动收起
  bannerTimer = setTimeout(closeUpdateBanner, 10000);
}

/** 重复启动提示弹窗（常驻元素，绑一次）。 */
function bindSingletonModal() {
  const modal = document.getElementById("singleton-modal");
  const ok = document.getElementById("singleton-ok");
  if (modal && ok) ok.onclick = () => (modal.hidden = true);
}

/** 首次运行引导：开机自启（只在全新安装后的第一次启动出现）。 */
function openAutostartAsk() {
  const modal = document.getElementById("firstrun-autostart");
  if (modal) modal.hidden = false;
}

/** 重新拉一次设置，同步内存里的 settings。
 *
 * 改完「问过了 / 看过导览」这类开关后必须刷一次，否则同一会话里后续判断
 * （比如关闭窗口时读 askedTrayOnClose）还在用旧值。失败就保持旧值，不打断流程。 */
async function reloadSettings() {
  try {
    settings = await invoke("get_settings");
  } catch {
    /* 拿不到就保持旧值，不影响当前流程 */
  }
}

// ---------------------------------------------------------------------------
// 首次运行功能导览（12 步卡片式巡览，文案见 index.html 的 .tour-step）
//
// 为什么是卡片而不是聚光灯指引：窗口只有 1060×690，遮罩挖洞很容易连要指的
// 控件一起盖住；而且控件位置随视图、分栏、窗口尺寸变化，定位逻辑必然错位。
//
// 关键约定：**任何退出方式都算「看过了」**（完成 / 跳过 / Esc / 点遮罩），
// 否则每次启动都弹，比不弹更烦。
// ---------------------------------------------------------------------------

let tourStep = 0;

/** 本次导览是否展示**全部**步骤。
 *  - 升级弹窗：false —— 只给新增的那几步，老用户不用重看基础介绍；
 *  - 设置页「重新查看」：true —— 用户主动点进来，就是要从头看一遍。
 *  放在 `tourStep` 旁边而不是 `openFeatureTour` 旁，是因为 `tourEls` 要读它，
 *  而 `tourEls` 在本文件里被多处调用，声明必须早于任何一次调用。 */
let tourShowAll = false;

/** 一次性取出导览需要的节点，避免每个函数里反复 getElementById */
function tourEls() {
  const mask = document.getElementById("feature-tour");
  if (!mask) return null;
  const all = [...mask.querySelectorAll(".tour-step")];
  // **升级用户只看增量**：`data-since` 大于上次看过的版本号才展示。
  // 全新安装（seen = 0）从头看一遍；从 2.4.x 升上来（seen = 1）只看 2.5.0 新增的那三步，
  // 不重放前面那些基础介绍（导览 3 起为结构性重写，12 步统一标 since=3）。
  // 后端只下发版本号，判断留在这里，
  // 「哪里该变」和「变了什么」在同一处，改导览时不容易漏。
  const seen = settings?.tourSeenVersion ?? 0;
  const steps =
    !tourShowAll && seen > 0
      ? all.filter((el) => Number(el.dataset.since || 1) > seen)
      : all;
  // 被排除的步骤必须**显式隐藏**：`renderTourStep` 只负责集合内部的显隐，
  // 集合外的元素会保持原样，结果是一屏叠着好几步。
  all.forEach((el) => {
    if (!steps.includes(el)) el.hidden = true;
  });
  return {
    mask,
    body: mask.querySelector(".tour-body"),
    steps: steps.length ? steps : all,
    dots: document.getElementById("tour-dots"),
    prev: document.getElementById("tour-prev"),
    next: document.getElementById("tour-next"),
    skip: document.getElementById("tour-skip"),
    card: mask.querySelector(".modal"),
  };
}

/** 重播一个具名动效（见 src/animations.css）。
 *
 * 必须「移除 → 强制回流 → 加回」：同一个 class 一直在时浏览器不会重跑动画，
 * 翻页会变成从第二页起就没有进场效果。读一次 offsetWidth 是为了逼出回流。 */
function replayFx(el, cls) {
  if (!el) return;
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
}

function renderTourStep(t) {
  const last = t.steps.length - 1;
  t.steps.forEach((s, i) => (s.hidden = i !== tourStep));
  // 正文区回到顶部：上一步可能是长内容（设置那步），滚到底再翻页会停在半截
  if (t.body) t.body.scrollTop = 0;
  replayFx(t.steps[tourStep], "fx-stagger");
  // 步骤计数放在进度条左边，与胶囊互相印证
  const count = document.getElementById("tour-count");
  if (count) count.textContent = `${tourStep + 1} / ${t.steps.length}`;
  // 顶部进度条：按步数推进（第 1 步就有填充，不从 0 起步）
  const fill = document.getElementById("tour-fill");
  if (fill) fill.style.width = `${((tourStep + 1) / t.steps.length) * 100}%`;
  // 进度点按步数生成，步数改了这里不用动
  if (t.dots && t.dots.childElementCount !== t.steps.length) {
    t.dots.replaceChildren(
      ...t.steps.map(() => {
        const d = document.createElement("span");
        d.className = "tour-dot";
        return d;
      })
    );
  }
  if (t.dots) {
    [...t.dots.children].forEach((d, i) => d.classList.toggle("is-on", i === tourStep));
  }
  t.prev.hidden = tourStep === 0;
  t.next.textContent = tourStep === last ? "开始使用" : "下一步";
}

/** 本次导览是不是「首次运行」那条链路打开的 —— 决定关闭后要不要接着问开机自启。
 *  从设置页「重新查看」进来的不算：那种情形下用户早就过了首次引导。 */
let tourFromFirstRun = false;

function openFeatureTour(fromFirstRun = false, showAll = false) {
  tourShowAll = showAll;
  const t = tourEls();
  if (!t) return;
  tourFromFirstRun = fromFirstRun;
  tourStep = 0;
  renderTourStep(t);
  t.mask.hidden = false;
  replayFx(t.card, "fx-pop-in");
}

/**
 * 关闭导览并记下「已看过」。
 *
 * 导览是**纯讲解卡片**，不夹带任何设置动作 —— 它只负责讲「这里能干什么」，
 * 开关留给用户自己去设置页点。所以这里只写记忆标记，然后接着走首次引导的下一步。
 */
async function closeFeatureTour() {
  const t = tourEls();
  if (!t) return;
  t.mask.hidden = true;
  await invoke("dismiss_onboarding", { kind: "tour" }).catch(() => {});
  await reloadSettings();
  // 首次运行这条链路上，导览看完接着问「开机自启」（导览本身不问）。
  // 从设置页重看的不接这一步 —— 那种情形下用户早过了首次引导。
  if (tourFromFirstRun && settings && !settings.askedAutostart) openAutostartAsk();
}

/** 导览的翻页与退出绑定（常驻元素，只绑一次） */
function bindFeatureTour() {
  const t = tourEls();
  if (!t) return;
  // 翻页时**重新取**集合：注册这一刻 `settings` 可能还没加载完（步骤集合会变），
  // 用捕获的那份会算出错误的总页数，表现为「最后一步点下一步又回到第一步」。
  t.next.onclick = () => {
    const cur = tourEls();
    if (!cur) return;
    if (tourStep >= cur.steps.length - 1) {
      closeFeatureTour();
    } else {
      tourStep += 1;
      renderTourStep(cur);
    }
  };
  t.prev.onclick = () => {
    if (tourStep === 0) return;
    tourStep -= 1;
    const cur = tourEls();
    if (cur) renderTourStep(cur);
  };
  // 跳过与点遮罩都算看过
  t.skip.onclick = () => closeFeatureTour();
  t.mask.onclick = (e) => {
    if (e.target === t.mask) closeFeatureTour();
  };
}

/**
 * 首次运行引导的两个弹窗（常驻元素，绑一次）。
 *
 * 两个引导都遵循同一原则：**不管用户选什么都算「问过了」**，
 * 之后不再弹 —— 真正的开关随时能在设置里改，每次启动都追问才是骚扰。
 */
function bindFirstRunModals() {
  // 记下「已经问过」，失败也不阻塞流程（顶多是下次再问一遍）
  const dismiss = (kind) => invoke("dismiss_onboarding", { kind }).catch(() => {});
  const refresh = reloadSettings;

  const auto = document.getElementById("firstrun-autostart");
  const autoEnable = document.getElementById("fra-enable");
  if (autoEnable)
    autoEnable.onclick = async () => {
      if (auto) auto.hidden = true;
      try {
        await invoke("set_autostart", { value: true });
        toast("已开启开机自启");
      } catch (e) {
        toast("未能开启，请重试");
      }
      await dismiss("autostart");
      await refresh();
    };
  const autoLater = document.getElementById("fra-later");
  if (autoLater)
    autoLater.onclick = async () => {
      if (auto) auto.hidden = true;
      await dismiss("autostart");
      toast("以后可在「设置 → 通用」里打开");
    };

  const close = document.getElementById("firstrun-close");
  const closeTray = document.getElementById("frc-tray");
  if (closeTray)
    closeTray.onclick = async () => {
      if (close) close.hidden = true;
      await invoke("set_tray_on_close", { value: true }).catch(() => {});
      await dismiss("tray");
      await refresh();
      // 直接走关闭：Rust 侧 CloseRequested 会按 tray_on_close 把窗口收进托盘。
      // 刻意**不**经过 doCloseWindow()——用户刚选了后台运行，
      // 这时再弹「退出并清理」确认是自相矛盾的。
      appWindow.close().catch((err) => toast("无法关闭窗口，请重试"));
    };
  const closeQuit = document.getElementById("frc-quit");
  if (closeQuit)
    closeQuit.onclick = async () => {
      if (close) close.hidden = true;
      await invoke("set_tray_on_close", { value: false }).catch(() => {});
      await dismiss("tray");
      await refresh();
      // 选了直接退出 → 走正常关闭路径（该弹的清理确认照旧）
      doCloseWindow();
    };
}

async function aboutFeedback() {
  try {
    const a = await invoke("about_info");
    const body =
      `版本：${a.version}\n系统 build：${a.osBuild}\n` +
      `材质档位：${a.tier}\n高级材质：${a.roundMode ? "开" : "关"}\n\n` +
      `问题描述：\n`;
    const url =
      "https://github.com/kunge9106/self_clipboard/issues/new?title=" +
      encodeURIComponent("问题反馈") +
      "&body=" +
      encodeURIComponent(body);
    await invoke("open_external", { url });
  } catch (e) {
    toast("无法打开页面，请检查网络");
  }
}

async function refreshCacheInfo() {
  try {
    const info = await invoke("cache_info");
    const pathEl = document.getElementById("cache-path");
    const statsEl = document.getElementById("cache-stats");
    if (pathEl) pathEl.textContent = info.dir;
    if (statsEl) {
      // 日志单独标出来：既不隐瞒它占的空间，也说清它是「清不掉的那部分」。
      const logPart = info.logSize
        ? `，含日志 ${fmtSize(info.logSize)}`
        : "";
      statsEl.textContent = `${info.count} 个文件 · ${fmtSize(info.size)}${logPart}`;
    }
  } catch (e) {
    console.error("cache_info failed", e);
  }
}

function fmtSize(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / 1024 / 1024).toFixed(1) + " MB";
}

function bindSettings(view) {
  // 分类标签：切换后整块重新渲染 + 重新绑定。
  // 只改 settingsTab 再重绘就够 —— 每组控件互不依赖，重绑比「局部显示/隐藏」更不容易漏。
  // 注意：这里不能复用 render()，render() 走的是列表分支（会重建 .history 滚动容器）。
  view.querySelectorAll(".settings-tabs .tab").forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.tab;
      if (!id || id === settingsTab) return;
      // 方向由栏目在表里的先后决定：往后翻从右进，往前翻从左进
      const prevIdx = SETTINGS_TABS.findIndex((t) => t.id === settingsTab);
      const nextIdx = SETTINGS_TABS.findIndex((t) => t.id === id);
      const dirX = nextIdx >= prevIdx ? 1 : -1;
      // 「切换时记住位置」：每个设置栏目各记一个位置（键带 tab: 前缀，
      // 与侧栏视图分开，避免和 settings 那一格互相覆盖）
      if (settings?.keepScroll) {
        const cur = view.querySelector(".settings-body")?.scrollTop ?? 0;
        viewScrollMemo.set("tab:" + settingsTab, cur);
        pendingScrollRestore = viewScrollMemo.get("tab:" + id) ?? 0;
      } else {
        pendingScrollRestore = null;
      }
      settingsTab = id;
      // 换 DOM 之前拍快照，之后放它离场 —— 与新内容入场同时进行
      const ghost = captureGhost(view);
      view.innerHTML = settingsHtml();
      bindSettings(view);
      initMotion(view);
      releaseGhost(ghost, { axis: "x", from: dirX });
      const body = view.querySelector(".settings-body");
      if (body) {
        // 内容已进 DOM 才恢复，否则高度为 0 会被夹回顶部
        if (pendingScrollRestore !== null) {
          body.scrollTop = pendingScrollRestore;
          pendingScrollRestore = null;
        }
        swap(body, { axis: "x", from: dirX });
      }
    };
  });

  /// 开关类设置的统一绑定。
  ///
  /// 提示文案从**行标题**取（`.row-title`），而不是写死「已开启/已关闭」——
  /// 八个开关共用一条绑定，写死的话用户只看到「已关闭」，根本不知道关的是哪个
  /// （用户实测反馈）。取标题还有个好处：以后新增开关不用再改文案。
  const bindCheck = (id, cmd) => {
    const el = view.querySelector("#" + id);
    if (!el) return;
    el.onchange = async () => {
      const title =
        el.closest(".row")?.querySelector(".row-title")?.textContent?.trim() || "设置";
      try {
        await invoke(cmd, { value: el.checked });
        // 同步本地缓存（退出弹窗文案等依赖最新配置）
        settings = await invoke("get_settings");
        toast(`${title}已${el.checked ? "开启" : "关闭"}`);
      } catch (e) {
        toast(title + "未保存，请重试");
        el.checked = !el.checked;
      }
    };
  };
  bindCheck("set-autostart", "set_autostart");
  bindCheck("set-tray", "set_tray_on_close");
  bindCheck("set-file-copy", "set_file_copy");

  // 图片分类存放：切换后后端会立刻整理存量图片（rename，不搬数据）。
  // 单独绑定而不是用 bindCheck：整理期间界面上要有反馈，不能让人以为没反应。
  const splitCheck = view.querySelector("#set-images-split");
  if (splitCheck) {
    splitCheck.onchange = async () => {
      const want = splitCheck.checked;
      toast("正在整理图片…");
      try {
        const moved = await invoke("set_images_split_dirs", { value: want });
        settings = await invoke("get_settings");
        toast(
          moved > 0
            ? `已整理 ${moved} 张图片`
            : want
              ? "图片分类存放已开启"
              : "图片分类存放已关闭"
        );
      } catch (e) {
        splitCheck.checked = !want;
        toast("未保存，请重试");
      }
    };
  }
  bindCheck("set-delete-files", "set_delete_files_with_item");

  // 「处理方式」是从属选项：主开关关着时整组置灰且不可点（CSS 里 pointer-events: none 兜底）。
  // 视觉禁用而不禁用行为是最糟的组合——灰着却点得动，用户会以为开关自己坏了。
  const delMode = view.querySelector("#set-delete-mode");
  const delFilesChk = view.querySelector("#set-delete-files");
  if (delMode && delFilesChk) {
    const syncDelMode = () => delMode.toggleAttribute("data-disabled", !delFilesChk.checked);
    syncDelMode();
    delFilesChk.addEventListener("change", syncDelMode);
    delMode.addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-perm]");
      if (!btn || !delFilesChk.checked) return;
      const perm = btn.dataset.perm === "1";
      try {
        await invoke("set_delete_files_permanent", { value: perm });
        settings = await invoke("get_settings");
        delMode
          .querySelectorAll("button[data-perm]")
          .forEach((b) => b.classList.toggle("on", b === btn));
        toast(perm ? "已改为永久删除（不可恢复）" : "已改为移入回收站");
      } catch (err) {
        toast("未保存，请重试");
      }
    });
  }
  // 两个热键（快捷面板 / 截图）共用同一套绑定 —— 交互细节多（只按修饰键先显示、
  // Esc 取消、失败回滚、录制期挂起），各写一遍必然漂移。
  bindHotkeyRow(view, {
    enabledId: "set-hotkey-enabled",
    btnId: "set-hotkey",
    cmd: "set_hotkey",
    fallback: "ctrl+alt+v",
    get: () => settings.hotkey,
  });
  bindHotkeyRow(view, {
    enabledId: "set-shot-hotkey-enabled",
    btnId: "set-shot-hotkey",
    cmd: "set_screenshot_hotkey",
    fallback: "alt+q",
    get: () => settings.screenshotHotkey,
  });
  // 热键被别的程序占用：注册发生在后端启动那一刻，前端没有回调可拿，
  // 所以主动问一次，把原因标在「快捷面板」那一行下面。
  invoke("hotkey_status")
    .then((err) => {
      const row = view.querySelector("#set-hotkey-enabled")?.closest(".row");
      if (!row) return;
      view.querySelector("#hotkey-conflict")?.remove();
      if (!err) return;
      const tip = document.createElement("div");
      tip.id = "hotkey-conflict";
      tip.className = "row is-sub";
      const text = document.createElement("div");
      text.className = "row-text";
      const desc = document.createElement("div");
      desc.className = "row-desc";
      desc.style.color = "var(--danger)";
      desc.textContent = err;
      text.appendChild(desc);
      tip.appendChild(text);
      row.insertAdjacentElement("afterend", tip);
    })
    .catch(() => {});

  // 面板失焦行为：只存一个布尔，后端失焦处理器现读配置，改完立即生效。
  // 不与 bindCheck 合用是因为它还要联动下面两个从属项：关掉失焦保持时，
  // 「点选后保持打开」必须一起关掉 —— 否则配置里留着一个永远不生效的 true。
  const panelStay = view.querySelector("#set-panel-stay");
  const panelKeep = view.querySelector("#set-panel-keep");
  const syncPanelKeep = () => {
    if (!panelKeep) return;
    const off = !panelStay?.checked;
    // 用**真 disabled**，不用 data-disabled 属性标记：后者在 input 上没有对应规则，
    // 结果就是「看着没变化、点了照样能切」，还会把 panelKeepAfterCopy=true 写进配置
    // —— 变成一个永远不生效的开关（用户实测反馈「失焦不收起没打开也能点」）。
    // 真 disabled 一并解决三件事：不可点、Tab 跳过、读屏朗读为「不可用」。
    panelKeep.disabled = off;
    if (off) panelKeep.checked = false;
  };
  if (panelStay) {
    panelStay.onchange = async () => {
      try {
        await invoke("set_panel_stay_on_blur", { value: panelStay.checked });
        settings = await invoke("get_settings");
        syncPanelKeep();
        toast(panelStay.checked ? "失焦后保持打开" : "失焦即收起");
      } catch (e) {
        toast("未保存，请重试");
        panelStay.checked = !panelStay.checked;
      }
    };
  }
  if (panelKeep) {
    panelKeep.onchange = async () => {
      try {
        await invoke("set_panel_keep_after_copy", { value: panelKeep.checked });
        settings = await invoke("get_settings");
        toast(panelKeep.checked ? "点选后保持打开" : "点选后自动收起");
      } catch (e) {
        toast("未保存，请重试");
        panelKeep.checked = !panelKeep.checked;
      }
    };
  }
  syncPanelKeep();

  // 面板关闭键：录制规则与全局热键不同 —— 非字符键可以裸绑（F5、Home），
  // 字符键必须带修饰键（否则在搜索框打字就把面板关了）。规则在 hotkeys.js 里。
  bindPanelCloseKey(view);
  // 截图右键取消：同样只存布尔，下次唤起截图时按新值决定装不装钩子
  bindCheck("set-shot-rclick", "set_screenshot_right_click_cancel");

  // 后台释放界面：开关与档位是同一件事的两种粒度 —— 关 = 0，开 = 秒数。
  // 关掉时只写 0、不记「上次是哪一档」，所以再打开沿用当前值，没开过就给 30 秒。
  const releaseCheck = view.querySelector("#set-release-idle");
  const releaseSeg = view.querySelector("#set-release-secs");
  if (releaseCheck && releaseSeg) {
    const releaseRow = releaseSeg.closest(".row");
    const syncRelease = () => {
      releaseRow?.toggleAttribute("data-disabled", !releaseCheck.checked);
    };
    syncRelease();

    const applyRelease = async (value, tip) => {
      try {
        await invoke("set_release_idle_secs", { value });
        settings = await invoke("get_settings");
        releaseSeg
          .querySelectorAll("button[data-secs]")
          .forEach((b) =>
            b.classList.toggle("on", Number(b.dataset.secs) === value)
          );
        syncRelease();
        toast(tip);
      } catch (e) {
        console.error(e);
        toast("保存失败");
      }
    };

    releaseCheck.addEventListener("change", () => {
      if (releaseCheck.checked) {
        const prev = Number(settings?.releaseIdleSecs || 0);
        applyRelease(prev > 0 ? prev : 30, "已开启后台释放");
      } else {
        applyRelease(0, "已关闭后台释放");
      }
    });

    releaseSeg.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-secs]");
      if (!btn || !releaseCheck.checked) return;
      const secs = Number(btn.dataset.secs);
      applyRelease(
        secs,
        secs === 1
          ? "收起后立即释放"
          : `收起后 ${secs === 300 ? "5 分钟" : secs + " 秒"}释放`
      );
    });
  }

  // 截图方式：内置覆盖层 / 系统工具。「右键取消」只对前者之外的系统版有意义
  // （内置版本来就能右键取消），所以切到内置时把那一行整行置灰。
  const shotMode = view.querySelector("#set-shot-mode");
  if (shotMode) {
    const rclickRow = view.querySelector("#set-shot-rclick")?.closest(".row");
    const syncShotMode = () => {
      const mode = shotMode.querySelector("button.on")?.dataset.mode || "builtin";
      rclickRow?.toggleAttribute("data-disabled", mode === "builtin");
    };
    syncShotMode();
    shotMode.addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-mode]");
      if (!btn) return;
      const mode = btn.dataset.mode;
      try {
        await invoke("set_screenshot_mode", { value: mode });
        settings = await invoke("get_settings");
        shotMode
          .querySelectorAll("button[data-mode]")
          .forEach((b) => b.classList.toggle("on", b === btn));
        syncShotMode();
        toast(mode === "system" ? "截图改为系统工具" : "截图改为内置覆盖层");
      } catch (err) {
        toast("未切换，请重试");
      }
    });
  }

  // 截图格式：只决定截图落盘的编码，复制来的图片不受影响
  const shotFmt = view.querySelector("#set-shot-format");
  if (shotFmt) {
    shotFmt.addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-fmt]");
      if (!btn) return;
      const fmt = btn.dataset.fmt;
      try {
        await invoke("set_shot_format", { value: fmt });
        settings = await invoke("get_settings");
        shotFmt
          .querySelectorAll("button[data-fmt]")
          .forEach((b) => b.classList.toggle("on", b === btn));
        toast(`截图格式已改为 ${fmt.toUpperCase()}`);
      } catch (err) {
        toast("未保存，请重试");
      }
    });
  }

  bindCheck("set-clean", "set_clean_on_close");
  bindCheck("set-clean-pinned", "set_clean_include_pinned");
  // 保留期清理的豁免开关。与上面那条是**两个不同策略点**，别合并：
  // 一个是「我主动退出时清不清置顶」，一个是「后台到期时清不清置顶」。
  bindCheck("set-prune-pinned", "set_prune_include_pinned");
  bindCheck("set-clean-confirm", "set_clean_confirm_exit");

  bindCheck("set-pin-cancel", "set_pin_cancel_on_disable");
  bindCheck("set-ignore-dpi", "set_ignore_dpi_scale");

  // 主题三档：浅色 / 深色 / 系统。切换走 setThemeMode（与侧栏按钮同一入口），
  // 所以在这边点了之后侧栏按钮的文案也会跟着变。
  const themeSeg = view.querySelector("#set-theme");
  if (themeSeg) {
    markThemeSeg(settings.themeMode || "system");
    themeSeg.addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-theme]");
      if (!btn) return;
      try {
        await setThemeMode(btn.dataset.theme);
      } catch (err) {
        console.error("set theme mode failed", err);
      }
    });
  }

  // 重看功能导览：只打开，不写「已看过」标记 —— 看多少次都不影响首次判断
  const replayTour = view.querySelector("#replay-tour");
  // 主动重看：从头到尾都放出来，而不是只给他「这次更新了什么」
  if (replayTour) replayTour.onclick = () => openFeatureTour(false, true);

  // 置顶互通不能走 bindCheck：这个开关会把已有置顶记录归一到新表示，
  // 必须顺带把本地缓存的 items 拉新的，否则列表里的置顶徽章/排序还是旧的。
  const pinGlobal = view.querySelector("#set-pin-global");
  if (pinGlobal)
    pinGlobal.onchange = async () => {
      try {
        await invoke("set_pin_global", { value: pinGlobal.checked });
        settings = await invoke("get_settings");
        items = await invoke("list_item_ids");
        toast(pinGlobal.checked ? "置顶已互通" : "置顶已按分类独立");
      } catch (e) {
        toast("未保存，请重试");
        pinGlobal.checked = !pinGlobal.checked;
      }
    };

  const retention = view.querySelector("#set-retention");  if (retention)
    retention.onchange = async () => {
      const days = Math.max(0, parseInt(retention.value, 10) || 0);
      retention.value = days;
      try {
        await invoke("set_retention_days", { days });
        // 立即按新天数清理并刷新列表，让「修改生效」可见
        items = await invoke("list_item_ids");
        settings = await invoke("get_settings");
        render();
        toast(days === 0 ? "已永久保留" : `仅保留近 ${days} 天`);
      } catch (e) {
        toast("未保存，请重试");
      }
    };

  // 相同内容去重策略：改完立即生效（判重发生在捕获那一刻，无需重启）
  const dedupMode = view.querySelector("#set-dedup-mode");
  if (dedupMode)
    dedupMode.addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-mode]");
      if (!btn) return;
      const mode = btn.dataset.mode;
      try {
        await invoke("set_dedup_mode", { value: mode });
        settings = await invoke("get_settings");
        dedupMode
          .querySelectorAll("button[data-mode]")
          .forEach((b) => b.classList.toggle("on", b === btn));
        toast(
          mode === "off"
            ? "已关闭去重"
            : mode === "always"
              ? "已不限时间去重"
              : "已按 60 秒去重"
        );
      } catch (err) {
        toast("未保存，请重试");
      }
    });

  const material = view.querySelector("#set-material");
  if (material) {
    // 首帧：HTML 的 value 只决定滑点位置，自绘轨道的 --fill 得单独给，
    // 否则一进设置页轨道是空的（滑点在中间、轨道却显示成 0%）
    setMaterialSlider(material.value);
    // 只显示百分比：括号里的说明与上方「越高越厚实 · 越低越通透」重复，
    // 而且拖动时文字长度跳动，视觉上像"突然冒出一串括号"（用户实测反馈）。
    // 拖动中：只改观感与本地状态，不落盘（高频写 config.json 没必要）。
    // 关键是同步模块级 settings —— settingsHtml() 读的就是它，
    // 不同步的话切到别的分类再回来，滑块会显示成旧值（看起来像「恢复默认」）。
    material.addEventListener("input", () => {
      const v = parseInt(material.value, 10);
      if (!Number.isFinite(v)) return;
      setMaterialSlider(v);
      applyGlassAlpha(v);
      // 深色接管期间：改的是「深色专属值」，日常浓度（浅色用）原封不动 ——
      // 否则切回浅色就恢复不回去了
      if (darkBoostActive()) settings.darkAlpha = v;
      else syncAlphaToSettings(v);
    });
    // 松手才持久化
    material.addEventListener("change", () => {
      const v = parseInt(material.value, 10);
      if (!Number.isFinite(v)) return;
      reportFrontend("INFO", "ui", `material.alpha pct=${v}`);
      const cmd = darkBoostActive() ? "set_dark_alpha" : "set_material_alpha";
      invoke(cmd, { value: v }).catch((e) => toast("未保存，请重试"));
    });
  }

  // 「深色自动加浓」：开、关**两个方向**都要立刻把当前该生效的浓度落下去。
  //
  // 曾经只处理了「关」：关掉时还原成日常值，再打开却什么都不做 —— 浓度停在
  // 日常值，非得再切一次深浅色（那条路径会重算）才回到深色专属值。用户实测
  // 描述得准确：「关闭自动加浓会恢复到我设的浓度，打开它还是那个值，必须开关
  // 一次深浅色才行」。
  //
  // 根因是当时按「关闭才需要还原」去想，而不是按「哪一档该生效」去想。
  // 现在两个方向都只是重算一遍，判定只有一个来源（effectiveAlpha）。
  const autoDark = view.querySelector("#set-auto-dark-alpha");
  if (autoDark)
    autoDark.onchange = async () => {
      try {
        await invoke("set_auto_alpha_dark", { value: autoDark.checked });
        settings = await invoke("get_settings");
        syncEffectiveAlpha();
        reportFrontend(
          "INFO",
          "ui",
          `深色自动加浓 → ${autoDark.checked ? "开" : "关"}（生效浓度 ${effectiveAlpha()}%）`
        );
      } catch (e) {
        reportFrontend("warn", "settings", e);
        toast("设置没保存，请重试");
        autoDark.checked = !autoDark.checked;
      }
    };

  // 高级材质：切换后立即改动窗口材质（Rust）+ CSS 层观感，无需重启。
  //
  // 浓度不「重置成默认」，而是换用另一档：直角 / 圆角各记着自己那一档
  // （后端 alpha_straight / alpha_round），直角调到 68 → 切高级材质（那档 35）
  // → 切回直角仍是 68。
  //
  // 顺序有讲究：先 `applyRoundMode` 再拉配置 —— `darkBoostActive()` 要读新的
  // `roundMode`，反了会按旧模式算一遍（刚开启高级材质却用直角那档的浓度）。
  const round = view.querySelector("#set-round");
  if (round)
    round.onchange = async () => {
      try {
        await invoke("set_round_mode", { value: round.checked });
        reportFrontend("INFO", "ui", `高级材质 → ${round.checked ? "开" : "关"}`);
        applyRoundMode(round.checked);
        // 模式变了 → 当前生效的那一档（materialAlpha）也随之改变，重新拉一次配置
        settings = await invoke("get_settings");
        syncEffectiveAlpha();
        const alpha = effectiveAlpha();
        toast(
          round.checked
            ? `已开启高级材质 · 浓度 ${alpha}%`
            : `已关闭高级材质 · 浓度 ${alpha}%`
        );
      } catch (e) {
        toast("未保存，请重试");
        round.checked = !round.checked;
      }
    };

  // 卡片底色对比开关：只切 body class，立刻生效，方便和侧栏并排看差别
  const cardGlassEl = view.querySelector("#set-card-glass");
  if (cardGlassEl)
    cardGlassEl.onchange = async () => {
      applyCardGlass(cardGlassEl.checked);
      try {
        await invoke("set_card_glass", { value: cardGlassEl.checked });
        settings = await invoke("get_settings");
        // 一句话就够：开关的意义看标题即可，toast 只确认「已生效」
        toast(cardGlassEl.checked ? "卡片与侧栏同色" : "卡片恢复白色");
        reportFrontend(
          "INFO",
          "ui",
          `卡片与侧栏同色 → ${cardGlassEl.checked ? "开" : "关"}`
        );
      } catch (e) {
        toast("设置没保存，请重试");
        cardGlassEl.checked = !cardGlassEl.checked;
        applyCardGlass(cardGlassEl.checked);
      }
    };

  // 切换时记住位置：纯前端行为，后端只存偏好。关掉时清空记忆，
  // 避免「先关后开」还残留上次的位置。
  const keepScrollEl = view.querySelector("#set-keep-scroll");
  if (keepScrollEl)
    keepScrollEl.onchange = async () => {
      try {
        await invoke("set_keep_scroll", { value: keepScrollEl.checked });
        settings = await invoke("get_settings");
        if (!keepScrollEl.checked) {
          viewScrollMemo.clear();
          viewAnchorMemo.clear();
        }
        // 一句话就够：这个开关的效果要切一次才看得见，文案说明状态而不解释原理
        toast(keepScrollEl.checked ? "保留滚动位置" : "关闭位置记忆");
      } catch (e) {
        toast("设置没保存，请重试");
        keepScrollEl.checked = !keepScrollEl.checked;
      }
    };

  // 缓存目录那两个按钮只存在于「数据与缓存」页，切到别的分类时它们不在 DOM 里
  // → 必须做存在性判断，否则 null.onclick 会直接抛错、整页绑定中断。
  const pickDir = view.querySelector("#btn-pick-dir");
  if (pickDir)
    pickDir.onclick = async () => {
      try {
        const res = await invoke("pick_cache_dir");
        if (res) {
          const [, moved] = res;
          // 迁移成功时后端会弹原生确认框（说明去问与「不会清除数据」），
          // 用户点完即自动重启，这里不必再补一条 toast
          if (!moved) toast("已经是当前缓存目录，无需更改");
        }
      } catch (e) {
        // 迁移中途失败时进度遮罩可能已经挂出来了，必须收掉，否则它挡住整个界面
        hideMoveProgress();
        toast("目录未更改，请重试");
      }
    };

  const openDir = view.querySelector("#btn-open-dir");
  if (openDir)
    openDir.onclick = () =>
      invoke("open_cache_dir").catch((e) => toast("无法打开文件夹"));

  const openLog = view.querySelector("#btn-open-log");
  if (openLog)
    openLog.onclick = () =>
      invoke("open_log_dir").catch((e) => toast("无法打开文件夹"));

  // 「关于」页的按钮同理，只在切到该分类时存在 → 同样做存在性保护；
  // 顺便在进入该页时就把版本号与运行环境拉出来。
  const btnCheck = view.querySelector("#btn-check-update");
  if (btnCheck) {
    // 有新版且已下好 → 直接装；有新版没包 → 先下；没新版 → 复查
    btnCheck.onclick = () => {
      // 与 updateBtnLabel() 的三态严格同序：有包先装、有新版下载、
      // 其余检查更新。顺序若与文案不一致，边缘情况（版本追平但包还在）
      // 会出现「按钮写着立即安装、点的却是检查更新」的割裂。
      if (updateInfo?.downloadedPath) return installDownloaded();
      if (updateInfo?.hasUpdate) return startDownload();
      return aboutCheckUpdate();
    };
    loadAbout();
  }

  const btnRepo = view.querySelector("#btn-repo");
  if (btnRepo)
    btnRepo.onclick = () =>
      invoke("open_external", {
        url: "https://github.com/kunge9106/self_clipboard",
      });
  const btnFeedback = view.querySelector("#btn-feedback");
  if (btnFeedback) btnFeedback.onclick = aboutFeedback;

  // 一键复制诊断信息：报障时用户最缺的就是「版本/系统/材质/数据在哪」，
  // 让他一条条截图远不如点一下粘贴。
  const btnDiag = view.querySelector("#btn-diag");
  if (btnDiag)
    btnDiag.onclick = async () => {
      try {
        await invoke("copy_diagnostics");
        toast("诊断信息已复制，可直接粘贴到反馈里");
      } catch (e) {
        toast("复制失败，请重试");
      }
    };

  // 更新日志里的链接：用事件委托交给系统浏览器打开。
  // WebView 内的 <a href> 会被当作应用内导航（点了直接白屏），所以必须拦下。
  const notesBox = view.querySelector("#about-notes");
  if (notesBox) {
    notesBox.addEventListener("click", (e) => {
      const a = e.target.closest("a[data-ext]");
      if (!a) return;
      e.preventDefault();
      invoke("open_external", { url: a.dataset.ext });
    });
  }

  // 危险操作：这里只负责把确认弹窗打开，真正的清空要用户在弹窗里再确认一次才执行
  const clear = view.querySelector("#clear-all");
  if (clear) clear.onclick = () => openClearAllModal();

  const clearMissing = view.querySelector("#clear-missing");
  if (clearMissing) clearMissing.onclick = () => openClearMissingModal();

  // 同理：只有缓存块在页面上时才去查缓存信息，别在别的分类里白发一次 IPC
  if (view.querySelector("#cache-path")) refreshCacheInfo();
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

async function main() {
  // 控件绑定优先（即便后续异步步骤出错，也能保证可交互）
  bindWindowControls();
  bindHoverGuard();
  bindDrag();
  bindResize();
  bindExitModal();
  bindClearAllModal();
  bindClearMissingModal();
  bindPurgeModal();
  bindFeatureTour();
  bindClearView();
  bindSelectBar();
  bindClearViewModal();
  bindSingletonModal();
  bindFirstRunModals();
  bindDetailModal();
  bindNav();
  // 首屏静态 DOM 里的分段/栏目控件挂一次；设置页每次重绘后会再挂
  initMotion();

  // 从托盘 / 任务栏唤回时的入场。
  // 窗口是「从屏幕外移回来」而不是 show，系统不会播那套「从任务栏放大」的动画，
  // 这里补一次极短的淡入。**只动 opacity，不动 transform**：`.app` 上有
  // backdrop-filter，transform 会新建 containing block，采样范围一变材质就闪
  // （本项目已知的坑，别在这里加 scale）。
  listen("main-revealed", () => {
    document.querySelector(".app")?.animate([{ opacity: 0.86 }, { opacity: 1 }], {
      duration: 170,
      easing: "cubic-bezier(0.32, 0.72, 0, 1)",
    });
  });
  bindThemeToggle();
  bindSearch();
  createTip();
  bindModalBehavior();
  startTimeTicker();

  await applyEffectInfo();

  // 初始历史
  try {
    items = await withBootRetry(() => invoke("list_item_ids"), "list_item_ids");
  } catch (e) {
    console.error("load history failed", e);
  }

  // 配置与版本号（状态栏）
  try {
    settings = await withBootRetry(() => invoke("get_settings"), "get_settings");
    reportFrontend(
      "INFO",
      "boot",
      `settings.ok round=${!!settings.roundMode} theme=${settings.themeMode} ` +
        `alpha=${settings.materialAlpha} keepScroll=${!!settings.keepScroll}`
    );
    // 先落一次浓度（CSS 层，窗口主体的不透明度）。此刻 body.dark 可能还没同步，
    // 深色启动会先落浅色值、紧接着 `applyThemeMode` 再按深色值重算 —— 中间那一帧
    // 发生在首帧绘制前后，肉眼看不到；反过来先套主题再落浓度则会把「未加载配置」
    // 的默认值画到屏幕上。
    applyGlassAlpha(settings.materialAlpha ?? 35);
    // 圆角模式（圆角 + 无系统模糊）
    applyRoundMode(settings.roundMode);
    // 主题三档（浅色/深色/系统）：单独 try，避免权限缺失时中断其余绑定
    try {
      await applyThemeMode(settings.themeMode);
      await appWindow.onThemeChanged(() => {
        // 手动钉住时不跟系统；只有 system 档才响应。
        //
        // ⚠ **不用事件里的 payload**：tao 转发的这个值实测会给反/滞后
        // （日志里出现过事件说 Light、而注册表 AppsUseLightTheme 是深色），
        // 直接拿它切 body.dark，就会出现「CSS 浅色、窗口材质深色」这种
        // 两层打架 —— 用户看到的就是「深色不跟随 / 材质不应用」。
        // 深浅一律问 Rust（`theme_is_dark` 读注册表），与材质同一个来源。
        if ((settings.themeMode || "system") !== "system") return;
        invoke("theme_is_dark")
          .then((d) => applyTheme(!!d))
          .catch(() => {});
      });
    } catch (e) {
      console.error("theme setup failed", e);
    }
  } catch (e) {
    console.error("load settings failed", e);
  }
  try {
    const rawVer = await withBootRetry(() => getVersion(), "getVersion");
    // 预发布版把后缀换成可读的「Beta」：`2.6.10-beta` → `2.6.10 Beta`。
    //
    // 原来写 `2.6.10-beta（Beta）`，同一个词说两遍；改成替换后缀而不是追加，
    // 正式版（版本号不带后缀）自然回到 `2.6.10`，不用再改代码 —— 版本号是唯一开关。
    const m = /^(\d+\.\d+\.\d+)-(.+)$/.exec(rawVer);
    const shown = m
      ? `${m[1]} ${m[2].replace(/^beta/i, "Beta").replace(/-/g, ".")}`
      : rawVer;
    document.getElementById("status-version").textContent = `Version：${shown}`;
  } catch (e) {
    // 版本号不在前端写死：它由 tauri.conf.json 引用 package.json 得到，
    // 写死会在下次发版后与真实版本不一致。取不到时留一个占位符。
    console.error("get version failed", e);
    document.getElementById("status-version").textContent = "Version：—";
  }

  // 页面可能是「低占用释放后重建」加载的：把上次停的视图/标签恢复回来再渲染。
  // 正常启动（不是重建）仍落在首页 —— 打开剪贴板就是要看历史。
  // 注意：这条**不能**套 withBootRetry —— 它是「取走即清零」的一次性语义，
  // 超时重发会第二次拿到 false，把重建状态吃掉。走到这里 IPC 早已就绪，单次即可。
  const rebuilt = await invoke("take_just_rebuilt").catch((e) => {
    reportFrontend("WARN", "boot", `take_just_rebuilt.fail err=${e}`);
    return false;
  });
  if (rebuilt) restoreView();
  render();
  reportFrontend(
    "INFO",
    "boot",
    `boot.ready ms=${Math.round(performance.now())} settings=${settings ? "ok" : "null"} items=${items.length}`
  );
  // 启动早期失败的上报（含 invoke.fail 那些重试记录）在 IPC 恢复后补发
  void flushFrontendLogBacklog();

  // 首次运行引导（只在全新安装后的第一次启动出现）。
  // 顺序：功能导览 → 开机自启 →（首次点关闭时）后台运行询问。
  // 导览是纯讲解卡片，不问自启；自启询问在导览关闭后由 closeFeatureTour 接上。
  if (settings && settings.tourSeenVersion < settings.tourVersion) {
    openFeatureTour(true);
  } else if (settings && !settings.askedAutostart) {
    openAutostartAsk();
  }

  // ── 更新状态 ──────────────────────────────────────────────────────────
  // Rust 启动时已在后台自检过一次（失败或没有新版都静默）。这里先读缓存把红点
  // 补上，再监听自检结果事件 —— 自检通常比前端就绪慢，所以两条路都要走。
  try {
    updateInfo = await withBootRetry(() => invoke("update_state"), "update_state");
  } catch (e) {
    updateInfo = null;
  }
  applyUpdateState();

  await listen("update-available", (e) => {
    updateInfo = e.payload;
    applyUpdateState();
    // 只在启动自检发现新版本时提示一次；失败/无新版不会有这条事件
    showUpdateBanner();
  });

  await listen("update-progress", (e) => {
    const p = e.payload?.percent ?? 0;
    dlState.percent = p;
    if (dlState.running) setDownloadUi(p);
  });

  // 重复启动 → 主进程已把窗口唤回，这里补一个说明
  await listen("singleton-wake", () => {
    const modal = document.getElementById("singleton-modal");
    if (modal) modal.hidden = false;
  });

  // 迁移缓存目录时的进度：跨盘复制要几十秒，不能让人觉得卡死了
  await listen("cache-move", (e) => {
    const { done = 0, total = 0 } = e.payload || {};
    showMoveProgress(done, total);
  });

  // 迁移完成：弹自绘确认框，用户点「重启」后后端才重启
  await listen("cache-moved", (e) => {
    showCacheMoved(e.payload?.path || "");
  });

  // 增量：复制新内容时 Rust 推事件，直接插到顶部
  await listen("clipboard-update", (e) => {
    // **新内容必须同步进索引**。`items` 现在只由 `list_item_ids` 与本地删除维护，
    // 这里不补的话，刚复制的条目在全量索引里不存在 → 批量删除时 `askPurgeFiles`
    // 筛不到它 → 即使开了「同时删本地文件」也不会删、且没有提示
    // （与 e70a802 修的是同一类静默失效，只是从「字段没了」变成「索引没更新」）。
    const p = e.payload || {};
    if (p.id && !items.some((i) => i.id === p.id)) {
      items.unshift({ id: p.id, kind: p.kind || "text" });
    }
    // 列表本身仍交给窗口路径重取：去重命中时要重排到最前，用户停在中间时
    // 锚点会把正在看的那条钉在原地。80ms 节流，连发也只做一次。
    scheduleWindowRender();
  });

  // 后台保留策略到期清理：条目已经不在磁盘上了，列表必须跟着变，
  // 否则用户还能点开一条「已删除」的记录。走同一个节流重绘（keepScroll），
  // 正在看的内容不会被弹回顶部。
  await listen("history-pruned", (e) => {
    const removed = e.payload?.removed ?? 0;
    if (removed > 0) scheduleWindowRender();
  });
}

main();


// ── 条数上限：达到上限时给一次清理建议 ────────────────────────────────────
//
// 上限本身不在设置页暴露：它是一个「兜底闸」，正常用户碰不到，也不需要为它做
// 一次决策。真正需要知道的只有一件事 —— 历史条目多到会影响启动与内存时，弹一次
// 提示，由用户决定清不清（置顶与收藏豁免，不会被自动删）。
//
// 上限值存在配置里（`max_items`，默认 1 万，`0` = 不限），需要改可以手改
// config.json 或走 `set_max_items` 命令。

/// 已经弹过就不再弹（同一轮运行内）。
let limitPromptShown = false;

/// 检查是否超过上限，超过则弹清理建议。
///
/// 用前端的 `items.length` 作为条数：后端的 `LIMIT_STATE.count` 是上一次上限检查
/// 时记下的读数（每次复制才刷新），启动时可能还是 0。
async function checkHistoryLimit() {
  if (limitPromptShown) return;
  let st = null;
  try {
    st = await invoke("history_limit");
  } catch {
    return;
  }
  const max = Number(st?.max || 0);
  // 优先用后端计数：`items` 只是轻量索引，而且渲染后可能只剩「已加载页」——
  // 用它算会偏小，导致超上限却不弹提示（复核指出）。
  const count = st?.count != null ? Number(st.count) : items.length;
  if (!max || count <= max) return;
  // 用户点过「暂不清理」：7 天内不再打扰
  if (Number(st?.snoozeUntil || 0) > Date.now()) return;
  const modal = document.getElementById("limit-modal");
  if (!modal) return;
  limitPromptShown = true;
  document.getElementById("limit-modal-text").textContent =
    `已达上限：${count} / ${max} 条。` +
    `将删除最旧的 ${count - max} 条，置顶与收藏保留。此操作不可撤销。`;
  modal.hidden = false;
  void suggestAgeCleanup(count - max);
}

// 设置项与弹窗都用事件委托：设置页每次渲染都会重建那一行，委托才能活过重绘。
/// 上限提示里的「按建议清理」：找一个保留天数档，既能清掉超出量、又不至于
/// 清得太狠（档位从宽松到严格依次试，取第一个够用的）。
///
/// 数字由后端数（`count_older_than`），前端不自己算 —— 两处口径必须一致。
let suggestedAgeDays = 0;

async function suggestAgeCleanup(overflow) {
  const btn = document.getElementById("limit-by-age");
  if (!btn) return;
  btn.hidden = true;
  suggestedAgeDays = 0;
  for (const days of [7, 30, 90, 180, 365]) {
    let n = 0;
    try {
      n = Number(await invoke("count_older_than", { days })) || 0;
    } catch {
      return;
    }
    if (n >= overflow && n > 0) {
      suggestedAgeDays = days;
      btn.textContent = `清理 ${days} 天前的旧条目（${n} 条）`;
      btn.hidden = false;
      return;
    }
  }
}

document.addEventListener("click", async (e) => {
  const id = e.target?.id;
  if (id === "limit-by-age") {
    const modal = document.getElementById("limit-modal");
    if (modal) modal.hidden = true;
    const days = suggestedAgeDays;
    if (!days) return;
    let n = 0;
    try {
      n = Number(await invoke("delete_older_than", { days })) || 0;
    } catch (err) {
      toast("清理失败，请重试");
      return;
    }
    try {
      items = await invoke("list_item_ids");
      // 删完之后所有页都可能变了：不失效缓存的话，列表要切一次视图才刷新
      api.invalidate();
      render();
    } catch {
      /* 刷新失败不阻塞提示 */
    }
    toast(n > 0 ? `已清理 ${n} 条 ${days} 天前的条目` : "没有可清理的条目");
    return;
  }
  if (id === "btn-clean-by-age" || id === "btn-clean-age") {
    const modal = document.getElementById("age-clean-modal");
    if (!modal) return;
    await refreshAgeCleanPreview(modal);
    modal.hidden = false;
    return;
  }
  // 预设档位：填进输入框后重算预览，弹窗保持打开
  if (e.target?.classList?.contains("age-preset")) {
    const input = document.getElementById("clean-age-days");
    if (input) input.value = String(Number(e.target.dataset.days) || 30);
    const modal = document.getElementById("age-clean-modal");
    if (modal && !modal.hidden) await refreshAgeCleanPreview(modal);
    return;
  }
  // 自定义天数：改数字就重算预览
  if (id === "clean-age-days") {
    const modal = document.getElementById("age-clean-modal");
    if (modal && !modal.hidden) await refreshAgeCleanPreview(modal);
    return;
  }

  if (id === "age-clean-cancel") {
    const modal = document.getElementById("age-clean-modal");
    if (modal) modal.hidden = true;
    return;
  }
  if (id === "age-clean-confirm") {
    const modal = document.getElementById("age-clean-modal");
    const days = Number(modal?.dataset.days || 0);
    if (modal) modal.hidden = true;
    if (!days) return;
    let n = 0;
    try {
      n = Number(await invoke("delete_older_than", { days })) || 0;
    } catch (err) {
      toast("清理失败，请重试");
      return;
    }
    try {
      items = await invoke("list_item_ids");
      // 删完之后所有页都可能变了：不失效缓存的话，列表要切一次视图才刷新
      api.invalidate();
      render();
    } catch {
      /* 刷新失败不阻塞提示 */
    }
    toast(n > 0 ? `已清理 ${n} 条 ${days} 天前的条目` : "没有可清理的条目");
    return;
  }
  if (id !== "limit-confirm" && id !== "limit-snooze") return;
  const modal = document.getElementById("limit-modal");
  if (modal) modal.hidden = true;
  if (id === "limit-snooze") {
    try {
      await invoke("snooze_limit_warning", { days: 7 });
      toast("7 天内不再提示");
    } catch (err) {
      toast("未保存，请重试");
    }
    return;
  }
  let n = 0;
  try {
    n = await invoke("trim_history_to_limit");
  } catch (err) {
    toast("清理失败，请重试");
    return;
  }
  try {
    items = await invoke("list_item_ids");
    render();
  } catch {
    /* 列表刷新失败不阻塞提示 */
  }
  toast(n > 0 ? `已清理 ${n} 条` : "没有可清理的条目");
});

// 启动后查一次；之后每次复制（clipboard-update）再查
setTimeout(() => {
  void checkHistoryLimit();
}, 1500);
listen("clipboard-update", () => {
  void checkHistoryLimit();
});

/// 重算「按天数清理」弹窗里的预览条数。
async function refreshAgeCleanPreview(modal) {
  const days = Math.max(1, Math.floor(Number(document.getElementById("clean-age-days")?.value) || 30));
  let n = -1;
  try {
    n = Number(await invoke("count_older_than", { days })) || 0;
  } catch {
    n = -1;
  }
  const text = document.getElementById("age-clean-modal-text");
  if (text) {
    text.textContent =
      n < 0
        ? `将删除 ${days} 天前的条目。`
        : n === 0
          ? `没有 ${days} 天前的条目。`
          : `将删除 ${days} 天前的 ${n} 条，置顶与收藏按设置保留。此操作不可撤销。`;
  }
  modal.dataset.days = String(days);
}

// 自定义天数：改数字就重算预览（输入是 input 事件，不是 click）
document.addEventListener("input", (e) => {
  if (e.target?.id !== "clean-age-days") return;
  const modal = document.getElementById("age-clean-modal");
  if (modal && !modal.hidden) void refreshAgeCleanPreview(modal);
});
