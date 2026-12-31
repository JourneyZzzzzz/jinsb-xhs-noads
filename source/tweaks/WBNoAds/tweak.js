// 微博去广告净化 (WBNoAds) - jinsb 2.0 App 插件 ("app": "com.sina.weibo")
//
// v2.0.0 框架层重构（摒弃表层定时补丁，全部下沉到 UIKit 系统框架与数据模型层）：
//   1. 首页「超话」与右上角红包（UINavigationItem 系统框架层原生 filter）：
//      - 直接对 UIKit 的 UINavigationItem 四个数组设置器启用全线程原生 NSPredicate filter()，
//        在 UIKit 提交渲染前同步过滤 accessibilityLabel=="超话" 与 WBNavLotteryButton/WBReadRedPacketView；
//        彻底根治从搜索返回首页「超话」一闪而过，且不再需要 viewDidAppear / setupNavigationBar 循环补丁。
//   2. 视频播放与视频信息流（彻底解决划到第 2 条卡死）：
//      - 彻底移除所有会破坏 UIKit/AutoLayout 不变量的 UIView initWithFrame: -> 0 强拦，
//        以及破坏播放器状态机的 updateWithDictionary: / _updateCurrentAdController 拦截；
//      - 仅保留实机核验的纯只读数据 Getter（WBVideoItem -instreamAds、WBVideoInstreamAdController 前/中/后贴片、
//        WBMultimediaBrowseViewController -wb_adPositionMark / -wb_adPromotionDic）；
//      - 彻底移除 every() 后台定时轮询，杜绝滑动时抢占主线程。
//   3. 开屏广告（0ms 窗口层拦截 + 原生跳过）：
//      - 注入瞬间（t=0）及 WBAdSdkNewRootViewController -setFlashAdView: / -viewWillAppear: 触发时，
//        立即调用 WBAdSdkFlashAdView -skipButtonPress: 并立刻隐藏独立的 WBAdSdkNewRootViewController 顶层窗口、
//        切回主窗口 keyWindow，零 1.2s 延迟、零透明挡层卡死。
//   4. 信息流广告（WBS3DataSource 全线程原生 filter，实机已验证 adsLeft=0、零闪退）。
//   5. 底部「视频」Tab：优先走 iOS 18+/27 原生 UITab.setHidden:（不改 viewControllers 索引，不破坏任何图标），
//      若当前微博未使用 UITab 则回退至受控 setViewControllers: 并记录 TabBar 诊断信息。

const VERSION = "2.0.3";
let logBudget = 240;
const say = msg => {
  if (logBudget > 0) {
    logBudget--;
    log(msg);
  }
};
const debugLog = msg => {
  if (pref("probe")) say(msg);
};

function hasMethod(classSpec, selector) {
  try {
    const isMeta = classSpec.startsWith("+");
    const className = isMeta || classSpec.startsWith("-") ? classSpec.slice(1) : classSpec;
    const c = cls(className);
    if (!c) return false;
    return isMeta ? !!c.respondsToSelector_(selector) : !!c.instancesRespondToSelector_(selector);
  } catch (e) {
    debugLog(`check ${classSpec} ${selector} failed: ${e}`);
    return false;
  }
}

function safeCall(obj, sel, ...args) {
  try {
    if (!obj || typeof obj !== "object" || !obj.__h) return null;
    if (!obj.respondsToSelector_(sel)) return null;
    const jsName = sel.replace(/:/g, "_");
    return obj[jsName](...args);
  } catch (e) {
    return null;
  }
}

function safeClassName(obj) {
  try {
    if (!obj || typeof obj !== "object" || !obj.__h) return "";
    return String(obj.class());
  } catch (e) {
    return "";
  }
}

function sameObj(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.__h && b.__h && a.__h === b.__h) return true;
  try {
    if (a.respondsToSelector_("isEqual:")) return !!a.isEqual_(b);
  } catch (e) {}
  return false;
}

// ============================================================================
// 1. 纯只读数据 Getter 拦截 (always) — 绝不拦任何 UIView initWithFrame: 或状态机方法
// ============================================================================
const ALWAYS_GROUPS = {
  splash: [
    ["WBAdManager", "scheduleLoadingServerAd", 0],
    ["WBAdManager", "loadHomeViewPullRefreshAdModel", 0],
  ],
  videoads: [
    ["WBVideoItem", "instreamAds", 0],
    ["WBVideoInstreamAdController", "preRollItems", 0],
    ["WBVideoInstreamAdController", "midRollItems", 0],
    ["WBVideoInstreamAdController", "postRollItems", 0],
    ["WBMultimediaBrowseViewController", "wb_adPositionMark", 0],
    ["WBMultimediaBrowseViewController", "wb_adPromotionDic", 0],
  ],
  commentads: [
    ["WBContentHeaderTrendCell", "setupCellData:", 0],
  ],
};

// ============================================================================
// 2. 系统框架层与数据层全线程原生 NSPredicate 过滤 (filter) — 0ms、全线程、零闪现
// ============================================================================
const isClass = name => `CAST(SELF, "NSString") BEGINSWITH "<${name}:"`;
const isVarClass = (v, name) => `CAST(${v}, "NSString") BEGINSWITH "<${name}:"`;
// 微博模型类（如 WBStatus）可能重写 -description，用 ObjC KVC 原生 .class.description 精确匹配类名
const isCls = name => `SELF.class.description == "${name}"`;
const isVarCls = (v, name) => `(${v} != nil AND ${v}.class.description == "${name}")`;

// 2A. 首页/发现/我 统一 WBS3 广告过滤（使用 .class.description，不受自定义 -description 影响）
function buildStatusAdClause(expr) {
  return (
    `${isVarCls(expr, "WBStatus")} AND (` +
    `${expr}.isAd == YES OR ${expr}.adState == 1 OR ` +
    `${expr}.statusTypeName CONTAINS "广告" OR ` +
    `${expr}.statusTypeName CONTAINS "廣告" OR ` +
    `${expr}.statusTypeName CONTAINS "推广" OR ` +
    `${expr}.statusTypeName CONTAINS "热推")`
  );
}

function buildViewDataAdClause(v) {
  const vd = `${v}.viewData`;
  const vdGuard =
    `(${isVarCls(vd, "WBS3FeedCardData")} OR ` +
    `${isVarCls(vd, "WBS3PicCellCardData")} OR ` +
    `${isVarCls(vd, "WBS3SpanCardViewData")})`;
  return (
    `${vdGuard} AND (` +
    `(${buildStatusAdClause(`${vd}.status`)}) OR ` +
    `(${buildStatusAdClause(`${vd}.timelineItem`)}))`
  );
}

// 发现/热搜页实测轮播横幅广告卡（finder_window_CardType:118）
function buildCellModelAdClause(v) {
  return (
    `${isVarCls(v, "WBS3CategoryCellModel")} AND (` +
    `(${buildViewDataAdClause(v)}) OR ` +
    `(${v}.itemId != nil AND ${v}.itemId BEGINSWITH "finder_window_CardType:118"))`
  );
}

const CARD_GROUP_KEEP =
  `(NOT (${isCls("WBSCellCardGroup")}) OR SUBQUERY(SELF.cards, $c, ` +
  `(${isVarCls("$c", "WBS3FeedCard")} OR ${isVarCls("$c", "WBS3PicCellCard")} OR ${isVarCls("$c", "WBS3CellSpanCard")}) ` +
  `AND ${buildViewDataAdClause("$c")}).@count == 0)`;

const DUMMY_GROUP_KEEP =
  `(NOT (${isCls("WBS3CategoryDummyGroupModel")}) OR SUBQUERY(SELF.subItems, $m, ` +
  `${buildCellModelAdClause("$m")}).@count == 0)`;

const DIRECT_MODEL_KEEP =
  `(NOT (${isCls("WBS3CategoryCellModel")}) OR NOT (${buildCellModelAdClause("SELF")})) AND ` +
  `(NOT (${isCls("WBStatus")}) OR NOT (${buildStatusAdClause("SELF")}))`;

const WBS3_FEED_KEEP = [CARD_GROUP_KEEP, DUMMY_GROUP_KEEP, DIRECT_MODEL_KEEP].join(" AND ");

// 对多子项分组（WBS3CategoryGroupModel 等）只过滤其 subItems 中的广告子项，绝不误删同组正常热搜
const WBS3_SUBITEM_KEEP = `NOT (${buildCellModelAdClause("SELF")})`;

// 2B. UIKit UINavigationItem 左侧去「超话」— 搜索返回首页 0ms 零闪现
const NAV_LEFT_KEEP =
  `(NOT (${isClass("UIBarButtonItem")}) OR (` +
  `(SELF.accessibilityLabel == nil OR SELF.accessibilityLabel != "超话") AND ` +
  `(SELF.customView == nil OR NOT (${isVarClass("SELF.customView", "WBSuperTopic")}))))`;

// 2C. UIKit UINavigationItem 右侧去红包/抽奖挂件 — 保留「菜单」按钮
const NAV_RIGHT_KEEP =
  `(NOT (${isClass("UIBarButtonItem")}) OR (` +
  `(SELF.accessibilityLabel == nil OR (` +
  `NOT (SELF.accessibilityLabel CONTAINS "红包") AND ` +
  `NOT (SELF.accessibilityLabel CONTAINS "抽奖"))) AND ` +
  `(SELF.customView == nil OR (` +
  `NOT (${isVarClass("SELF.customView", "WBNavLotteryButton")}) AND ` +
  `NOT (${isVarClass("SELF.customView", "WBReadRedPacketView")}) AND ` +
  `NOT (${isVarClass("SELF.customView", "WBVideoLuckyMoneyButton")})))))`;

const FILTER_GROUPS = {
  feedads: [
    ["WBS3DataSource", "updateCardGroups:", 0, WBS3_FEED_KEEP],
    ["WBS3DataSource", "asyncLayout:fronzedDatas:operation:otherDataSrouce:", 1, WBS3_FEED_KEEP],
    ["WBS3DataSource", "syncLayout:fronzedDatas:operation:otherDataSrouce:", 1, WBS3_FEED_KEEP],
    ["WBS3DataSource", "setupWithConfig:datas:", 1, WBS3_FEED_KEEP],
    ["WBS3DataProvider", "onDataFilter:allowCategorys:providerModel:providerModule:source:", 0, WBS3_FEED_KEEP],
    ["WBS3DataProvider", "onDataChange:toStreamModel:withProviderModel:providerModule:source:", 0, WBS3_FEED_KEEP],
    ["WBS3DataProvider", "onDataChange:toListController:withProviderModel:providerModule:source:", 0, WBS3_FEED_KEEP],
    ["WBS3DataProvider", "onDataChangeNew:toListController:withProviderModel:providerModule:source:", 0, WBS3_FEED_KEEP],
    ["WBSquareStreamDataProvider", "onDataChange:toStreamModel:withProviderModel:providerModule:source:", 0, WBS3_FEED_KEEP],
    ["WBMyTabDataProvider", "handelData:streamData:source:type:", 0, WBS3_FEED_KEEP],
    ["WBMyTabDataProvider", "onDataChange:toListController:WithModule:source:andType:", 0, WBS3_FEED_KEEP],
    ["WBS3CategoryGroupModel", "setSubItems:", 0, WBS3_SUBITEM_KEEP],
    ["WBS3CategoryGridGroupModel", "setSubItems:", 0, WBS3_SUBITEM_KEEP],
    ["WBS3CategoryStreamGroupModel", "setSubItems:", 0, WBS3_SUBITEM_KEEP],
    ["WBS3CategoryDummyGroupModel", "setSubItems:", 0, WBS3_SUBITEM_KEEP],
  ],
  hideSuperTopic: [
    ["UINavigationItem", "setLeftBarButtonItems:", 0, NAV_LEFT_KEEP],
    ["UINavigationItem", "setLeftBarButtonItems:animated:", 0, NAV_LEFT_KEEP],
  ],
  splash: [
    ["UINavigationItem", "setRightBarButtonItems:", 0, NAV_RIGHT_KEEP],
    ["UINavigationItem", "setRightBarButtonItems:animated:", 0, NAV_RIGHT_KEEP],
  ],
};

const switches = { splash: [], feedads: [], videoads: [], commentads: [], hideSuperTopic: [] };
const stats = { alwaysOk: 0, alwaysMiss: 0, filterOk: 0, filterMiss: 0, hookOk: 0, hookMiss: 0 };

for (const key in ALWAYS_GROUPS) {
  for (const [classSpec, sel, val] of ALWAYS_GROUPS[key]) {
    if (hasMethod(classSpec, sel)) {
      switches[key].push(always(classSpec, sel, val));
      stats.alwaysOk++;
    } else {
      stats.alwaysMiss++;
      debugLog(`miss always ${classSpec} ${sel}`);
    }
  }
}

for (const key in FILTER_GROUPS) {
  for (const [classSpec, sel, argIdx, pred] of FILTER_GROUPS[key]) {
    if (hasMethod(classSpec, sel)) {
      switches[key].push(filter(classSpec, sel, argIdx, pred));
      stats.filterOk++;
    } else {
      stats.filterMiss++;
      debugLog(`miss filter ${classSpec} ${sel}`);
    }
  }
}

function installHook(classSpec, sel, fn) {
  if (!hasMethod(classSpec, sel)) {
    stats.hookMiss++;
    debugLog(`miss hook ${classSpec} ${sel}`);
    return false;
  }
  if (hook(classSpec, sel, fn)) {
    stats.hookOk++;
    return true;
  }
  stats.hookMiss++;
  return false;
}

// ============================================================================
// 3. 开屏广告窗口层 0ms 秒隐 + 原生跳过（绝不阻断初始化，绝不留透明挡层）
// ============================================================================
function getMainAppWindow() {
  try {
    const UIApp = cls("UIApplication");
    if (!UIApp) return null;
    const wins = safeCall(UIApp.sharedApplication(), "windows") || [];
    for (const w of wins) {
      const root = safeCall(w, "rootViewController");
      if (!root || !root.__h) continue;
      if (root.respondsToSelector_("viewControllers") && root.respondsToSelector_("setViewControllers:animated:")) {
        const vcs = safeCall(root, "viewControllers");
        if (Array.isArray(vcs) && vcs.length >= 3) return w;
      }
    }
  } catch (e) {}
  return null;
}

function getRootTabController() {
  const w = getMainAppWindow();
  return w ? safeCall(w, "rootViewController") : null;
}

function dismissSplashAd(reason) {
  if (!pref("splash")) return;
  try {
    let dismissed = false;
    const UIApp = cls("UIApplication");
    if (UIApp) {
      const wins = safeCall(UIApp.sharedApplication(), "windows") || [];
      for (const w of wins) {
        if (!w || !w.__h) continue;
        const rvc = safeCall(w, "rootViewController");
        if (!rvc || !rvc.__h) continue;
        if (safeClassName(rvc) === "WBAdSdkNewRootViewController") {
          const fv = safeCall(rvc, "flashAdView");
          if (fv && fv.__h) {
            if (fv.respondsToSelector_("skipButtonPress:")) fv.skipButtonPress_(null);
            else if (fv.respondsToSelector_("closeAd:")) fv.closeAd_(2);
          }
          if (!safeCall(w, "isHidden")) {
            w.setHidden_(true);
            w.setAlpha_(0);
            w.setUserInteractionEnabled_(false);
            dismissed = true;
          }
        }
      }
    }
    const flashViews = views("WBAdSdkFlashAdView") || [];
    for (const fv of flashViews) {
      if (!fv || !fv.__h) continue;
      if (fv.respondsToSelector_("skipButtonPress:")) fv.skipButtonPress_(null);
      else if (fv.respondsToSelector_("closeAd:")) fv.closeAd_(2);
      const w = safeCall(fv, "window");
      if (w && w.__h && safeClassName(safeCall(w, "rootViewController")) === "WBAdSdkNewRootViewController") {
        if (!safeCall(w, "isHidden")) {
          w.setHidden_(true);
          w.setAlpha_(0);
          w.setUserInteractionEnabled_(false);
          dismissed = true;
        }
      }
    }
    if (dismissed) {
      const mainWin = getMainAppWindow();
      if (mainWin && mainWin.respondsToSelector_("makeKeyAndVisible")) {
        mainWin.makeKeyAndVisible();
      }
      debugLog(`dismissed splash overlay (${reason})`);
    }
  } catch (e) {}
}

installHook("WBAdSdkNewRootViewController", "setFlashAdView:", (self, orig, fv) => {
  orig(fv);
  if (!pref("splash")) return;
  after(0.0, () => dismissSplashAd("setFlashAdView"));
});

installHook("WBAdSdkNewRootViewController", "viewWillAppear:", (self, orig, anim) => {
  orig(anim);
  if (!pref("splash")) return;
  after(0.0, () => dismissSplashAd("splashViewWillAppear"));
});

installHook("WBAdSdkFlashAdView", "splashAdDidShow", (self, orig) => {
  orig();
  if (!pref("splash")) return;
  after(0.0, () => dismissSplashAd("splashAdDidShow"));
});

// ============================================================================
// 4. 兼容层信息流与评论区广告 Hook（主线程安全）
// ============================================================================
const AD_TYPE_RE = /(?:广告|廣告|热推|熱推|推广)/;
const SUPER_TOPIC_CARD_RE = /(?:超话里的好友|你可能感兴趣的超话|热门超话|推荐超话)/;

function isStrictAdObject(obj, depth) {
  if (!obj || typeof obj !== "object" || !obj.__h || depth > 2) return false;
  try {
    if (obj.respondsToSelector_("isAd") && !!obj.isAd()) return true;
    if (obj.respondsToSelector_("adState") && Number(obj.adState()) === 1) return true;
    if (obj.respondsToSelector_("statusTypeName")) {
      const t = obj.statusTypeName();
      if (typeof t === "string" && AD_TYPE_RE.test(t)) return true;
    }
    if (obj.respondsToSelector_("status") && isStrictAdObject(obj.status(), depth + 1)) return true;
    if (obj.respondsToSelector_("timelineItem") && isStrictAdObject(obj.timelineItem(), depth + 1)) return true;
  } catch (e) {}
  return false;
}

function isStrictSuperTopicCard(obj) {
  if (!obj || typeof obj !== "object" || !obj.__h) return false;
  try {
    if (obj.respondsToSelector_("cardTypeName")) {
      const ctn = obj.cardTypeName();
      if (typeof ctn === "string" && SUPER_TOPIC_CARD_RE.test(ctn)) return true;
    }
    if (obj.respondsToSelector_("itemid")) {
      const iid = String(obj.itemid() || "");
      if (iid.includes("infeed_may_interest_in") || iid.includes("feed_-_invite")) return true;
    }
    if (obj.respondsToSelector_("desc")) {
      const d = obj.desc();
      if (typeof d === "string" && SUPER_TOPIC_CARD_RE.test(d)) return true;
    }
  } catch (e) {}
  return false;
}

function shouldDropLegacyItem(item) {
  if (pref("feedads") && isStrictAdObject(item, 0)) return true;
  if (pref("hideSuperTopic") && isStrictSuperTopicCard(item)) return true;
  return false;
}

installHook("WBFeedGroup", "status", (self, orig) => {
  const arr = orig();
  if (!Array.isArray(arr) || !arr.length || (!pref("feedads") && !pref("hideSuperTopic"))) return arr;
  try {
    const kept = arr.filter(item => !shouldDropLegacyItem(item));
    if (kept.length < arr.length) return kept;
  } catch (e) {}
  return arr;
});

installHook("WBCardListBaseItem", "pageCards", (self, orig) => {
  const arr = orig();
  if (!Array.isArray(arr) || !arr.length || (!pref("feedads") && !pref("hideSuperTopic"))) return arr;
  try {
    const kept = arr.filter(card => !shouldDropLegacyItem(card));
    if (kept.length < arr.length) return kept;
  } catch (e) {}
  return arr;
});

installHook("WBPageMultiCardCard", "subcards", (self, orig) => {
  const arr = orig();
  if (!Array.isArray(arr) || !arr.length || !pref("feedads")) return arr;
  try {
    const kept = arr.filter(card => {
      if (!card || !card.__h) return true;
      if (safeClassName(card) === "WBPageSingleTextCard" && card.respondsToSelector_("promotion")) {
        const p = card.promotion();
        if (p !== null && p !== undefined) return false;
      }
      return !shouldDropLegacyItem(card);
    });
    if (kept.length < arr.length) return kept;
  } catch (e) {}
  return arr;
});

function filterCommentCellModels(arr) {
  if (!Array.isArray(arr) || !arr.length || !pref("commentads")) return arr;
  try {
    const kept = arr.filter(m => {
      if (!m || !m.__h) return true;
      const cname = safeClassName(m);
      if (cname === "WBTrendCommentCellData" || cname.includes("AdComment") || cname.includes("TrendAd")) {
        return false;
      }
      return !isStrictAdObject(m, 0);
    });
    if (kept.length < arr.length) return kept;
  } catch (e) {}
  return arr;
}

installHook("WBContentBaseViewModel", "arrayCellModels", (self, orig) => filterCommentCellModels(orig()));
installHook("WBCommentViewModel", "arrayCellModels", (self, orig) => filterCommentCellModels(orig()));

installHook("+WBContentHeaderTrendCell", "cellHeightWithCellData:", (self, orig, data) => {
  if (pref("commentads")) return 0;
  return orig(data);
});

installHook("WBTrendCommentCell", "setupCellData:", (self, orig, data) => {
  orig(data);
  if (!pref("commentads")) return;
  try {
    self.setHidden_(true);
    self.setClipsToBounds_(true);
  } catch (e) {}
});

// ============================================================================
// 5. 底部 Tab 栏「视频」隐藏（优先 iOS 18+/27 原生 UITab.setHidden:，不破坏索引）
// ============================================================================
const VIDEO_TAB_LABELS = new Set(["视频", "视频号", "小视频", "Video", "Videos"]);
const SUPERTOPIC_TAB_LABELS = new Set(["超话", "超话社区", "SuperTopic"]);

function tabKey(vc) {
  if (!vc || !vc.__h) return "";
  const top = safeCall(vc, "topViewController") || vc;
  return safeClassName(top) || safeClassName(vc);
}

function shouldHideTabVC(vc) {
  if (!vc || !vc.__h) return false;
  const cn = tabKey(vc);
  const tbi = safeCall(vc, "tabBarItem");
  const title = String(safeCall(tbi, "title") || safeCall(vc, "title") || "").trim();
  if (pref("hideVideoTab")) {
    if (cn === "WBVideoChannelViewController" || cn.includes("VideoChannel") || VIDEO_TAB_LABELS.has(title)) {
      return true;
    }
  }
  if (pref("hideSuperTopic")) {
    if (cn.includes("SuperTopic") || SUPERTOPIC_TAB_LABELS.has(title)) {
      return true;
    }
  }
  return false;
}

let savedFullTabVCs = null;
let inSetTabVCs = false;
let tabMode = "none";

function trySyncViaModernUITabs(root, reason) {
  const tabs = safeCall(root, "tabs");
  if (!Array.isArray(tabs) || tabs.length < 4) return false;
  let changed = false;
  for (const tab of tabs) {
    if (!tab || !tab.__h || !tab.respondsToSelector_("setHidden:")) continue;
    const title = String(safeCall(tab, "title") || "").trim();
    const id = String(safeCall(tab, "identifier") || "").trim();
    const vc = safeCall(tab, "viewController");
    const hide =
      (pref("hideVideoTab") && (VIDEO_TAB_LABELS.has(title) || id.includes("video") || shouldHideTabVC(vc))) ||
      (pref("hideSuperTopic") && (SUPERTOPIC_TAB_LABELS.has(title) || id.includes("supertopic")));
    const curHidden = !!safeCall(tab, "isHidden");
    if (curHidden !== hide) {
      tab.setHidden_(hide);
      changed = true;
    }
  }
  tabMode = "UITab";
  if (changed) say(`WBNoAds: native UITab.hidden synced (${tabs.length} tabs, ${reason})`);
  return true;
}

function syncNativeTabBar(reason) {
  if (inSetTabVCs) return;
  const root = getRootTabController();
  if (!root) return;
  try {
    // 优先尝试 iOS 18+/27 原生 UITab API（绝不改动 viewControllers 索引，消息图标零受损）
    if (trySyncViaModernUITabs(root, reason)) return;

    const cur = safeCall(root, "viewControllers");
    if (!Array.isArray(cur) || !cur.length) return;
    if (!savedFullTabVCs || cur.length > savedFullTabVCs.length) {
      savedFullTabVCs = cur.slice();
    }
    const base = savedFullTabVCs;
    const target = base.filter(vc => !shouldHideTabVC(vc));
    if (!target.length) return;

    const same =
      cur.length === target.length &&
      cur.every((vc, i) => sameObj(vc, target[i]) || tabKey(vc) === tabKey(target[i]));
    if (same) return;

    const curSel = safeCall(root, "selectedViewController");
    const curSelKey = tabKey(curSel);
    inSetTabVCs = true;
    try {
      root.setViewControllers_animated_(target, false);
      if (curSel && curSel.__h) {
        const newIdx = target.findIndex(vc => sameObj(vc, curSel) || tabKey(vc) === curSelKey);
        root.setSelectedIndex_(newIdx >= 0 ? newIdx : 0);
      }
    } finally {
      inSetTabVCs = false;
    }
    tabMode = "viewControllers";
    say(`WBNoAds: native tabBar synced (${base.length} -> ${target.length} tabs, ${reason})`);
  } catch (e) {
    debugLog(`syncNativeTabBar(${reason}) err: ${e}`);
  }
}

const tabCtrlClass = hasMethod("TabBarRotateController", "setViewControllers:animated:")
  ? "TabBarRotateController"
  : "WBTabBarController";

installHook(tabCtrlClass, "setViewControllers:animated:", (self, orig, vcs, anim) => {
  if (inSetTabVCs || tabMode === "UITab" || !Array.isArray(vcs) || !vcs.length) {
    orig(vcs, anim);
    return;
  }
  savedFullTabVCs = vcs.slice();
  const kept = vcs.filter(vc => !shouldHideTabVC(vc));
  if (kept.length > 0 && kept.length < vcs.length) {
    orig(kept, anim);
    return;
  }
  orig(vcs, anim);
});

installHook(tabCtrlClass, "setSelectedIndex:", (self, orig, idx) => {
  try {
    const vcs = safeCall(self, "viewControllers");
    if (Array.isArray(vcs) && vcs.length > 0 && Number(idx) >= vcs.length) {
      orig(vcs.length - 1);
      return;
    }
  } catch (e) {}
  orig(idx);
});

// ============================================================================
// 6. 首次注入一次性清扫首页导航栏（之后全部交由 UINavigationItem 原生 filter 零闪现接管）
// ============================================================================
function getHomeVC() {
  try {
    const root = getRootTabController();
    if (!root) return null;
    const vcs = safeCall(root, "viewControllers") || [];
    for (const vc of vcs) {
      const top = safeCall(vc, "topViewController") || vc;
      if (safeClassName(top) === "WBHomeViewController") return top;
    }
  } catch (e) {}
  return null;
}

function flushExistingHomeNavBar() {
  try {
    const homeVC = getHomeVC();
    if (!homeVC || !homeVC.__h) return;
    const navItem = safeCall(homeVC, "navigationItem");
    if (!navItem || !navItem.__h) return;
    // 重新写入一次即可让 UINavigationItem 的原生 filter() 同步生效（处理注入前已创建的按钮）
    const left = safeCall(navItem, "leftBarButtonItems");
    if (Array.isArray(left) && left.length) {
      navItem.setLeftBarButtonItems_animated_(left, false);
    }
    const right = safeCall(navItem, "rightBarButtonItems");
    if (Array.isArray(right) && right.length) {
      navItem.setRightBarButtonItems_animated_(right, false);
    }
  } catch (e) {}
}

// ============================================================================
// 7. 默认进入「最新微博」分组
// ============================================================================
let didAutoSwitchLatest = false;

function collectViewText(view, depth) {
  if (!view || !view.__h || depth > 2) return [];
  const texts = [];
  const push = v => {
    if (typeof v === "string") {
      const s = v.trim();
      if (s && !texts.includes(s)) texts.push(s);
    }
  };
  try {
    if (view.respondsToSelector_("titleForState:")) push(view.titleForState_(0));
    if (view.respondsToSelector_("currentTitle")) push(view.currentTitle());
    if (view.respondsToSelector_("accessibilityLabel")) push(view.accessibilityLabel());
    if (view.respondsToSelector_("text")) push(view.text());
    const subs = view.respondsToSelector_("subviews") ? view.subviews() : null;
    if (Array.isArray(subs)) {
      for (const s of subs) {
        for (const t of collectViewText(s, depth + 1)) push(t);
      }
    }
  } catch (e) {}
  return texts;
}

function trySwitchToLatestTab(reason) {
  if (!pref("defaultLatest") || didAutoSwitchLatest) return false;
  try {
    const btns = views("WBNewHomeNavTitleButton") || [];
    for (const btn of btns) {
      if (!btn || !btn.__h) continue;
      if (collectViewText(btn, 0).some(t => t === "最新微博")) {
        if (safeCall(btn, "isSelected")) {
          didAutoSwitchLatest = true;
          return true;
        }
        if (btn.respondsToSelector_("sendActionsForControlEvents:")) {
          btn.sendActionsForControlEvents_(64);
          didAutoSwitchLatest = true;
          say(`WBNoAds: switched to 最新微博 (${reason})`);
          return true;
        }
      }
    }
  } catch (e) {}
  return false;
}

// ============================================================================
// 8. 一次性无轮询框架探针（仅 probe=1 时运行一次：排查消息图标根因 + 视频流数据源）
// ============================================================================
function dumpMatchingMethods(label, obj, pattern, limit) {
  try {
    if (!obj || !obj.__h || !obj.respondsToSelector_("_shortMethodDescription")) return;
    const desc = String(obj._shortMethodDescription() || "");
    const hits = [];
    for (const line of desc.split("\n")) {
      const s = line.trim();
      if ((s.startsWith("-") || s.startsWith("+")) && pattern.test(s)) {
        hits.push(s.replace(/\s+/g, " "));
        if (hits.length >= (limit || 14)) break;
      }
    }
    if (hits.length) debugLog(`methods ${label}: ${hits.join(" | ")}`);
  } catch (e) {}
}

// 抽出可复用的 WBS3 可见列表诊断函数（首页和发现/热搜页各最多运行一次，零轮询）
function probeVisibleWBS3Lists(tag) {
  try {
    let wbs3Idx = 0;
    for (const lv of (views("UICollectionView") || [])) {
      const ds = safeCall(lv, "dataSource");
      const dsName = safeClassName(ds);
      if (!ds || !ds.__h) continue;
      const win = safeCall(lv, "window");
      const vis = !!(win && win.__h && !safeCall(lv, "isHidden"));
      if (!dsName.includes("WBS3")) {
        if (vis && tag !== "home") {
          debugLog(`${tag} list lv=${safeClassName(lv)} ds=${dsName}`);
          dumpMatchingMethods(dsName, ds, /(?:data|Data|item|Item|card|Card|ad|Ad|group|Group|hot|Hot|search|Search|set|update)/, 12);
        }
        continue;
      }
      const inner = safeCall(safeCall(ds, "context"), "dataSource");
      const dp = safeCall(inner, "dataProvider");
      const groups = safeCall(inner, "allGroups") || [];
      debugLog(
        `${tag} WBS3[${wbs3Idx}] vis=${vis} lv=${safeClassName(lv)} ds=${dsName} ` +
        `inner=${safeClassName(inner)} dp=${safeClassName(dp)} groups=${groups.length}`
      );
      if (wbs3Idx === 0 || vis) {
        if (dp && dp.__h) {
          dumpMatchingMethods(
            safeClassName(dp),
            dp,
            /(?:data|Data|item|Item|group|Group|status|Status|ad|Ad|parse|Parse|insert|append|update|set|feed|Feed|model|Model)/,
            16
          );
        }
        if (groups.length) {
          const g0 = groups[0];
          const g0Subs = safeCall(g0, "subItems") || [];
          debugLog(`${tag} WBS3[${wbs3Idx}] g0=${safeClassName(g0)} subItems=${g0Subs.length} totalGroups=${groups.length}`);
          const seenTypes = new Set();
          let adHits = 0;
          let detailPrinted = 0;
          for (let gi = 0; gi < Math.min(groups.length, 15); gi++) {
            const g = groups[gi];
            const subs = safeCall(g, "subItems") || [];
            for (let si = 0; si < Math.min(subs.length, 6); si++) {
              const m = subs[si];
              if (!m || !m.__h) continue;
              const vd = safeCall(m, "viewData");
              const st = safeCall(vd, "status") || safeCall(vd, "timelineItem");
              const iid = safeCall(m, "itemId") || "";
              const sig = `${safeClassName(g)}>${safeClassName(m)}>${safeClassName(vd)}>${safeClassName(st)}`;
              if (!seenTypes.has(sig) && seenTypes.size < 8) seenTypes.add(sig);
              if (st && st.__h) {
                const adS = safeCall(st, "adState");
                const isa = safeCall(st, "isAd");
                const stn = safeCall(st, "statusTypeName");
                const pr = safeCall(st, "promotion");
                if (isa || Number(adS) > 0 || stn || pr) {
                  adHits++;
                  if (adHits <= 3) {
                    let predKeep = "?";
                    try {
                      const P = cls("NSPredicate");
                      if (P) {
                        const prd = P.predicateWithFormat_(WBS3_FEED_KEEP);
                        predKeep = String(!!prd.evaluateWithObject_(g));
                      }
                    } catch (e) {
                      predKeep = `err:${e}`;
                    }
                    const stDesc = String(safeCall(st, "description") || "").slice(0, 28).replace(/\s+/g, " ");
                    debugLog(`${tag} WBS3[${wbs3Idx}] AD g[${gi}].s[${si}] adS=${adS} isAd=${isa} t=${stn} predKeep=${predKeep} stDesc="${stDesc}"`);
                  }
                }
              } else if (detailPrinted < 6 && (tag === "square" || tag === "mine")) {
                // 对发现/热搜与「我」的非 WBStatus 卡片，只读取顶层短标识，绝不整拷贝大字典
                const vdName = safeClassName(vd);
                const ctn = safeCall(vd, "cardTypeName") || safeCall(vd, "title") || safeCall(vd, "desc") || "";
                const ct = safeCall(vd, "cardType") || safeCall(m, "category") || safeCall(m, "type") || "";
                const extra = safeCall(vd, "adInfo") || safeCall(vd, "promotion") || safeCall(vd, "isAd") || "";
                detailPrinted++;
                debugLog(`${tag} WBS3[${wbs3Idx}] g[${gi}].s[${si}] m=${safeClassName(m)} vd=${vdName} iid=${String(iid).slice(0, 28)} ct=${ct} t=${String(ctn).slice(0, 24)} ex=${!!extra}`);
              }
            }
          }
          debugLog(`${tag} WBS3[${wbs3Idx}] subTypes=[${Array.from(seenTypes).join(" ; ")}] adHits=${adHits}`);
        }
        if (vis && lv.respondsToSelector_("visibleCells")) {
          const vcells = lv.visibleCells() || [];
          const vcInfo = vcells.slice(0, 6).map(cell => {
            const card = safeCall(cell, "card");
            const vd = safeCall(card, "viewData");
            const st = safeCall(vd, "status") || safeCall(vd, "timelineItem");
            const tagTxt = st && st.__h
              ? `adS=${safeCall(st, "adState")},isAd=${safeCall(st, "isAd")},t=${safeCall(st, "statusTypeName")},pr=${!!safeCall(st, "promotion")}`
              : `noSt`;
            return `${safeClassName(cell)}/${safeClassName(card)}/${safeClassName(vd)}(${tagTxt})`;
          });
          if (vcInfo.length) debugLog(`${tag} WBS3[${wbs3Idx}] visibleCells: ${vcInfo.join(" | ")}`);
        }
      }
      wbs3Idx++;
    }
    if (tag !== "home") {
      for (const tv of (views("UITableView") || [])) {
        const win = safeCall(tv, "window");
        if (!win || !win.__h || safeCall(tv, "isHidden")) continue;
        const ds = safeCall(tv, "dataSource");
        const dsName = safeClassName(ds);
        if (!dsName) continue;
        debugLog(`${tag} table lv=${safeClassName(tv)} ds=${dsName}`);
        dumpMatchingMethods(dsName, ds, /(?:data|Data|card|Card|ad|Ad|item|Item|section|Section|group|Group|cell|Cell)/, 12);
        const vcells = safeCall(tv, "visibleCells") || [];
        const tInfo = vcells.slice(0, 6).map(c => safeClassName(c));
        if (tInfo.length) debugLog(`${tag} table cells: ${tInfo.join(", ")}`);
      }
    }
  } catch (e) {
    debugLog(`probeVisibleWBS3Lists(${tag}) err: ${e}`);
  }
}

function runOneShotProbe() {
  if (!pref("probe")) return;
  try {
    debugLog(`=== WBNoAds ${VERSION} one-shot probe ===`);
    const root = getRootTabController();
    if (root) {
      const modernTabs = safeCall(root, "tabs") || [];
      const tb = safeCall(root, "tabBar");
      const tbItems = safeCall(tb, "items") || [];
      debugLog(`tabRoot=${safeClassName(root)} mode=${tabMode} modernTabs=${modernTabs.length} tbItems=${tbItems.length}`);
    }

    const homeVC = getHomeVC();
    if (homeVC) {
      const ni = safeCall(homeVC, "navigationItem");
      const l = (safeCall(ni, "leftBarButtonItems") || []).map(it => `${safeCall(it, "accessibilityLabel") || ""}:${safeClassName(safeCall(it, "customView"))}`);
      const r = (safeCall(ni, "rightBarButtonItems") || []).map(it => `${safeCall(it, "accessibilityLabel") || ""}:${safeClassName(safeCall(it, "customView"))}`);
      debugLog(`homeNav left=[${l.join(",")}] right=[${r.join(",")}]`);
    }

    probeVisibleWBS3Lists("home");
  } catch (e) {
    debugLog(`probe err: ${e}`);
  }
}

// 仅 probe=1 时安装一次性发现/热搜页与「我」页探针（零轮询，各只运行一次）
let squareProbed = false;
if (pref("probe") && hasMethod("WBSSquareViewController", "viewDidAppear:")) {
  installHook("WBSSquareViewController", "viewDidAppear:", (self, orig, anim) => {
    orig(anim);
    if (squareProbed || !pref("probe")) return;
    squareProbed = true;
    after(0.8, () => {
      debugLog(`=== WBNoAds ${VERSION} square/hotsearch probe ===`);
      probeVisibleWBS3Lists("square");
    });
  });
}

let mineProbed = false;
if (pref("probe") && hasMethod("WBMyTabViewController", "viewDidAppear:")) {
  installHook("WBMyTabViewController", "viewDidAppear:", (self, orig, anim) => {
    orig(anim);
    if (mineProbed || !pref("probe")) return;
    mineProbed = true;
    after(0.4, () => {
      debugLog(`=== WBNoAds ${VERSION} mine probe ===`);
      probeVisibleWBS3Lists("mine");
    });
  });
}

// 仅 probe=1 时安装一次性视频流数据源探针（绝无轮询，仅在用户首次打开视频流时打印一次 dataProvider）
let videoStreamProbed = false;
if (pref("probe") && hasMethod("WBSMediaStreamRecommendViewManager", "streamDidLoad:")) {
  installHook("WBSMediaStreamRecommendViewManager", "streamDidLoad:", (self, orig, arg) => {
    orig(arg);
    if (videoStreamProbed || !pref("probe")) return;
    videoStreamProbed = true;
    after(0.2, () => {
      try {
        const dp = safeCall(self, "dataProvider");
        if (dp && dp.__h) {
          debugLog(`videoStream dataProvider=${safeClassName(dp)} arg=${safeClassName(arg)}`);
          dumpMatchingMethods(safeClassName(dp), dp, /(?:ad|Ad|item|Item|video|Video|list|List|data|Data|model|Model|insert|append|update|set)/, 14);
        }
      } catch (e) {}
    });
  });
}

// ============================================================================
// 9. 开关同步与初始化（零轮询定时器）
// ============================================================================
function applyPrefs() {
  for (const key in switches) {
    const on = !!pref(key);
    for (const turn of switches[key]) turn(on);
  }
  dismissSplashAd("startup");
  syncNativeTabBar("prefs");
  flushExistingHomeNavBar();
  if (pref("defaultLatest") && !didAutoSwitchLatest) {
    trySwitchToLatestTab("prefs");
  }
  debugLog(
    `prefs synced: splash=${!!pref("splash")} feedads=${!!pref("feedads")} videoads=${!!pref("videoads")} ` +
    `commentads=${!!pref("commentads")} hideVideoTab=${!!pref("hideVideoTab")} hideSuperTopic=${!!pref("hideSuperTopic")} ` +
    `defaultLatest=${!!pref("defaultLatest")}`
  );
}

applyPrefs();
onPrefs(applyPrefs);

after(0.5, () => {
  dismissSplashAd("init1");
  syncNativeTabBar("init1");
  flushExistingHomeNavBar();
  trySwitchToLatestTab("init1");
});

after(2.2, () => {
  dismissSplashAd("init2");
  flushExistingHomeNavBar();
  trySwitchToLatestTab("init2");
  if (pref("probe")) runOneShotProbe();
});

say(
  `WBNoAds ${VERSION} ready (always ${stats.alwaysOk}/${stats.alwaysOk + stats.alwaysMiss}, ` +
  `filter ${stats.filterOk}/${stats.filterOk + stats.filterMiss}, hook ${stats.hookOk}/${stats.hookOk + stats.hookMiss})`
);
