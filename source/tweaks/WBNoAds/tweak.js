// 微博去广告增强 (WBNoAds) - jinsb 2.0 App 插件 ("app": "com.sina.weibo")
//
// v1.0.6 根治「打开直接卡死」（由 1.0.5 探针实锤）：
//   - 1.0.5 探针直接抓到卡住时顶层窗口为全屏开屏控制器 WBAdSdkNewRootViewController（持有 flashAdView）。
//   - 此前对 WBAdSdkFlashAdView 的 initWithWindow:context: / showAd / reloadUIElementByAdInfo: 使用 always(..., 0)
//     强行打断了开屏广告生命周期，导致开屏回调永不触发、WBAdSdkNewRootViewController 的透明全屏 UIWindow 一直压在微博上方吃掉所有触摸。
//   - 现彻底移除 WBAdSdkFlashAdView 的 3 个 always 强拦，改在实机核验的 -splashAdDidShow / -didMoveToSuperview 触发后
//     调用微博原生 -skipButtonPress: 正常关闭开屏并销毁开屏窗口，附带 WBAdSdkNewRootViewController 滞留窗口兜底隐藏，绝不再挡触摸。

const VERSION = "1.0.6";
let logBudget = 260;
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
// 1. 常量返回类 Hook (always) — 全线程生效、零开销（全部经 2026 实机命中核验）
// ============================================================================
const ALWAYS_GROUPS = {
  splash: [
    ["WBReadRedPacketView", "initWithFrame:completeCount:", 0],
    ["WBNavLotteryButton", "initWithFrame:", 0],
    ["WBVideoLuckyMoneyButton", "initWithFrame:", 0],
  ],
  videoads: [
    ["WBVideoItem", "instreamAds", 0],
    ["WBVideoInstreamAdItem", "updateWithDictionary:", 0],
    ["WBVideoInstreamAdPluginView", "_updateCurrentAdController", 0],
    ["WBVideoInstreamAdController", "preRollItems", 0],
    ["WBVideoInstreamAdController", "midRollItems", 0],
    ["WBVideoInstreamAdController", "postRollItems", 0],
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
// 3. 开屏广告安全跳过（调用原生 skipButtonPress: 销毁 WBAdSdkNewRootViewController 窗口，绝不留透明挡层）
// ============================================================================
function dismissSplashAd(reason) {
  if (!pref("splash")) return;
  try {
    const flashViews = views("WBAdSdkFlashAdView") || [];
    for (const fv of flashViews) {
      if (!fv || !fv.__h) continue;
      if (fv.respondsToSelector_("skipButtonPress:")) {
        fv.skipButtonPress_(null);
        debugLog(`skipped WBAdSdkFlashAdView (${reason})`);
      } else if (fv.respondsToSelector_("closeAd:")) {
        fv.closeAd_(2);
        debugLog(`closed WBAdSdkFlashAdView (${reason})`);
      }
    }
    after(0.25, () => {
      try {
        if (!pref("splash")) return;
        const UIApp = cls("UIApplication");
        if (!UIApp) return;
        const wins = safeCall(UIApp.sharedApplication(), "windows") || [];
        for (const w of wins) {
          if (!w || !w.__h || safeCall(w, "isHidden")) continue;
          const rvc = safeCall(w, "rootViewController");
          if (!rvc || !rvc.__h) continue;
          if (safeClassName(rvc) === "WBAdSdkNewRootViewController") {
            const fv = safeCall(rvc, "flashAdView");
            if (fv && fv.__h && fv.respondsToSelector_("skipButtonPress:")) {
              fv.skipButtonPress_(null);
            }
            after(0.15, () => {
              try {
                if (!safeCall(w, "isHidden")) {
                  w.setHidden_(true);
                  w.setUserInteractionEnabled_(false);
                  debugLog(`force-hid stuck WBAdSdkNewRootViewController window (${reason})`);
                }
              } catch (e) {}
            });
          }
        }
      } catch (e) {}
    });
  } catch (e) {}
}

installHook("WBAdSdkFlashAdView", "splashAdDidShow", (self, orig) => {
  orig();
  if (!pref("splash")) return;
  after(0.02, () => dismissSplashAd("splashAdDidShow"));
});

installHook("WBAdSdkFlashAdView", "didMoveToSuperview", (self, orig) => {
  orig();
  if (!pref("splash")) return;
  after(0.05, () => dismissSplashAd("didMoveToSuperview"));
});

function hideFloatingView(v, hide) {
  if (!v || !v.__h) return;
  try {
    const curHidden = !!safeCall(v, "isHidden");
    if (hide) {
      if (!curHidden) v.setHidden_(true);
      v.setAlpha_(0);
      v.setUserInteractionEnabled_(false);
    } else {
      if (curHidden) v.setHidden_(false);
      v.setAlpha_(1);
      v.setUserInteractionEnabled_(true);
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
// 5. 去除底部 Tab 栏「视频」并按稳定类名恢复所有剩余 Tab 图标
// ============================================================================
const VIDEO_TAB_LABELS = new Set(["视频", "视频号", "小视频", "Video", "Videos"]);
const SUPERTOPIC_TAB_LABELS = new Set(["超话", "超话社区", "SuperTopic"]);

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
const savedTabItemMeta = new Map(); // key = stable top-VC class name

function snapshotTabItems(vcs) {
  if (!Array.isArray(vcs)) return;
  for (const vc of vcs) {
    const key = tabKey(vc);
    if (!key) continue;
    const tbi = safeCall(vc, "tabBarItem");
    if (!tbi || !tbi.__h) continue;
    const img = safeCall(tbi, "image") || safeCall(tbi, "image4iOS7");
    const selImg = safeCall(tbi, "selectedImage") || safeCall(tbi, "selectedImage4iOS7");
    const title = safeCall(tbi, "title") || safeCall(tbi, "title4iOS7");
    const prev = savedTabItemMeta.get(key) || {};
    savedTabItemMeta.set(key, {
      image: img || prev.image || null,
      selectedImage: selImg || prev.selectedImage || null,
      title: title || prev.title || null,
    });
  }
}

function restoreTabBarIcons(vcs) {
  if (!Array.isArray(vcs)) return;
  for (const vc of vcs) {
    const key = tabKey(vc);
    if (!key) continue;
    const meta = savedTabItemMeta.get(key);
    if (!meta) continue;
    const tbi = safeCall(vc, "tabBarItem");
    if (!tbi || !tbi.__h) continue;
    try {
      const curImg = safeCall(tbi, "image");
      const curSel = safeCall(tbi, "selectedImage");
      const curTitle = safeCall(tbi, "title");
      if (!curImg && meta.image && tbi.respondsToSelector_("setImage:")) {
        tbi.setImage_(meta.image);
        debugLog(`restored tab image for ${key}`);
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
      cur.every((vc, i) => sameObj(vc, target[i]) || tabKey(vc) === tabKey(target[i]));
    if (same) {
      restoreTabBarIcons(cur);
      return;
    }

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
    after(0.2, () => {
      const r = getRootTabController();
      if (r) restoreTabBarIcons(safeCall(r, "viewControllers"));
    });
    after(0.8, () => {
      const r = getRootTabController();
      if (r) restoreTabBarIcons(safeCall(r, "viewControllers"));
    });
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
  snapshotTabItems(vcs);
  savedFullTabVCs = vcs.slice();
  const kept = vcs.filter(vc => !shouldHideTabVC(vc));
  if (kept.length > 0 && kept.length < vcs.length) {
    debugLog(`${tabCtrlClass}.setViewControllers filtered ${vcs.length} -> ${kept.length}`);
    orig(kept, anim);
    after(0.2, () => {
      const r = getRootTabController();
      if (r) restoreTabBarIcons(safeCall(r, "viewControllers"));
    });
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

// ============================================================================
// 6. 首页导航栏去除左上角「超话」与右上角红包/抽奖按钮（仅异步触发，用 isEqual: 防重）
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

function sameItemArray(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!sameObj(a[i], b[i])) return false;
  }
  return true;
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

    if (!sameItemArray(curLeft, targetLeft)) {
      navItem.setLeftBarButtonItems_animated_(targetLeft, false);
      if (targetLeft.length === 0 && navItem.respondsToSelector_("setLeftBarButtonItem:")) {
        navItem.setLeftBarButtonItem_(null);
      }
      debugLog(`homeVC leftBarButtonItems updated (${curLeft.length} -> ${targetLeft.length}, ${reason})`);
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

    if (!sameItemArray(curRight, targetRight)) {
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
  after(0.15, () => {
    syncHomeNavBar(null, "setupNavigationBar");
    sweepFloatingAds();
  });
});

installHook("WBHomeViewController", "viewDidAppear:", (self, orig, anim) => {
  orig(anim);
  after(0.25, () => {
    syncHomeNavBar(null, "viewDidAppear");
    syncNativeTabBar("viewDidAppear");
    sweepFloatingAds();
    if (pref("defaultLatest") && !didAutoSwitchLatest) {
      trySwitchToLatestTab("viewDidAppear");
    }
  });
});

// ============================================================================
// 8. 轻量诊断探针（绝不扫 UIView/UIButton，仅查顶层 VC 与最多前 8 组 WBS3）
// ============================================================================
let probeTick = 0;
const dumpedVideoClasses = new Set();
const HOME_TAB_VCS = new Set([
  "WBHomeViewController",
  "WBSSquareViewController",
  "MMMessageHomeViewController",
  "WBMyTabViewController",
]);

function dumpMatchingMethods(label, obj, pattern, limit) {
  try {
    if (!obj || !obj.__h || !obj.respondsToSelector_("_shortMethodDescription")) return;
    const desc = String(obj._shortMethodDescription() || "");
    const hits = [];
    for (const line of desc.split("\n")) {
      const s = line.trim();
      if ((s.startsWith("-") || s.startsWith("+")) && pattern.test(s)) {
        hits.push(s.replace(/\s+/g, " "));
        if (hits.length >= (limit || 12)) break;
      }
    }
    if (hits.length) debugLog(`methods ${label}: ${hits.join(" | ")}`);
  } catch (e) {}
}

function getActiveTopVC() {
  try {
    const UIApp = cls("UIApplication");
    if (!UIApp) return null;
    const wins = safeCall(UIApp.sharedApplication(), "windows") || [];
    // 优先检查最上层可见窗口的 rootViewController（兼容独立视频播放窗口）
    for (let i = wins.length - 1; i >= 0; i--) {
      const w = wins[i];
      if (!w || !w.__h || safeCall(w, "isHidden")) continue;
      let vc = safeCall(w, "rootViewController");
      if (!vc || !vc.__h) continue;
      for (let hops = 0; vc && vc.__h && hops < 8; hops++) {
        const pres = safeCall(vc, "presentedViewController");
        if (pres && pres.__h) { vc = pres; continue; }
        const sel = safeCall(vc, "selectedViewController");
        if (sel && sel.__h && !sameObj(sel, vc)) { vc = sel; continue; }
        const top = safeCall(vc, "topViewController");
        if (top && top.__h && !sameObj(top, vc)) { vc = top; continue; }
        break;
      }
      const cn = safeClassName(vc);
      if (cn && !cn.startsWith("UI") && !cn.startsWith("_UI")) return vc;
    }
  } catch (e) {}
  return null;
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
          const tbi = safeCall(vc, "tabBarItem");
          const t = safeCall(tbi, "title") || "";
          const hasI = !!safeCall(tbi, "image");
          const hasS = !!safeCall(tbi, "selectedImage");
          return `${i}:${tabKey(vc)}(${t},img=${hasI},sel=${hasS})`;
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

      for (const lv of (views("UICollectionView") || [])) {
        const ds = safeCall(lv, "dataSource");
        if (!ds || !ds.__h || !safeClassName(ds).includes("WBS3")) continue;
        const inner = safeCall(safeCall(ds, "context"), "dataSource");
        if (!inner || !inner.__h) continue;
        const groups = safeCall(inner, "allGroups");
        if (!Array.isArray(groups) || !groups.length) continue;
        let adCount = 0;
        const sample = groups.slice(0, 8);
        for (const g of sample) {
          for (const c of (safeCall(g, "cards") || [])) {
            const st = safeCall(safeCall(c, "viewData"), "status");
            if (st && st.__h && isStrictAdObject(st, 0)) adCount++;
          }
        }
        debugLog(`WBS3DataSource.allGroups: total=${groups.length} sampled=${sample.length} adsLeft=${adCount}`);
        break;
      }
    }

    // 轻量视频页探测：非首页 4 大 Tab 时，仅打印顶层 VC 与列表数据源类名（绝不遍历 UIView）
    const activeVC = getActiveTopVC();
    const avName = safeClassName(activeVC);
    if (avName && !HOME_TAB_VCS.has(avName)) {
      if (!dumpedVideoClasses.has(avName)) {
        dumpedVideoClasses.add(avName);
        debugLog(`activeScreen VC=${avName}`);
        dumpMatchingMethods(avName, activeVC, /(?:ad|Ad|item|Item|video|Video|data|Data|model|Model|list|List|stream|Stream)/, 12);
      }
      for (const lv of (views("UICollectionView") || []).concat(views("UITableView") || [])) {
        const ds = safeCall(lv, "dataSource");
        const dsName = safeClassName(ds);
        if (!dsName || dsName === "WBS3CollectionViewManager" || dumpedVideoClasses.has("DS:" + dsName)) continue;
        dumpedVideoClasses.add("DS:" + dsName);
        debugLog(`screenList ${safeClassName(lv)} ds=${dsName}`);
        dumpMatchingMethods(dsName, ds, /(?:ad|Ad|item|Item|video|Video|status|Status|data|Data|model|Model|set|add|insert|append|update)/, 14);
      }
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
  dismissSplashAd("init1");
  syncNativeTabBar("init1");
  syncHomeNavBar(null, "init1");
  sweepFloatingAds();
  trySwitchToLatestTab("init1");
});

after(3.0, () => {
  dismissSplashAd("init2");
  syncNativeTabBar("init2");
  syncHomeNavBar(null, "init2");
  sweepFloatingAds();
  trySwitchToLatestTab("init2");
  if (pref("probe")) runProbe("init", false);
});

const stopVideoProbe = every(6, () => {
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
