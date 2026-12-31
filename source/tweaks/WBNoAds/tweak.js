// 微博去广告增强 (WBNoAds) - jinsb 2.0 App 插件 ("app": "com.sina.weibo")
//
// v1.0.1 修复与实机适配说明（基于 iOS 27.0.1 实机日志）：
//   - 已实机证实命中：WBTabBarOverlay(-layoutSubviews/-setItems:animated:) 成功隐藏「视频」标签；
//     WBAdSdkFlashAdView(-showAd/-didMoveToSuperview)、WBReadRedPacketView、WBNavLotteryButton、
//     WBFeedGroup(-status)、WBCardListBaseItem(-pageCards)、WBPageMultiCardCard(-subcards)、
//     WBContentBaseViewModel/WBCommentViewModel(-arrayCellModels)、WBContentHeaderTrendCell、WBTrendCommentCell 均存在。
//   - 修复 v1.0.0 闪退：实机日志显示 WBSCellCardGroup(-creatCellCards/-cards/-cellCardAtIndex:) 会在后台线程调用，
//     jinsb 的 hook() 仅拦截主线程，会导致主/后台线程卡片数量不一致而崩溃；同时移除会误伤正常微博的宽泛 adMark/isAd 判定
//     以及重型 dataDic() 跨进程复制。
//   - 2026 版微博已更名 BaseHomeViewViewController / WBFeedGroupManager / WBNewHomeNavTitleView：
//     打开 probe 诊断开关后，本版本会在不崩溃的前提下自动采集真实 RootVC、首页 VC、顶栏「超话/关注/最新微博」视图、
//     信息流数据源及可见 WBStatus 实测字段值，供下一版精准接入全线程原生 filter() 与「最新微博」自动切组。

const VERSION = "1.0.1";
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
// 2. 保守精准广告与超话卡片判定（零误杀正常微博，不触发重型 dataDic 跨进程复制）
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
// 3. 信息流兼容层与评论区广告 Hook（全为主线程安全路径）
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
// 4. 底部 Tab 栏隐藏「视频」与「超话」并自动等宽重排（已在实机确认命中 WBTabBarOverlay）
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

const origTabOrderX = new Map();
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
      if (!origTabOrderX.has(btn.__h)) {
        origTabOrderX.set(btn.__h, frame[0]);
      }

      const labels = collectViewText(btn, 0);
      const reason = tabHideReason(labels);
      if (reason) {
        btn.setHidden_(true);
        btn.setAlpha_(0);
        btn.setUserInteractionEnabled_(false);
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
        visible.push({ btn, frame, sortX: origTabOrderX.get(btn.__h) || 0 });
      }
    }

    if ((hiddenCount > 0 || restoredAny) && visible.length > 0) {
      visible.sort((a, b) => a.sortX - b.sortX);
      const slotW = totalW / visible.length;
      for (let i = 0; i < visible.length; i++) {
        const it = visible[i];
        const f = it.frame;
        const targetX = i * slotW;
        if (Math.abs(f[0] - targetX) > 0.5 || Math.abs(f[2] - slotW) > 0.5) {
          it.btn.setFrame_([targetX, f[1], slotW, f[3]]);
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
// 5. 首页顶部栏去除「超话」入口（扫描顶部导航区 UIButton / UIControl）
// ============================================================================
const hiddenTopControls = new Set();

function isTopSuperTopicButton(view) {
  if (!view || !view.__h) return false;
  try {
    const f = view.frame();
    if (!Array.isArray(f) || f.length < 4) return false;
    if (f[2] > 180 || f[3] > 80 || f[2] < 8 || f[3] < 8) return false;
    const labels = collectViewText(view, 0);
    if (!labels.length) return false;
    return labels.some(t => SUPERTOPIC_TAB_LABELS.has(t) || t === "超话");
  } catch (e) {
    return false;
  }
}

function sweepTopSuperTopicEntries() {
  const hideST = !!pref("hideSuperTopic");
  try {
    const allBtns = views("UIButton") || [];
    for (const btn of allBtns) {
      if (!btn || !btn.__h) continue;
      const cn = safeClassName(btn);
      if (cn.includes("TabBar")) continue;
      const win = safeCall(btn, "window");
      if (!win || !win.__h) continue;
      const rectInWin = btn.respondsToSelector_("convertRect:toView:")
        ? btn.convertRect_toView_(btn.bounds(), null)
        : btn.frame();
      if (!Array.isArray(rectInWin) || rectInWin[1] > 160 || rectInWin[1] < -10) continue;
      if (isTopSuperTopicButton(btn)) {
        if (hideST) {
          if (!safeCall(btn, "isHidden")) {
            btn.setHidden_(true);
            btn.setUserInteractionEnabled_(false);
            hiddenTopControls.add(btn.__h);
            debugLog(`hid top supertopic button ${cn} frame=${JSON.stringify(rectInWin)}`);
          }
        } else if (hiddenTopControls.has(btn.__h)) {
          btn.setHidden_(false);
          btn.setUserInteractionEnabled_(true);
          hiddenTopControls.delete(btn.__h);
        }
      }
    }
  } catch (e) {
    debugLog(`sweepTopSuperTopicEntries err: ${e}`);
  }
}

// ============================================================================
// 6. 2026 微博精准诊断探针（仅开启 probe 时运行，零崩溃、低开销）
//    一次采集：RootVC/首页VC、TabBar按钮、顶部导航/频道标签、信息流数据源方法签名、
//    以及屏幕上可见 WBStatus 的真实字段值（adState/statusTypeName/adMark/isAd/promotion）。
// ============================================================================
let probeDone = false;

function dumpMatchingMethods(label, objOrCls, pattern) {
  try {
    if (!objOrCls || !objOrCls.__h) return;
    if (!objOrCls.respondsToSelector_("_shortMethodDescription")) return;
    const desc = String(objOrCls._shortMethodDescription() || "");
    const hits = [];
    for (const line of desc.split("\n")) {
      const s = line.trim();
      if ((s.startsWith("-") || s.startsWith("+")) && pattern.test(s)) {
        hits.push(s.replace(/\s+/g, " "));
        if (hits.length >= 16) break;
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

    // 1. 探测 Root VC 与各 Tab 控制器
    let homeVC = null;
    const UIApp = cls("UIApplication");
    if (UIApp) {
      const wins = safeCall(UIApp.sharedApplication(), "windows") || [];
      for (const w of wins) {
        const root = safeCall(w, "rootViewController");
        if (!root || !root.__h) continue;
        const rName = safeClassName(root);
        const vcs = safeCall(root, "viewControllers");
        if (Array.isArray(vcs) && vcs.length) {
          const desc = vcs.map((vc, idx) => {
            const top = safeCall(vc, "topViewController") || vc;
            const kids = safeCall(top, "childViewControllers");
            const kidNames = Array.isArray(kids) ? kids.slice(0, 4).map(k => safeClassName(k)).join(",") : "";
            if (idx === 0) homeVC = top;
            return `${idx}:${safeClassName(vc)}->${safeClassName(top)}${kidNames ? "[" + kidNames + "]" : ""}`;
          });
          debugLog(`rootVC=${rName} tabs=[${desc.join(" | ")}]`);
        } else {
          debugLog(`rootVC=${rName}`);
        }
        break;
      }
    }

    // 2. 探测首页 VC 及子控制器的分组/频道/超话相关方法
    if (homeVC && homeVC.__h) {
      const hName = safeClassName(homeVC);
      dumpMatchingMethods(hName, homeVC, /(?:group|Group|channel|Channel|segment|Segment|super|Super|tab|Tab|latest|Latest|select|Select|switch|Switch|nav|Nav|title|Title)/);
      const kids = safeCall(homeVC, "childViewControllers");
      if (Array.isArray(kids)) {
        for (const k of kids.slice(0, 3)) {
          dumpMatchingMethods(safeClassName(k), k, /(?:group|Group|channel|Channel|segment|Segment|select|Select|switch|Switch|latest|Latest|dataSource|DataSource)/);
        }
      }
    }

    // 3. 探测 TabBarOverlay 所有按钮
    for (const tb of (views("WBTabBarOverlay") || [])) {
      const subs = safeCall(tb, "buttons") || safeCall(tb, "subviews") || [];
      const items = [];
      for (const s of subs) {
        if (!s || !s.__h) continue;
        const lbls = collectViewText(s, 0);
        const f = safeCall(s, "frame");
        const hid = safeCall(s, "isHidden") ? "H" : "V";
        items.push(`${safeClassName(s)}[${lbls.join("/")}]${hid}@${f ? Math.round(f[0]) + "," + Math.round(f[2]) : "?"}`);
      }
      debugLog(`WBTabBarOverlay (${items.length}): ${items.join(" ; ")}`);
    }

    // 4. 探测顶部区域（y < 160）的可见 UILabel（抓「关注 / 推荐 / 超话 / 最新微博」真实控件与所属类）
    const topLabels = [];
    for (const lb of (views("UILabel") || [])) {
      if (!lb || !lb.__h || safeCall(lb, "isHidden")) continue;
      const win = safeCall(lb, "window");
      if (!win || !win.__h) continue;
      const f = lb.respondsToSelector_("convertRect:toView:") ? lb.convertRect_toView_(lb.bounds(), null) : safeCall(lb, "frame");
      if (!Array.isArray(f) || f[1] > 160 || f[1] < 0 || f[2] < 8) continue;
      const txt = safeCall(lb, "text");
      if (typeof txt !== "string" || !txt.trim()) continue;
      const sup = safeCall(lb, "superview");
      const sup2 = safeCall(sup, "superview");
      topLabels.push(`"${txt.trim()}"@${Math.round(f[0])},${Math.round(f[1])}(${safeClassName(sup)}<${safeClassName(sup2)})`);
      if (topLabels.length >= 16) break;
    }
    if (topLabels.length) debugLog(`topLabels: ${topLabels.join(" ; ")}`);

    // 5. 探测顶部 UIButton（含无文字图标按钮如左上角超话按钮，打印 accessibilityLabel）
    const topBtns = [];
    for (const b of (views("UIButton") || [])) {
      if (!b || !b.__h) continue;
      const win = safeCall(b, "window");
      if (!win || !win.__h) continue;
      const f = b.respondsToSelector_("convertRect:toView:") ? b.convertRect_toView_(b.bounds(), null) : safeCall(b, "frame");
      if (!Array.isArray(f) || f[1] > 160 || f[1] < 0 || f[2] < 8) continue;
      const lbls = collectViewText(b, 0);
      const hid = safeCall(b, "isHidden") ? "H" : "V";
      topBtns.push(`${safeClassName(b)}[${lbls.join("/")}]${hid}@${Math.round(f[0])},${Math.round(f[1])}`);
      if (topBtns.length >= 14) break;
    }
    if (topBtns.length) debugLog(`topButtons: ${topBtns.join(" ; ")}`);

    // 6. 探测屏幕上的信息流列表数据源 + 采样前 4 条可见卡片的 WBStatus 字段
    const seenDS = new Set();
    let sampledCards = 0;
    for (const lv of (views("UICollectionView") || [])) {
      const ds = safeCall(lv, "dataSource");
      const del = safeCall(lv, "delegate");
      const dsName = safeClassName(ds);
      const delName = safeClassName(del);
      const owner = getOwningVC(lv);
      const key = `${safeClassName(lv)}:${dsName}:${delName}`;
      if (!seenDS.has(key)) {
        seenDS.add(key);
        debugLog(`CV ${safeClassName(lv)} ds=${dsName} del=${delName} vc=${safeClassName(owner)}`);
        if (ds && ds.__h && (dsName.includes("WBS") || dsName.includes("WB") || dsName.includes("Feed"))) {
          dumpMatchingMethods(dsName, ds, /(?:set|add|insert|append|update|reload|data|Data|item|Item|card|Card|group|Group|array|Array|model|Model)/);
        }
      }

      if (sampledCards < 4 && lv.respondsToSelector_("visibleCells")) {
        const cells = lv.visibleCells() || [];
        for (const cell of cells) {
          if (sampledCards >= 4) break;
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
            stInfo = `${safeClassName(st)}(adState=${adS},type=${stn},adMark=${am},isAd=${isa},promo=${pr !== null && pr !== undefined})`;
          }
          debugLog(`cell[${sampledCards}] ${safeClassName(cell)} card=${safeClassName(card)} im=${safeClassName(im)} ${stInfo}`);
          sampledCards++;
        }
      }
    }
  } catch (e) {
    debugLog(`runProbe err: ${e}`);
  }
}

// ============================================================================
// 7. 开关同步与初始化
// ============================================================================
function applyPrefs() {
  for (const key in switches) {
    const on = !!pref(key);
    for (const turn of switches[key]) turn(on);
  }
  sweepTabBarsNow();
  sweepTopSuperTopicEntries();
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

after(1.2, () => {
  sweepTabBarsNow();
  sweepTopSuperTopicEntries();
});

after(4.0, () => {
  sweepTabBarsNow();
  sweepTopSuperTopicEntries();
  if (pref("probe")) runProbe("init");
});

say(
  `WBNoAds ${VERSION} ready (always ${stats.alwaysOk}/${stats.alwaysOk + stats.alwaysMiss}, ` +
  `hook ${stats.hookOk}/${stats.hookOk + stats.hookMiss})`
);
