// 微博去广告增强 (WBNoAds) - jinsb 2.0 App 插件 ("app": "com.sina.weibo")
//
// v1.0.2（基于用户 iPhone iOS 27.0.1 真实 probe 日志适配）：
//   - 已实机证实的 2026 微博真实结构：
//     * 根控制器：TabBarRotateController (WBTabBarController 子类)
//     * 5 个 Tab：0=WBHomeViewController, 1=WBVideoChannelViewController, 2=WBSSquareViewController,
//                 3=MMMessageHomeViewController, 4=WBMyTabViewController
//     * 底部栏：WBTabBarOverlay（5 个 WBTabBarButton：首页/视频/发现/消息/我）+ iOS 27 UIKit._UITabBarItemPlatterView
//     * 首页顶栏：WBNewHomeNavTitleButton[推荐] 与 WBNewHomeNavTitleButton[最新微博]
//     * 信息流：WBS3RLCollectionView (ds/del=WBS3CollectionViewManager), WBS3ItemModelFactory, WBSCellCardGroup
//   - 本版变更：
//     1. 移除跨后台线程崩溃的 WBSCellCardGroup JS Hook 与误判条件，确保微博零闪退稳定运行。
//     2. 实装默认「最新微博」：直接识别真实按钮 WBNewHomeNavTitleButton[最新微博]，未选中时触发原生点击事件（每会话一次，不锁死手动切回推荐）。
//     3. 加固底部 Tab 栏「视频」隐藏（除 hidden/alpha 外移出可视区并等宽重排其余 4 个按钮）。
//     4. 扫描 WBHomeViewController.navigationItem 左右按钮与顶部自定义图标控件以隐藏「超话」入口。
//     5. probe 模式下无崩溃导出 WBS3CollectionViewManager / WBS3DataSource / WBS3ItemModelFactory / WBAdSdkFlashAdView /
//        WBHomeViewController 的方法签名，以及屏幕可见 WBStatus 的真实字段值，供下一版直接上全线程原生 filter() 去广告。

const VERSION = "1.0.2";
let logBudget = 360;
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
// 1. 常量返回类 Hook (always) — 全线程生效、零开销（均经实机日志确认存在）
// ============================================================================
const ALWAYS_GROUPS = {
  splash: [
    ["WBAdSdkFlashAdView", "showAd", 0],
    ["WBReadRedPacketView", "initWithFrame:completeCount:", 0],
    ["WBNavLotteryButton", "initWithFrame:", 0],
  ],
  commentads: [
    ["WBContentHeaderTrendCell", "setupCellData:", 0],
  ],
};

const switches = { splash: [], commentads: [] };
const stats = { alwaysOk: 0, alwaysMiss: 0, hookOk: 0, hookMiss: 0 };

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
      if (self.respondsToSelector_("closeAd:")) self.closeAd_(2);
      else if (self.respondsToSelector_("skipButtonPress:")) self.skipButtonPress_(null);
      debugLog("closed WBAdSdkFlashAdView on didMoveToSuperview");
    }
  } catch (e) {}
});

// ============================================================================
// 2. 保守精准广告与超话卡片判定（零误杀正常微博，不触发重型 dataDic 复制）
// ============================================================================
const AD_TYPE_RE = /(?:广告|廣告|热推|熱推|推广)/;
const SUPER_TOPIC_CARD_RE = /(?:超话里的好友|你可能感兴趣的超话|热门超话|推荐超话)/;

function isStrictAdObject(obj, depth) {
  if (!obj || typeof obj !== "object" || !obj.__h || depth > 2) return false;
  try {
    if (obj.respondsToSelector_("statusTypeName")) {
      const t = obj.statusTypeName();
      if (typeof t === "string" && AD_TYPE_RE.test(t)) return true;
    }
    if (obj.respondsToSelector_("status")) {
      if (isStrictAdObject(obj.status(), depth + 1)) return true;
    }
    if (obj.respondsToSelector_("timelineItem")) {
      if (isStrictAdObject(obj.timelineItem(), depth + 1)) return true;
    }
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

// ============================================================================
// 3. 兼容层信息流与评论区广告 Hook（主线程安全路径）
// ============================================================================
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
// 4. 底部 Tab 栏隐藏「视频」与「超话」并自动等宽重排（已在实机证实命中 WBTabBarOverlay）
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

function tabHideReason(labels) {
  const hideVideo = !!pref("hideVideoTab");
  const hideST = !!pref("hideSuperTopic");
  for (const raw of labels) {
    const s = raw.trim();
    if (hideVideo && (VIDEO_TAB_LABELS.has(s) || s.startsWith("视频号") || s === "视频")) {
      return "video";
    }
    if (hideST && (SUPERTOPIC_TAB_LABELS.has(s) || s.startsWith("超话"))) {
      return "supertopic";
    }
  }
  return null;
}

const origTabFrame = new Map();
const hiddenByTweak = new Set();

function layoutCleanTabContainer(container, tag) {
  if (!container || !container.__h) return;
  try {
    const bounds = container.bounds();
    if (!Array.isArray(bounds) || bounds.length < 4 || bounds[2] < 100) return;
    const totalW = bounds[2];

    let candidates = [];
    if (container.respondsToSelector_("buttons")) {
      const btns = container.buttons();
      if (Array.isArray(btns) && btns.length) candidates = btns.slice();
    }
    if (container.respondsToSelector_("composeButton")) {
      const cb = container.composeButton();
      if (cb && cb.__h && !candidates.some(b => b && b.__h === cb.__h)) {
        candidates.push(cb);
      }
    }
    if (!candidates.length && container.respondsToSelector_("subviews")) {
      const subs = container.subviews() || [];
      for (const s of subs) {
        const cn = safeClassName(s);
        if (cn.includes("TabBarButton") || cn.includes("ComposeButton") || cn.includes("TabItem")) {
          candidates.push(s);
        }
      }
    }
    if (!candidates.length) return;

    const visible = [];
    let hiddenCount = 0;
    let restoredAny = false;

    for (const btn of candidates) {
      if (!btn || !btn.__h) continue;
      const frame = btn.frame();
      if (!Array.isArray(frame) || frame.length < 4) continue;
      if (!origTabFrame.has(btn.__h)) {
        origTabFrame.set(btn.__h, frame.slice());
      }
      const saved = origTabFrame.get(btn.__h);

      const labels = collectViewText(btn, 0);
      const reason = tabHideReason(labels);
      if (reason) {
        btn.setHidden_(true);
        btn.setAlpha_(0);
        btn.setUserInteractionEnabled_(false);
        btn.setFrame_([-500, saved[1], 0, saved[3]]);
        hiddenByTweak.add(btn.__h);
        hiddenCount++;
        debugLog(`tabBar(${tag}) hid [${labels.join("/")}] (${reason})`);
      } else {
        if (hiddenByTweak.has(btn.__h)) {
          btn.setHidden_(false);
          btn.setAlpha_(1);
          btn.setUserInteractionEnabled_(true);
          hiddenByTweak.delete(btn.__h);
          restoredAny = true;
        }
        visible.push({ btn, y: saved[1], h: saved[3], cur: frame, sortX: saved[0] });
      }
    }

    if ((hiddenCount > 0 || restoredAny) && visible.length > 0) {
      visible.sort((a, b) => a.sortX - b.sortX);
      const slotW = totalW / visible.length;
      for (let i = 0; i < visible.length; i++) {
        const it = visible[i];
        const targetX = i * slotW;
        if (Math.abs(it.cur[0] - targetX) > 0.5 || Math.abs(it.cur[2] - slotW) > 0.5) {
          it.btn.setFrame_([targetX, it.y, slotW, it.h]);
        }
      }
    }
  } catch (e) {
    debugLog(`layoutCleanTabContainer(${tag}) err: ${e}`);
  }
}

for (const clsName of ["WBTabBarOverlay", "WBCustomTabBarOverlay"]) {
  if (hasMethod(clsName, "layoutSubviews")) {
    installHook(clsName, "layoutSubviews", (self, orig) => {
      orig();
      layoutCleanTabContainer(self, clsName);
    });
  }
  if (hasMethod(clsName, "setItems:animated:")) {
    installHook(clsName, "setItems:animated:", (self, orig, items, anim) => {
      orig(items, anim);
      layoutCleanTabContainer(self, clsName + ".setItems");
    });
  }
}

function sweepTabBarsNow() {
  for (const name of ["WBTabBarOverlay", "WBCustomTabBarOverlay"]) {
    try {
      const list = views(name) || [];
      for (const v of list) layoutCleanTabContainer(v, `sweep:${name}`);
    } catch (e) {}
  }
}

// ============================================================================
// 5. 默认进入「最新微博」分组（直接基于实机探测到的 WBNewHomeNavTitleButton[最新微博]）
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
        const selected = !!safeCall(btn, "isSelected");
        if (selected) {
          didAutoSwitchLatest = true;
          debugLog(`defaultLatest(${reason}): already on 最新微博`);
          return true;
        }
        if (btn.respondsToSelector_("sendActionsForControlEvents:")) {
          btn.sendActionsForControlEvents_(64); // UIControlEventTouchUpInside
          didAutoSwitchLatest = true;
          say(`WBNoAds: switched to 最新微博 via WBNewHomeNavTitleButton (${reason})`);
          return true;
        }
      }
    }
    debugLog(`defaultLatest(${reason}): WBNewHomeNavTitleButton[最新微博] not found (count=${btns.length})`);
  } catch (e) {
    debugLog(`defaultLatest(${reason}) err: ${e}`);
  }
  return false;
}

installHook("WBHomeViewController", "viewDidAppear:", (self, orig, anim) => {
  orig(anim);
  if (pref("defaultLatest") && !didAutoSwitchLatest) {
    after(0.35, () => trySwitchToLatestTab("WBHomeViewController.viewDidAppear"));
  }
  if (pref("hideSuperTopic")) after(0.35, sweepTopSuperTopicEntries);
});

// ============================================================================
// 6. 首页顶部栏去除「超话」入口（扫描导航栏按钮与顶部控件）
// ============================================================================
const hiddenTopControls = new Set();

function isSuperTopicControl(view) {
  if (!view || !view.__h) return false;
  try {
    const cn = safeClassName(view);
    if (cn.includes("SuperTopic") || cn.includes("SuperGroup")) return true;
    const f = view.frame();
    if (!Array.isArray(f) || f.length < 4) return false;
    if (f[2] > 180 || f[3] > 80 || f[2] < 8 || f[3] < 8) return false;
    const labels = collectViewText(view, 0);
    return labels.some(t => SUPERTOPIC_TAB_LABELS.has(t) || t.includes("超话"));
  } catch (e) {
    return false;
  }
}

function sweepTopSuperTopicEntries() {
  const hideST = !!pref("hideSuperTopic");
  try {
    for (const clsName of ["UIButton", "UIControl"]) {
      const list = views(clsName) || [];
      for (const btn of list) {
        if (!btn || !btn.__h) continue;
        const cn = safeClassName(btn);
        if (cn.includes("TabBar")) continue;
        const win = safeCall(btn, "window");
        if (!win || !win.__h) continue;
        const rectInWin = btn.respondsToSelector_("convertRect:toView:")
          ? btn.convertRect_toView_(btn.bounds(), null)
          : btn.frame();
        if (!Array.isArray(rectInWin) || rectInWin[1] > 160 || rectInWin[1] < -10) continue;
        if (isSuperTopicControl(btn)) {
          if (hideST) {
            if (!safeCall(btn, "isHidden")) {
              btn.setHidden_(true);
              btn.setUserInteractionEnabled_(false);
              hiddenTopControls.add(btn.__h);
              debugLog(`hid top supertopic control ${cn} frame=${JSON.stringify(rectInWin)}`);
            }
          } else if (hiddenTopControls.has(btn.__h)) {
            btn.setHidden_(false);
            btn.setUserInteractionEnabled_(true);
            hiddenTopControls.delete(btn.__h);
          }
        }
      }
    }
  } catch (e) {
    debugLog(`sweepTopSuperTopicEntries err: ${e}`);
  }
}

// ============================================================================
// 7. 2026 微博精准诊断探针（仅开启 probe 时运行，零崩溃、一次抓全全部未知点位）
// ============================================================================
let probeDone = false;

function dumpMatchingMethods(label, objOrCls, pattern, limit) {
  try {
    if (!objOrCls || !objOrCls.__h) return;
    if (!objOrCls.respondsToSelector_("_shortMethodDescription")) return;
    const desc = String(objOrCls._shortMethodDescription() || "");
    const hits = [];
    for (const line of desc.split("\n")) {
      const s = line.trim();
      if ((s.startsWith("-") || s.startsWith("+")) && pattern.test(s)) {
        hits.push(s.replace(/\s+/g, " "));
        if (hits.length >= (limit || 18)) break;
      }
    }
    if (hits.length) {
      debugLog(`methods ${label}: ${hits.join(" | ")}`);
    }
  } catch (e) {}
}

function getOwningVC(view) {
  try {
    const VC = cls("UIViewController");
    if (!VC) return null;
    for (let r = safeCall(view, "nextResponder"), hops = 0; r && r.__h && hops < 12; r = safeCall(r, "nextResponder"), hops++) {
      if (r.isKindOfClass_(VC)) return r;
    }
  } catch (e) {}
  return null;
}

function runProbe(reason) {
  if (!pref("probe")) return;
  try {
    debugLog(`=== WBNoAds ${VERSION} probe (${reason}) ===`);

    // 1. 抓 WBAdSdkFlashAdView / WBS3ItemModelFactory 方法签名（确认 2026 开屏与工厂方法）
    for (const cname of ["WBAdSdkFlashAdView", "WBS3ItemModelFactory", "WBSCellCardGroup"]) {
      const c = cls(cname);
      if (c) dumpMatchingMethods(cname, c, /(?:init|show|close|skip|ad|Ad|model|Model|card|Card|dic|Dic|array|Array|filter|Filter|data|Data)/, 16);
    }

    // 2. 抓 RootVC 与 WBHomeViewController 导航栏左右按钮（定位左上角「超话」图标）
    let homeVC = null;
    const UIApp = cls("UIApplication");
    if (UIApp) {
      const wins = safeCall(UIApp.sharedApplication(), "windows") || [];
      for (const w of wins) {
        const root = safeCall(w, "rootViewController");
        if (!root || !root.__h) continue;
        const vcs = safeCall(root, "viewControllers");
        if (Array.isArray(vcs) && vcs.length) {
          homeVC = safeCall(vcs[0], "topViewController") || vcs[0];
          debugLog(`homeVC=${safeClassName(homeVC)} selectedIdx=${safeCall(root, "selectedIndex")}`);
        }
        break;
      }
    }

    if (homeVC && homeVC.__h) {
      const navItem = safeCall(homeVC, "navigationItem");
      if (navItem && navItem.__h) {
        for (const side of ["leftBarButtonItems", "rightBarButtonItems"]) {
          const items = safeCall(navItem, side);
          if (Array.isArray(items) && items.length) {
            const desc = items.map(it => {
              const cv = safeCall(it, "customView");
              const t = safeCall(it, "title") || "";
              const al = safeCall(it, "accessibilityLabel") || "";
              const cvTxt = cv ? collectViewText(cv, 0).join("/") : "";
              return `${safeClassName(it)}(t=${t},al=${al},cv=${safeClassName(cv)}[${cvTxt}])`;
            });
            debugLog(`homeVC.${side}: ${desc.join(" ; ")}`);
          }
        }
        const tv = safeCall(navItem, "titleView");
        if (tv && tv.__h) {
          debugLog(`homeVC.titleView=${safeClassName(tv)}[${collectViewText(tv, 0).join("/")}]`);
        }
      }
      dumpMatchingMethods(safeClassName(homeVC), homeVC, /(?:super|Super|topic|Topic|group|Group|latest|Latest|nav|Nav|left|Left|channel|Channel)/, 16);
    }

    // 3. 抓底部 TabBarOverlay 与 iOS 27 UITabBar 子视图（确认是否还有第二层显示「视频」）
    for (const tb of (views("WBTabBarOverlay") || [])) {
      const btns = safeCall(tb, "buttons") || [];
      const items = btns.map(b => {
        const f = safeCall(b, "frame");
        const h = safeCall(b, "isHidden") ? "H" : "V";
        return `${safeClassName(b)}[${collectViewText(b, 0).join("/")}]${h}@${f ? Math.round(f[0]) + "," + Math.round(f[2]) : "?"}`;
      });
      debugLog(`TabOverlay hidden=${safeCall(tb, "isHidden")} alpha=${safeCall(tb, "alpha")} btns=${items.join(" ; ")}`);
    }
    for (const utb of (views("UITabBar") || [])) {
      const subs = safeCall(utb, "subviews") || [];
      const desc = subs.map(s => {
        const h = safeCall(s, "isHidden") ? "H" : "V";
        const a = safeCall(s, "alpha");
        const f = safeCall(s, "frame");
        return `${safeClassName(s)}(${h},a=${a})@${f ? Math.round(f[0]) + "," + Math.round(f[2]) : "?"}`;
      });
      debugLog(`UITabBar subs: ${desc.join(" ; ")}`);
    }

    // 4. 抓顶部 140pt 内所有可见 UIButton / UIImageView / UILabel（不漏无文字图标，直接定位「超话」与「最新微博」）
    const topAll = [];
    for (const b of (views("UIButton") || [])) {
      if (!b || !b.__h) continue;
      const win = safeCall(b, "window");
      if (!win || !win.__h) continue;
      const f = b.respondsToSelector_("convertRect:toView:") ? b.convertRect_toView_(b.bounds(), null) : safeCall(b, "frame");
      if (!Array.isArray(f) || f[1] > 140 || f[1] < 0 || f[2] < 8) continue;
      const lbls = collectViewText(b, 0);
      const sel = safeCall(b, "isSelected") ? "S" : "U";
      const hid = safeCall(b, "isHidden") ? "H" : "V";
      topAll.push(`${safeClassName(b)}[${lbls.join("/")}]${hid}${sel}@${Math.round(f[0])},${Math.round(f[1])},${Math.round(f[2])}`);
      if (topAll.length >= 16) break;
    }
    if (topAll.length) debugLog(`topButtonsAll: ${topAll.join(" ; ")}`);

    // 5. 抓 WBS3CollectionViewManager 与其 context.dataSource 的方法，以及前 6 条可见 WBStatus 字段值
    let sampledCards = 0;
    const dumped = new Set();
    for (const lv of (views("UICollectionView") || [])) {
      const ds = safeCall(lv, "dataSource");
      const dsName = safeClassName(ds);
      if (ds && ds.__h && dsName.includes("WBS3") && !dumped.has(dsName)) {
        dumped.add(dsName);
        dumpMatchingMethods(dsName, ds, /(?:set|add|insert|append|update|reload|data|Data|item|Item|group|Group|array|Array|model|Model|context)/, 18);
        const ctx = safeCall(ds, "context");
        const innerDS = safeCall(ctx, "dataSource");
        if (innerDS && innerDS.__h) {
          const inName = safeClassName(innerDS);
          debugLog(`WBS3 context=${safeClassName(ctx)} innerDS=${inName}`);
          dumpMatchingMethods(inName, innerDS, /(?:set|add|insert|append|update|remove|filter|data|Data|item|Item|model|Model|group|Group)/, 20);
        }
      }

      if (sampledCards < 6 && lv.respondsToSelector_("visibleCells")) {
        const cells = lv.visibleCells() || [];
        for (const cell of cells) {
          if (sampledCards >= 6) break;
          const card = safeCall(cell, "card");
          if (!card || !card.__h) continue;
          const vd = safeCall(card, "viewData");
          const st = safeCall(vd, "status") || safeCall(vd, "timelineItem");
          const im = safeCall(card, "itemModel");
          let stInfo = "noStatus";
          if (st && st.__h) {
            const adS = safeCall(st, "adState");
            const stn = safeCall(st, "statusTypeName");
            const am = safeCall(st, "adMark");
            const isa = safeCall(st, "isAd");
            const pr = safeCall(st, "promotion");
            const u = safeCall(st, "user");
            const uname = safeCall(u, "screenName") || safeCall(u, "name") || "";
            const fol = safeCall(u, "following");
            stInfo = `WBStatus(u=${String(uname).slice(0, 8)},fol=${fol},adState=${adS},type=${stn},adMark=${am},isAd=${isa},promo=${pr !== null && pr !== undefined})`;
          }
          debugLog(`cell[${sampledCards}] card=${safeClassName(card)} im=${safeClassName(im)} ${stInfo}`);
          sampledCards++;
        }
      }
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
  sweepTabBarsNow();
  sweepTopSuperTopicEntries();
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

after(1.0, () => {
  sweepTabBarsNow();
  sweepTopSuperTopicEntries();
  trySwitchToLatestTab("init1");
});

after(3.5, () => {
  sweepTabBarsNow();
  sweepTopSuperTopicEntries();
  trySwitchToLatestTab("init2");
  if (pref("probe")) runProbe("init");
});

say(
  `WBNoAds ${VERSION} ready (always ${stats.alwaysOk}/${stats.alwaysOk + stats.alwaysMiss}, ` +
  `hook ${stats.hookOk}/${stats.hookOk + stats.hookMiss})`
);
