// 微博去广告增强 (WBNoAds) - jinsb 2.0 App 插件 ("app": "com.sina.weibo")
//
// v1.0.4 更新（针对 v1.0.3 真机反馈修复）：
//   1. 修复「消息 Tab 丢图标」：
//      - 移除视频 Tab 后「消息」从索引 3 移至索引 2，WBTabBarController.setViewControllers:animated: 会重置槽位 2 的图标。
//      - 现于 setViewControllers 前按 VC 句柄快照每个 tabBarItem 的 image / selectedImage / image4iOS7 / selectedImage4iOS7 / title，
//        切换后（含 commitItemChanges 与延时兜底）自动无损恢复，确保 4 个 Tab 图标齐全。
//   2. 修复「右上角红包还在」：
//      - 除移除 WBHomeViewController.navigationItem.rightBarButtonItems 中的 WBNavLotteryButton 外，
//        同时隐藏其 customView，并实时扫除/Hook WBNavLotteryButton、WBReadRedPacketView、WBVideoLuckyMoneyButton 的
//        didMoveToWindow 与 layoutSubviews，防止微博重新显示或二次插入。
//   3. 新增视频贴片与视频流广告拦截（videoads 独立开关）：
//      - 接入经微博头文件核验的 WBVideoItem(-instreamAds)、WBVideoInstreamAdItem(-updateWithDictionary:)、
//        WBVideoInstreamAdPluginView(-visibilityWithPlaybackState:presentationState:/-_updateCurrentAdController)、
//        WBVideoInstreamAdController(-preRollItems/-midRollItems/-postRollItems)、WBVideoLuckyMoneyButton(-initWithFrame:)。
//      - probe 模式新增视频页/视频流控制器与数据源自动探测（打开视频并划动时抓出 2026 版视频信息流真实类与广告字段）。

const VERSION = "1.0.4";
let logBudget = 320;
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
// 1. 常量返回类 Hook (always) — 全线程生效、零开销
// ============================================================================
const ALWAYS_GROUPS = {
  splash: [
    ["WBAdSdkFlashAdView", "initWithWindow:context:", 0],
    ["WBAdSdkFlashAdView", "showAd", 0],
    ["WBAdSdkFlashAdView", "reloadUIElementByAdInfo:", 0],
    ["WBReadRedPacketView", "initWithFrame:completeCount:", 0],
    ["WBNavLotteryButton", "initWithFrame:", 0],
    ["WBVideoLuckyMoneyButton", "initWithFrame:", 0],
  ],
  videoads: [
    ["WBVideoItem", "instreamAds", 0],
    ["WBVideoInstreamAdItem", "updateWithDictionary:", 0],
    ["WBVideoInstreamAdPluginView", "visibilityWithPlaybackState:presentationState:", 0],
    ["WBVideoInstreamAdPluginView", "_updateCurrentAdController", 0],
    ["WBVideoInstreamAdController", "preRollItems", 0],
    ["WBVideoInstreamAdController", "midRollItems", 0],
    ["WBVideoInstreamAdController", "postRollItems", 0],
    ["WBAdVideoCacheManager", "triggerDownload", 0],
    ["WBAdVideoCacheManager", "cacheForVideoAd:", 0],
  ],
  commentads: [
    ["WBContentHeaderTrendCell", "setupCellData:", 0],
  ],
};

// ============================================================================
// 2. 全线程原生 NSPredicate 信息流广告过滤 (filter)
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

const CARD_GROUP_KEEP =
  `(NOT (${isClass("WBSCellCardGroup")}) OR SUBQUERY(SELF.cards, $c, ` +
  `(${isVarClass("$c", "WBS3FeedCard")} OR ${isVarClass("$c", "WBS3PicCellCard")} OR ${isVarClass("$c", "WBS3CellSpanCard")}) ` +
  `AND ${buildViewDataAdClause("$c")}).@count == 0)`;

const DUMMY_GROUP_KEEP =
  `(NOT (${isClass("WBS3CategoryDummyGroupModel")}) OR SUBQUERY(SELF.subItems, $m, ` +
  `${isVarClass("$m", "WBS3CategoryCellModel")} AND ${buildViewDataAdClause("$m")}).@count == 0)`;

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

const switches = { splash: [], feedads: [], videoads: [], commentads: [] };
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
// 3. 开屏广告、右上角红包/抽奖按钮及视频红包挂件彻底隐藏
// ============================================================================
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

const hiddenFloatingAds = new Set();

function hideFloatingView(v, hide) {
  if (!v || !v.__h) return;
  try {
    if (hide) {
      v.setHidden_(true);
      v.setAlpha_(0);
      v.setUserInteractionEnabled_(false);
      hiddenFloatingAds.add(v.__h);
    } else if (hiddenFloatingAds.has(v.__h)) {
      v.setHidden_(false);
      v.setAlpha_(1);
      v.setUserInteractionEnabled_(true);
      hiddenFloatingAds.delete(v.__h);
    }
  } catch (e) {}
}

function sweepFloatingAds() {
  const hideSplash = !!pref("splash");
  const hideVideo = !!pref("videoads");
  for (const cname of ["WBNavLotteryButton", "WBReadRedPacketView"]) {
    try {
      for (const v of (views(cname) || [])) hideFloatingView(v, hideSplash);
    } catch (e) {}
  }
  try {
    for (const v of (views("WBVideoLuckyMoneyButton") || [])) hideFloatingView(v, hideSplash || hideVideo);
  } catch (e) {}
}

for (const cname of ["WBNavLotteryButton", "WBReadRedPacketView", "WBVideoLuckyMoneyButton"]) {
  const prefCheck = cname === "WBVideoLuckyMoneyButton"
    ? () => !!(pref("splash") || pref("videoads"))
    : () => !!pref("splash");
  if (hasMethod(cname, "didMoveToWindow")) {
    installHook(cname, "didMoveToWindow", (self, orig) => {
      orig();
      if (prefCheck()) hideFloatingView(self, true);
    });
  }
  if (hasMethod(cname, "layoutSubviews")) {
    installHook(cname, "layoutSubviews", (self, orig) => {
      orig();
      if (prefCheck()) hideFloatingView(self, true);
    });
  }
}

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
// 5. 去除底部 Tab 栏「视频」并保留/恢复所有剩余 Tab 图标（修复「消息」无图标）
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
const savedTabItemMeta = new Map();

function snapshotTabItems(vcs) {
  if (!Array.isArray(vcs)) return;
  for (const vc of vcs) {
    if (!vc || !vc.__h) continue;
    const tbi = safeCall(vc, "tabBarItem");
    if (!tbi || !tbi.__h) continue;
    const img = safeCall(tbi, "image") || safeCall(tbi, "image4iOS7");
    const selImg = safeCall(tbi, "selectedImage") || safeCall(tbi, "selectedImage4iOS7");
    const title = safeCall(tbi, "title") || safeCall(tbi, "title4iOS7");
    const prev = savedTabItemMeta.get(vc.__h) || {};
    savedTabItemMeta.set(vc.__h, {
      image: img || prev.image || null,
      selectedImage: selImg || prev.selectedImage || null,
      title: title || prev.title || null,
    });
  }
}

function restoreTabBarIcons(vcs) {
  if (!Array.isArray(vcs)) return;
  for (const vc of vcs) {
    if (!vc || !vc.__h) continue;
    const meta = savedTabItemMeta.get(vc.__h);
    if (!meta) continue;
    const tbi = safeCall(vc, "tabBarItem");
    if (!tbi || !tbi.__h) continue;
    try {
      const curImg = safeCall(tbi, "image");
      const curSel = safeCall(tbi, "selectedImage");
      const curTitle = safeCall(tbi, "title");
      if (!curImg && meta.image && tbi.respondsToSelector_("setImage:")) {
        tbi.setImage_(meta.image);
      }
      if (!curSel && meta.selectedImage && tbi.respondsToSelector_("setSelectedImage:")) {
        tbi.setSelectedImage_(meta.selectedImage);
      }
      if ((!curTitle || !String(curTitle).length) && meta.title && tbi.respondsToSelector_("setTitle:")) {
        tbi.setTitle_(meta.title);
      }
    } catch (e) {}
  }
}

function syncNativeTabBar(reason) {
  if (inSetTabVCs) return;
  const root = getRootTabController();
  if (!root) return;
  try {
    const cur = safeCall(root, "viewControllers");
    if (!Array.isArray(cur) || !cur.length) return;
    snapshotTabItems(cur);
    if (!savedFullTabVCs || cur.length > savedFullTabVCs.length) {
      savedFullTabVCs = cur.slice();
    }
    const base = savedFullTabVCs;
    const target = base.filter(vc => !shouldHideTabVC(vc));
    if (!target.length) return;

    const same =
      cur.length === target.length &&
      cur.every((vc, i) => vc && target[i] && vc.__h === target[i].__h);
    if (same) {
      restoreTabBarIcons(cur);
      return;
    }

    const curSel = safeCall(root, "selectedViewController");
    inSetTabVCs = true;
    try {
      root.setViewControllers_animated_(target, false);
      restoreTabBarIcons(target);
      if (curSel && curSel.__h) {
        const newIdx = target.findIndex(vc => vc && vc.__h === curSel.__h);
        root.setSelectedIndex_(newIdx >= 0 ? newIdx : 0);
      }
    } finally {
      inSetTabVCs = false;
    }
    after(0.15, () => restoreTabBarIcons(target));
    after(0.6, () => restoreTabBarIcons(target));
    say(`WBNoAds: native tabBar synced (${base.length} -> ${target.length} tabs, ${reason})`);
  } catch (e) {
    debugLog(`syncNativeTabBar(${reason}) err: ${e}`);
  }
}

const tabCtrlClass = hasMethod("TabBarRotateController", "setViewControllers:animated:")
  ? "TabBarRotateController"
  : "WBTabBarController";

installHook(tabCtrlClass, "setViewControllers:animated:", (self, orig, vcs, anim) => {
  if (Array.isArray(vcs) && vcs.length) snapshotTabItems(vcs);
  if (inSetTabVCs || !Array.isArray(vcs) || !vcs.length) {
    orig(vcs, anim);
    restoreTabBarIcons(vcs);
    return;
  }
  savedFullTabVCs = vcs.slice();
  const kept = vcs.filter(vc => !shouldHideTabVC(vc));
  if (kept.length > 0 && kept.length < vcs.length) {
    debugLog(`${tabCtrlClass}.setViewControllers filtered ${vcs.length} -> ${kept.length}`);
    orig(kept, anim);
    restoreTabBarIcons(kept);
    return;
  }
  orig(vcs, anim);
  restoreTabBarIcons(vcs);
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

if (hasMethod("WBTabBarController", "commitItemChanges")) {
  installHook("WBTabBarController", "commitItemChanges", (self, orig) => {
    orig();
    restoreTabBarIcons(safeCall(self, "viewControllers"));
  });
}

// ============================================================================
// 6. 首页导航栏去除左上角「超话」与右上角红包/抽奖按钮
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
  const al = String(safeCall(item, "accessibilityLabel") || "").trim();
  if (al.includes("红包") || al.includes("抽奖") || al.includes("签到")) return true;
  const cv = safeCall(item, "customView");
  if (!cv || !cv.__h) return false;
  const cn = safeClassName(cv);
  return cn.includes("Lottery") || cn.includes("RedPacket") || cn.includes("LuckyMoney") || cn.includes("Checkin");
}

function syncHomeNavBar(homeVCOverride, reason) {
  try {
    const homeVC = homeVCOverride || getHomeVC();
    if (!homeVC || !homeVC.__h) return;
    const navItem = safeCall(homeVC, "navigationItem");
    if (!navItem || !navItem.__h) return;

    // 左侧：去除「超话」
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

    // 右侧：去除右上角红包/抽奖挂件（保留「菜单」按钮）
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
    for (const it of savedHomeRightItems) {
      if (isLotteryBarItem(it)) {
        hideFloatingView(safeCall(it, "customView"), wantHideLottery);
      }
    }
  } catch (e) {
    debugLog(`syncHomeNavBar(${reason}) err: ${e}`);
  }
}

// ============================================================================
// 7. 默认进入「最新微博」分组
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
          btn.sendActionsForControlEvents_(64);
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
  after(0.1, () => {
    syncHomeNavBar(self, "setupNavigationBar");
    sweepFloatingAds();
  });
});

installHook("WBHomeViewController", "viewWillAppear:", (self, orig, anim) => {
  orig(anim);
  syncHomeNavBar(self, "viewWillAppear");
  sweepFloatingAds();
});

installHook("WBHomeViewController", "viewDidAppear:", (self, orig, anim) => {
  orig(anim);
  after(0.2, () => {
    syncHomeNavBar(self, "viewDidAppear");
    syncNativeTabBar("viewDidAppear");
    sweepFloatingAds();
    if (pref("defaultLatest") && !didAutoSwitchLatest) {
      trySwitchToLatestTab("viewDidAppear");
    }
  });
});

// ============================================================================
// 8. 诊断探针（验证 Tab 图标、右上角按钮、首页广告过滤，并动态探测视频播放器与视频信息流类）
// ============================================================================
let probeTick = 0;
const dumpedVideoClasses = new Set();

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

function getActiveTopVC() {
  try {
    const root = getRootTabController();
    let vc = root ? (safeCall(root, "selectedViewController") || root) : null;
    for (let hops = 0; vc && vc.__h && hops < 8; hops++) {
      const pres = safeCall(vc, "presentedViewController");
      if (pres && pres.__h) { vc = pres; continue; }
      const top = safeCall(vc, "topViewController");
      if (top && top.__h && top.__h !== vc.__h) { vc = top; continue; }
      break;
    }
    return vc;
  } catch (e) {
    return null;
  }
}

function runProbe(reason, videoOnly) {
  if (!pref("probe")) return;
  try {
    if (!videoOnly) {
      debugLog(`=== WBNoAds ${VERSION} probe (${reason}) ===`);
      const root = getRootTabController();
      if (root) {
        const vcs = safeCall(root, "viewControllers") || [];
        const info = vcs.map((vc, i) => {
          const top = safeCall(vc, "topViewController") || vc;
          const tbi = safeCall(vc, "tabBarItem");
          const t = safeCall(tbi, "title") || "";
          const hasI = !!safeCall(tbi, "image");
          const hasS = !!safeCall(tbi, "selectedImage");
          return `${i}:${safeClassName(top)}(${t},img=${hasI},sel=${hasS})`;
        });
        debugLog(`tabs(${vcs.length}): ${info.join(" | ")}`);
      }

      const homeVC = getHomeVC();
      if (homeVC) {
        const ni = safeCall(homeVC, "navigationItem");
        const l = (safeCall(ni, "leftBarButtonItems") || []).map(it => `${safeCall(it, "accessibilityLabel") || ""}:${safeClassName(safeCall(it, "customView"))}`);
        const r = (safeCall(ni, "rightBarButtonItems") || []).map(it => `${safeCall(it, "accessibilityLabel") || ""}:${safeClassName(safeCall(it, "customView"))}`);
        debugLog(`homeNav left=[${l.join(",")}] right=[${r.join(",")}]`);
      }

      // 抓右上角 y<120 && x>240 的可见按钮，确认右上角红包真实类名
      const rightTop = [];
      for (const b of (views("UIButton") || [])) {
        if (!b || !b.__h || safeCall(b, "isHidden")) continue;
        const win = safeCall(b, "window");
        if (!win || !win.__h) continue;
        const f = b.respondsToSelector_("convertRect:toView:") ? b.convertRect_toView_(b.bounds(), null) : safeCall(b, "frame");
        if (!Array.isArray(f) || f[1] > 120 || f[1] < 0 || f[0] < 220 || f[2] < 8) continue;
        rightTop.push(`${safeClassName(b)}[${collectViewText(b, 0).join("/")}]@${Math.round(f[0])},${Math.round(f[1])}`);
      }
      if (rightTop.length) debugLog(`topRightVisible: ${rightTop.join(" ; ")}`);

      // 检查首页 WBS3DataSource 过滤结果与 description 前缀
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
          for (const c of (safeCall(g, "cards") || [])) {
            const vd = safeCall(c, "viewData");
            const st = safeCall(vd, "status");
            if (!printedDesc && st && st.__h) {
              printedDesc = true;
              const gd = String(safeCall(g, "description") || "").slice(0, 34).replace(/\s+/g, " ");
              const cd = String(safeCall(c, "description") || "").slice(0, 34).replace(/\s+/g, " ");
              const vdd = String(safeCall(vd, "description") || "").slice(0, 34).replace(/\s+/g, " ");
              const sd = String(safeCall(st, "description") || "").slice(0, 34).replace(/\s+/g, " ");
              debugLog(`desc: g="${gd}" c="${cd}" vd="${vdd}" st="${sd}"`);
            }
            if (st && st.__h && isStrictAdObject(st, 0)) adCount++;
          }
        }
        debugLog(`WBS3DataSource.allGroups: total=${groups.length} adsLeft=${adCount}`);
        break;
      }
    }

    // 视频页 / 视频信息流探测（在打开视频或划视频流时自动打印真实控制器、数据源和广告视图类名）
    const activeVC = getActiveTopVC();
    const avName = safeClassName(activeVC);
    if (avName && /(?:Video|Story|Tiny|Stream|Feed|Media|Player)/i.test(avName) && avName !== "WBHomeViewController") {
      if (!dumpedVideoClasses.has(avName)) {
        dumpedVideoClasses.add(avName);
        debugLog(`videoScreen VC=${avName}`);
        dumpMatchingMethods(avName, activeVC, /(?:ad|Ad|item|Item|video|Video|data|Data|model|Model|list|List|stream|Stream|insert|append|set|add)/, 14);
      }
      for (const lv of (views("UICollectionView") || []).concat(views("UITableView") || [])) {
        const ds = safeCall(lv, "dataSource");
        const dsName = safeClassName(ds);
        if (!dsName || dsName === "WBS3CollectionViewManager" || dumpedVideoClasses.has("DS:" + dsName)) continue;
        if (/(?:Video|Story|Tiny|Stream|Player|Media|Ad|WBSV)/i.test(dsName) || /(?:Video|Story|Tiny|Stream)/i.test(safeClassName(lv))) {
          dumpedVideoClasses.add("DS:" + dsName);
          debugLog(`videoList ${safeClassName(lv)} ds=${dsName}`);
          dumpMatchingMethods(dsName, ds, /(?:ad|Ad|item|Item|video|Video|status|Status|data|Data|model|Model|set|add|insert|append|update)/, 16);
        }
      }
      // 探测视频页上名称含 Ad / Promo / Sponsor 的视图
      const adViews = [];
      for (const v of (views("UIView") || [])) {
        const cn = safeClassName(v);
        if (/(?:Video.*Ad|Ad.*Video|Instream|PreRoll|MidRoll|AdPlugin|AdCard|AdBanner|LuckyMoney|RedPacket)/i.test(cn)) {
          if (!adViews.includes(cn)) adViews.push(cn);
        }
      }
      if (adViews.length) debugLog(`videoAdViews: ${adViews.slice(0, 10).join(", ")}`);
    }
  } catch (e) {
    debugLog(`runProbe err: ${e}`);
  }
}

// ============================================================================
// 9. 开关同步与初始化
// ============================================================================
function applyPrefs() {
  for (const key in switches) {
    const on = !!pref(key);
    for (const turn of switches[key]) turn(on);
  }
  syncNativeTabBar("prefs");
  syncHomeNavBar(null, "prefs");
  sweepFloatingAds();
  if (pref("defaultLatest") && !didAutoSwitchLatest) {
    trySwitchToLatestTab("prefs");
  }
  if (pref("probe")) {
    probeTick = 0;
    dumpedVideoClasses.clear();
  }
  debugLog(
    `prefs synced: splash=${!!pref("splash")} feedads=${!!pref("feedads")} videoads=${!!pref("videoads")} ` +
    `commentads=${!!pref("commentads")} hideVideoTab=${!!pref("hideVideoTab")} hideSuperTopic=${!!pref("hideSuperTopic")} ` +
    `defaultLatest=${!!pref("defaultLatest")}`
  );
}

applyPrefs();
onPrefs(applyPrefs);

after(0.8, () => {
  syncNativeTabBar("init1");
  syncHomeNavBar(null, "init1");
  sweepFloatingAds();
  trySwitchToLatestTab("init1");
});

after(3.0, () => {
  syncNativeTabBar("init2");
  syncHomeNavBar(null, "init2");
  sweepFloatingAds();
  trySwitchToLatestTab("init2");
  if (pref("probe")) runProbe("init", false);
});

const stopVideoProbe = every(5, () => {
  if (!pref("probe")) return;
  if (++probeTick > 10) {
    stopVideoProbe();
    return;
  }
  runProbe(`tick${probeTick}`, true);
});

say(
  `WBNoAds ${VERSION} ready (always ${stats.alwaysOk}/${stats.alwaysOk + stats.alwaysMiss}, ` +
  `filter ${stats.filterOk}/${stats.filterOk + stats.filterMiss}, hook ${stats.hookOk}/${stats.hookOk + stats.hookMiss})`
);
