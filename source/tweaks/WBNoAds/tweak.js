// 微博去广告增强 (WBNoAds) - jinsb 2.0 App 插件 ("app": "com.sina.weibo")
//
// v1.0.3（全部基于用户 iPhone iOS 27.0.1 实机 1.0.2 探针日志实装）：
//   1. 开屏与悬浮挂件（splash）：
//      - 实测 2026 签名：WBAdSdkFlashAdView(-initWithWindow:context:, -showAd, -reloadUIElementByAdInfo:, -didMoveToSuperview)
//      - WBReadRedPacketView(-initWithFrame:completeCount:), WBNavLotteryButton(-initWithFrame:) + 实时清理右上角已创建的 WBNavLotteryButton
//   2. 信息流全线程原生去广告（feedads）：
//      - 实测广告字段：WBStatus(adState=1, isAd=true, statusTypeName="广告") vs 正常帖(adState=0, isAd=false, type=null)
//      - 使用 jinsb 全线程原生 filter() 拦截 WBS3DataSource 实例方法（updateCardGroups: / setupWithConfig:datas: /
//        asyncLayout:fronzedDatas:operation:otherDataSrouce: / syncLayout:fronzedDatas:operation:otherDataSrouce:），
//        所有 keypath 逐层使用 CAST(..., "NSString") BEGINSWITH "<ClassName:" 守卫，全线程生效、零闪退、零卡顿。
//   3. 去除底部 Tab 栏「视频」（hideVideoTab）：
//      - 实测 iOS 27 液态玻璃下 WBTabBarOverlay 被系统隐藏，真正显示的是 TabBarRotateController 管理的原生 UITabBar
//        （UIKit._UITabBarItemPlatterView）。直接过滤 TabBarRotateController.viewControllers 移除 WBVideoChannelViewController，
//        并保留原列表以支持随时开关恢复，同时对 setSelectedIndex: 做越界保护。
//   4. 去除「超话」（hideSuperTopic）：
//      - 实测首页左上角「超话」为 WBHomeViewController.navigationItem.leftBarButtonItems 中 accessibilityLabel=="超话" 的 UIBarButtonItem，
//        直接从 leftBarButtonItems 移除（同时兼容底栏与信息流超话推荐卡片）。
//   5. 默认进入「最新微博」分组（defaultLatest）：
//      - 实测顶栏 WBNew2HomeNavTitleView 中包含 WBNewHomeNavTitleButton[推荐] 与 WBNewHomeNavTitleButton[最新微博]，
//        进入首页未选中「最新微博」时触发原生点击事件（每会话一次，不锁死手动切换）。

const VERSION = "1.0.3";
let logBudget = 300;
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

// ============================================================================
// 1. 常量返回类 Hook (always) — 全线程生效、零开销（全部经 1.0.2 实机签名核验）
// ============================================================================
const ALWAYS_GROUPS = {
  splash: [
    ["WBAdSdkFlashAdView", "initWithWindow:context:", 0],
    ["WBAdSdkFlashAdView", "showAd", 0],
    ["WBAdSdkFlashAdView", "reloadUIElementByAdInfo:", 0],
    ["WBReadRedPacketView", "initWithFrame:completeCount:", 0],
    ["WBNavLotteryButton", "initWithFrame:", 0],
  ],
  commentads: [
    ["WBContentHeaderTrendCell", "setupCellData:", 0],
  ],
};

// ============================================================================
// 2. 全线程原生 NSPredicate 信息流广告过滤 (filter) — 零跨线程冲突、零字典复制
//    所有属性访问前均通过实机核验的类名前缀守卫，绝不触发 NSUnknownKeyException。
// ============================================================================
const isClass = name => `CAST(SELF, "NSString") BEGINSWITH "<${name}:"`;
const isVarClass = (v, name) => `CAST(${v}, "NSString") BEGINSWITH "<${name}:"`;

function buildStatusAdClause(expr) {
  return (
    `${expr} != nil AND ${isVarClass(expr, "WBStatus")} AND (` +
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
    `(${isVarClass(vd, "WBS3FeedCardData")} OR ` +
    `${isVarClass(vd, "WBS3PicCellCardData")} OR ` +
    `${isVarClass(vd, "WBS3SpanCardViewData")})`;
  return `${vd} != nil AND ${vdGuard} AND (${buildStatusAdClause(`${vd}.status`)})`;
}

// 匹配 WBSCellCardGroup（cards -> WBS3FeedCard/Pic/Span -> viewData -> status）
const CARD_GROUP_KEEP =
  `(NOT (${isClass("WBSCellCardGroup")}) OR SUBQUERY(SELF.cards, $c, ` +
  `(${isVarClass("$c", "WBS3FeedCard")} OR ${isVarClass("$c", "WBS3PicCellCard")} OR ${isVarClass("$c", "WBS3CellSpanCard")}) ` +
  `AND ${buildViewDataAdClause("$c")}).@count == 0)`;

// 匹配 WBS3CategoryDummyGroupModel（subItems -> WBS3CategoryCellModel -> viewData -> status）
const DUMMY_GROUP_KEEP =
  `(NOT (${isClass("WBS3CategoryDummyGroupModel")}) OR SUBQUERY(SELF.subItems, $m, ` +
  `${isVarClass("$m", "WBS3CategoryCellModel")} AND ${buildViewDataAdClause("$m")}).@count == 0)`;

// 匹配直接传入的 WBS3CategoryCellModel 或 WBStatus
const DIRECT_MODEL_KEEP =
  `(NOT (${isClass("WBS3CategoryCellModel")}) OR NOT (${buildViewDataAdClause("SELF")})) AND ` +
  `(NOT (${isClass("WBStatus")}) OR NOT (${buildStatusAdClause("SELF")}))`;

const WBS3_FEED_KEEP = [CARD_GROUP_KEEP, DUMMY_GROUP_KEEP, DIRECT_MODEL_KEEP].join(" AND ");

const FILTER_GROUPS = {
  feedads: [
    ["WBS3DataSource", "updateCardGroups:", 0, WBS3_FEED_KEEP],
    ["WBS3DataSource", "asyncLayout:fronzedDatas:operation:otherDataSrouce:", 1, WBS3_FEED_KEEP],
    ["WBS3DataSource", "syncLayout:fronzedDatas:operation:otherDataSrouce:", 1, WBS3_FEED_KEEP],
    ["WBS3DataSource", "setupWithConfig:datas:", 1, WBS3_FEED_KEEP],
  ],
};

const switches = { splash: [], feedads: [], commentads: [] };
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

// 开屏广告兜底关闭
installHook("WBAdSdkFlashAdView", "didMoveToSuperview", (self, orig) => {
  orig();
  if (!pref("splash")) return;
  try {
    if (self.superview()) {
      self.setHidden_(true);
      if (self.respondsToSelector_("skipButtonPress:")) self.skipButtonPress_(null);
      else if (self.respondsToSelector_("closeAd:")) self.closeAd_(2);
      debugLog("closed WBAdSdkFlashAdView on didMoveToSuperview");
    }
  } catch (e) {}
});

// ============================================================================
// 3. 兼容层信息流与评论区广告 Hook（主线程安全）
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
    if (kept.length < arr.length) {
      debugLog(`WBFeedGroup.status dropped ${arr.length - kept.length}/${arr.length}`);
      return kept;
    }
  } catch (e) {}
  return arr;
});

installHook("WBCardListBaseItem", "pageCards", (self, orig) => {
  const arr = orig();
  if (!Array.isArray(arr) || !arr.length || (!pref("feedads") && !pref("hideSuperTopic"))) return arr;
  try {
    const kept = arr.filter(card => !shouldDropLegacyItem(card));
    if (kept.length < arr.length) {
      debugLog(`WBCardListBaseItem.pageCards dropped ${arr.length - kept.length}/${arr.length}`);
      return kept;
    }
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
    if (kept.length < arr.length) {
      debugLog(`WBPageMultiCardCard.subcards dropped ${arr.length - kept.length}/${arr.length}`);
      return kept;
    }
  } catch (e) {}
  return arr;
});

function filterCommentCellModels(arr, tag) {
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
    if (kept.length < arr.length) {
      debugLog(`${tag} dropped ${arr.length - kept.length} comment ad(s)`);
      return kept;
    }
  } catch (e) {}
  return arr;
}

installHook("WBContentBaseViewModel", "arrayCellModels", (self, orig) => {
  return filterCommentCellModels(orig(), "WBContentBaseViewModel");
});

installHook("WBCommentViewModel", "arrayCellModels", (self, orig) => {
  return filterCommentCellModels(orig(), "WBCommentViewModel");
});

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
// 4. 去除底部 Tab 栏「视频」（适配 iOS 27 原生液态玻璃 UITabBar + 兼容 WBTabBarOverlay）
// ============================================================================
const VIDEO_TAB_LABELS = new Set(["视频", "视频号", "小视频", "Video", "Videos"]);
const SUPERTOPIC_TAB_LABELS = new Set(["超话", "超话社区", "SuperTopic"]);

function collectViewText(view, depth) {
  if (!view || !view.__h || depth > 3) return [];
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
    if (view.respondsToSelector_("item")) {
      const it = view.item();
      if (it && it.__h) {
        if (it.respondsToSelector_("title")) push(it.title());
        if (it.respondsToSelector_("title4iOS7")) push(it.title4iOS7());
        if (it.respondsToSelector_("accessibilityLabel")) push(it.accessibilityLabel());
      }
    }
    const subs = view.respondsToSelector_("subviews") ? view.subviews() : null;
    if (Array.isArray(subs)) {
      for (const s of subs) {
        for (const t of collectViewText(s, depth + 1)) push(t);
      }
    }
  } catch (e) {}
  return texts;
}

function getRootTabController() {
  try {
    const UIApp = cls("UIApplication");
    if (!UIApp) return null;
    const wins = safeCall(UIApp.sharedApplication(), "windows") || [];
    for (const w of wins) {
      const root = safeCall(w, "rootViewController");
      if (!root || !root.__h) continue;
      if (root.respondsToSelector_("viewControllers") && root.respondsToSelector_("setViewControllers:animated:")) {
        const vcs = safeCall(root, "viewControllers");
        if (Array.isArray(vcs) && vcs.length >= 3) return root;
      }
    }
  } catch (e) {}
  return null;
}

function shouldHideTabVC(vc) {
  if (!vc || !vc.__h) return false;
  const top = safeCall(vc, "topViewController") || vc;
  const cn = safeClassName(top);
  const tbi = safeCall(vc, "tabBarItem");
  const title = String(safeCall(tbi, "title") || safeCall(vc, "title") || safeCall(top, "title") || "").trim();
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

function syncNativeTabBar(reason) {
  if (inSetTabVCs) return;
  const root = getRootTabController();
  if (!root) return;
  try {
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
      cur.every((vc, i) => vc && target[i] && vc.__h === target[i].__h);
    if (same) return;

    const curSel = safeCall(root, "selectedViewController");
    inSetTabVCs = true;
    try {
      root.setViewControllers_animated_(target, false);
      if (curSel && curSel.__h) {
        const newIdx = target.findIndex(vc => vc && vc.__h === curSel.__h);
        root.setSelectedIndex_(newIdx >= 0 ? newIdx : 0);
      }
    } finally {
      inSetTabVCs = false;
    }
    say(`WBNoAds: native tabBar synced (${base.length} -> ${target.length} tabs, ${reason})`);
  } catch (e) {
    debugLog(`syncNativeTabBar(${reason}) err: ${e}`);
  }
}

const tabCtrlClass = hasMethod("TabBarRotateController", "setViewControllers:animated:")
  ? "TabBarRotateController"
  : "WBTabBarController";

installHook(tabCtrlClass, "setViewControllers:animated:", (self, orig, vcs, anim) => {
  if (inSetTabVCs || !Array.isArray(vcs) || !vcs.length) {
    orig(vcs, anim);
    return;
  }
  savedFullTabVCs = vcs.slice();
  const kept = vcs.filter(vc => !shouldHideTabVC(vc));
  if (kept.length > 0 && kept.length < vcs.length) {
    debugLog(`${tabCtrlClass}.setViewControllers filtered ${vcs.length} -> ${kept.length}`);
    orig(kept, anim);
    return;
  }
  orig(vcs, anim);
});

installHook(tabCtrlClass, "setSelectedIndex:", (self, orig, idx) => {
  try {
    const vcs = safeCall(self, "viewControllers");
    if (Array.isArray(vcs) && vcs.length > 0) {
      const i = Number(idx);
      if (i >= vcs.length) {
        orig(vcs.length - 1);
        return;
      }
    }
  } catch (e) {}
  orig(idx);
});

// 兼容旧版未启用 iOS 27 原生底栏的 WBTabBarOverlay（静默去重日志）
const origOverlayFrame = new Map();
const hiddenOverlayBtns = new Set();
let overlayLoggedOnce = false;

function layoutCleanOverlay(container) {
  if (!container || !container.__h) return;
  try {
    if (safeCall(container, "isHidden")) return;
    const bounds = container.bounds();
    if (!Array.isArray(bounds) || bounds.length < 4 || bounds[2] < 100) return;
    const btns = safeCall(container, "buttons");
    if (!Array.isArray(btns) || !btns.length) return;

    const visible = [];
    let hiddenCount = 0;
    let restoredAny = false;
    for (const btn of btns) {
      if (!btn || !btn.__h) continue;
      const frame = btn.frame();
      if (!Array.isArray(frame) || frame.length < 4) continue;
      if (!origOverlayFrame.has(btn.__h)) origOverlayFrame.set(btn.__h, frame.slice());
      const saved = origOverlayFrame.get(btn.__h);
      const labels = collectViewText(btn, 0);
      const dropVideo = pref("hideVideoTab") && labels.some(s => VIDEO_TAB_LABELS.has(s));
      const dropST = pref("hideSuperTopic") && labels.some(s => SUPERTOPIC_TAB_LABELS.has(s));
      if (dropVideo || dropST) {
        btn.setHidden_(true);
        btn.setAlpha_(0);
        btn.setUserInteractionEnabled_(false);
        btn.setFrame_([-500, saved[1], 0, saved[3]]);
        hiddenOverlayBtns.add(btn.__h);
        hiddenCount++;
        if (!overlayLoggedOnce) {
          overlayLoggedOnce = true;
          debugLog(`WBTabBarOverlay hid [${labels.join("/")}]`);
        }
      } else {
        if (hiddenOverlayBtns.has(btn.__h)) {
          btn.setHidden_(false);
          btn.setAlpha_(1);
          btn.setUserInteractionEnabled_(true);
          hiddenOverlayBtns.delete(btn.__h);
          restoredAny = true;
        }
        visible.push({ btn, y: saved[1], h: saved[3], cur: frame, sortX: saved[0] });
      }
    }
    if ((hiddenCount > 0 || restoredAny) && visible.length > 0) {
      visible.sort((a, b) => a.sortX - b.sortX);
      const slotW = bounds[2] / visible.length;
      for (let i = 0; i < visible.length; i++) {
        const it = visible[i];
        const targetX = i * slotW;
        if (Math.abs(it.cur[0] - targetX) > 0.5 || Math.abs(it.cur[2] - slotW) > 0.5) {
          it.btn.setFrame_([targetX, it.y, slotW, it.h]);
        }
      }
    }
  } catch (e) {}
}

installHook("WBTabBarOverlay", "layoutSubviews", (self, orig) => {
  orig();
  layoutCleanOverlay(self);
});

// ============================================================================
// 5. 首页导航栏去除左上角「超话」与右上角抽奖按钮（基于实测 leftBarButtonItems）
// ============================================================================
let savedHomeLeftItems = null;
let savedHomeRightItems = null;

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

function isSuperTopicBarItem(item) {
  if (!item || !item.__h) return false;
  const al = String(safeCall(item, "accessibilityLabel") || "").trim();
  const title = String(safeCall(item, "title") || "").trim();
  if (al.includes("超话") || title.includes("超话")) return true;
  const cv = safeCall(item, "customView");
  if (cv && cv.__h) {
    const cn = safeClassName(cv);
    if (cn.includes("SuperTopic") || cn.includes("SuperGroup")) return true;
    if (collectViewText(cv, 0).some(t => t.includes("超话"))) return true;
  }
  return false;
}

function isLotteryBarItem(item) {
  if (!item || !item.__h) return false;
  const cv = safeCall(item, "customView");
  return !!(cv && cv.__h && safeClassName(cv).includes("WBNavLotteryButton"));
}

function syncHomeNavBar(homeVCOverride, reason) {
  try {
    const homeVC = homeVCOverride || getHomeVC();
    if (!homeVC || !homeVC.__h) return;
    const navItem = safeCall(homeVC, "navigationItem");
    if (!navItem || !navItem.__h) return;

    // 1. 左侧：去除「超话」UIBarButtonItem
    const curLeft = safeCall(navItem, "leftBarButtonItems") || [];
    if (!savedHomeLeftItems || curLeft.length > savedHomeLeftItems.length) {
      savedHomeLeftItems = curLeft.slice();
    }
    const wantHideST = !!pref("hideSuperTopic");
    const targetLeft = wantHideST
      ? savedHomeLeftItems.filter(it => !isSuperTopicBarItem(it))
      : savedHomeLeftItems.slice();

    const leftSame =
      curLeft.length === targetLeft.length &&
      curLeft.every((it, i) => it && targetLeft[i] && it.__h === targetLeft[i].__h);
    if (!leftSame) {
      navItem.setLeftBarButtonItems_animated_(targetLeft, false);
      if (targetLeft.length === 0 && navItem.respondsToSelector_("setLeftBarButtonItem:")) {
        navItem.setLeftBarButtonItem_(null);
      }
      debugLog(`homeVC leftBarButtonItems updated (${curLeft.length} -> ${targetLeft.length}, ${reason})`);
    }
    for (const it of savedHomeLeftItems) {
      if (isSuperTopicBarItem(it)) {
        const cv = safeCall(it, "customView");
        if (cv && cv.__h) {
          cv.setHidden_(wantHideST);
          cv.setAlpha_(wantHideST ? 0 : 1);
          cv.setUserInteractionEnabled_(!wantHideST);
        }
      }
    }

    // 2. 右侧：去除已存在的 WBNavLotteryButton（抽奖挂件，保留「菜单」按钮）
    const curRight = safeCall(navItem, "rightBarButtonItems") || [];
    if (!savedHomeRightItems || curRight.length > savedHomeRightItems.length) {
      savedHomeRightItems = curRight.slice();
    }
    const wantHideLottery = !!pref("splash");
    const targetRight = wantHideLottery
      ? savedHomeRightItems.filter(it => !isLotteryBarItem(it))
      : savedHomeRightItems.slice();

    const rightSame =
      curRight.length === targetRight.length &&
      curRight.every((it, i) => it && targetRight[i] && it.__h === targetRight[i].__h);
    if (!rightSame) {
      navItem.setRightBarButtonItems_animated_(targetRight, false);
      debugLog(`homeVC rightBarButtonItems updated (${curRight.length} -> ${targetRight.length}, ${reason})`);
    }
  } catch (e) {
    debugLog(`syncHomeNavBar(${reason}) err: ${e}`);
  }
}

// ============================================================================
// 6. 默认进入「最新微博」分组（基于实测 WBNewHomeNavTitleButton[最新微博]）
// ============================================================================
let didAutoSwitchLatest = false;

function trySwitchToLatestTab(reason) {
  if (!pref("defaultLatest") || didAutoSwitchLatest) return false;
  try {
    const btns = views("WBNewHomeNavTitleButton") || [];
    for (const btn of btns) {
      if (!btn || !btn.__h) continue;
      const lbls = collectViewText(btn, 0);
      if (lbls.some(t => t === "最新微博")) {
        if (safeCall(btn, "isSelected")) {
          didAutoSwitchLatest = true;
          debugLog(`defaultLatest(${reason}): already on 最新微博`);
          return true;
        }
        if (btn.respondsToSelector_("sendActionsForControlEvents:")) {
          btn.sendActionsForControlEvents_(64); // UIControlEventTouchUpInside
          didAutoSwitchLatest = true;
          say(`WBNoAds: switched to 最新微博 (${reason})`);
          return true;
        }
      }
    }
  } catch (e) {
    debugLog(`defaultLatest(${reason}) err: ${e}`);
  }
  return false;
}

installHook("WBHomeViewController", "setupNavigationBar", (self, orig) => {
  orig();
  after(0.1, () => syncHomeNavBar(self, "setupNavigationBar"));
});

installHook("WBHomeViewController", "viewDidAppear:", (self, orig, anim) => {
  orig(anim);
  after(0.2, () => {
    syncHomeNavBar(self, "viewDidAppear");
    syncNativeTabBar("viewDidAppear");
    if (pref("defaultLatest") && !didAutoSwitchLatest) {
      trySwitchToLatestTab("viewDidAppear");
    }
  });
});

// ============================================================================
// 7. 诊断探针（仅开启 probe 时运行：验证过滤后广告残留数、对象 description 前缀与底栏/顶栏状态）
// ============================================================================
let probeDone = false;

function runProbe(reason) {
  if (!pref("probe")) return;
  try {
    debugLog(`=== WBNoAds ${VERSION} probe (${reason}) ===`);

    const root = getRootTabController();
    if (root) {
      const vcs = safeCall(root, "viewControllers") || [];
      const names = vcs.map((vc, i) => `${i}:${safeClassName(safeCall(vc, "topViewController") || vc)}`);
      debugLog(`nativeTabs (${vcs.length}): [${names.join(" | ")}] sel=${safeCall(root, "selectedIndex")}`);
    }

    const homeVC = getHomeVC();
    if (homeVC) {
      const ni = safeCall(homeVC, "navigationItem");
      const l = (safeCall(ni, "leftBarButtonItems") || []).map(it => safeCall(it, "accessibilityLabel") || safeClassName(safeCall(it, "customView")));
      const r = (safeCall(ni, "rightBarButtonItems") || []).map(it => safeCall(it, "accessibilityLabel") || safeClassName(safeCall(it, "customView")));
      debugLog(`homeNav left=[${l.join(",")}] right=[${r.join(",")}]`);
    }

    // 检查 WBS3DataSource 当前全部组数量、广告残留数以及前 1 条的真实 description 前缀
    for (const lv of (views("UICollectionView") || [])) {
      const ds = safeCall(lv, "dataSource");
      if (!ds || !ds.__h || !safeClassName(ds).includes("WBS3")) continue;
      const inner = safeCall(safeCall(ds, "context"), "dataSource");
      if (!inner || !inner.__h) continue;
      const groups = safeCall(inner, "allGroups");
      if (!Array.isArray(groups) || !groups.length) continue;

      let adCount = 0;
      let printedDesc = false;
      for (const g of groups) {
        if (!g || !g.__h) continue;
        const cards = safeCall(g, "cards") || [];
        for (const c of cards) {
          const vd = safeCall(c, "viewData");
          const st = safeCall(vd, "status");
          if (!printedDesc && st && st.__h) {
            printedDesc = true;
            const gd = String(safeCall(g, "description") || "").slice(0, 36).replace(/\s+/g, " ");
            const cd = String(safeCall(c, "description") || "").slice(0, 36).replace(/\s+/g, " ");
            const vdd = String(safeCall(vd, "description") || "").slice(0, 36).replace(/\s+/g, " ");
            const sd = String(safeCall(st, "description") || "").slice(0, 36).replace(/\s+/g, " ");
            debugLog(`desc prefixes: group="${gd}" card="${cd}" vd="${vdd}" status="${sd}"`);
          }
          if (st && st.__h && isStrictAdObject(st, 0)) adCount++;
        }
      }
      debugLog(`WBS3DataSource.allGroups: total=${groups.length} adsLeft=${adCount}`);
      break;
    }
  } catch (e) {
    debugLog(`runProbe err: ${e}`);
  }
}

// ============================================================================
// 8. 开关同步与初始化
// ============================================================================
function applyPrefs() {
  for (const key in switches) {
    const on = !!pref(key);
    for (const turn of switches[key]) turn(on);
  }
  syncNativeTabBar("prefs");
  syncHomeNavBar(null, "prefs");
  if (pref("defaultLatest") && !didAutoSwitchLatest) {
    trySwitchToLatestTab("prefs");
  }
  if (pref("probe")) {
    if (!probeDone) {
      probeDone = true;
      after(1.5, () => runProbe("prefs"));
    }
  } else {
    probeDone = false;
  }
  debugLog(
    `prefs synced: splash=${!!pref("splash")} feedads=${!!pref("feedads")} commentads=${!!pref("commentads")} ` +
    `hideVideoTab=${!!pref("hideVideoTab")} hideSuperTopic=${!!pref("hideSuperTopic")} defaultLatest=${!!pref("defaultLatest")}`
  );
}

applyPrefs();
onPrefs(applyPrefs);

after(0.8, () => {
  syncNativeTabBar("init1");
  syncHomeNavBar(null, "init1");
  trySwitchToLatestTab("init1");
});

after(3.0, () => {
  syncNativeTabBar("init2");
  syncHomeNavBar(null, "init2");
  trySwitchToLatestTab("init2");
  if (pref("probe")) runProbe("init");
});

say(
  `WBNoAds ${VERSION} ready (always ${stats.alwaysOk}/${stats.alwaysOk + stats.alwaysMiss}, ` +
  `filter ${stats.filterOk}/${stats.filterOk + stats.filterMiss}, hook ${stats.hookOk}/${stats.hookOk + stats.hookMiss})`
);
