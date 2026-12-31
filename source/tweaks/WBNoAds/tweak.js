// 微博去广告增强 (WBNoAds) - jinsb 2.0 App 插件 ("app": "com.sina.weibo")
//
// 目标符号来源（全部来自真实开源 iOS 微博插件与 class-dump 头文件，注入时按运行时存在性动态校验）：
//   - huami1314/WBNoAds (2024/11): WBAdSdkFlashAdView(-didMoveToSuperview/-closeAd:),
//     WBReadRedPacketView(-initWithFrame:completeCount:), WBNavLotteryButton(-initWithFrame:)
//   - venn0126/GTWeibo (2025/10): WBAdSdkFlashAdView(-initWithWindow:/-showAd/-skipButtonPress:),
//     WBSCellCardGroup(-creatCellCards/-cards/-numberOfItems/-cellCardAtIndex:), itemModel.dataDic.data.ad_actionlogs
//   - venn0126/iOS-Study: WBS3CategoryDummyGroupModel, WBS3CategoryCellModel, WBS3FeedCardData, WBStatus.adState
//   - wstclzy2010/PureWeiBo & zhangkn/jumpWeiBoAD & Jentlezhi/reverse:
//     WBAdInfo, WBFeedGroup(-status), WBCardListBaseItem(-pageCards), WBPageMultiCardCard(-subcards),
//     WBContentBaseViewModel/WBCommentViewModel(-arrayCellModels), WBContentHeaderTrendCell, WBTrendCommentCell
//   - yudun1989/Headers (Weibo class-dump):
//     WBTabBarController, WBTabBarOverlay, WBCustomTabBarOverlay, WBTabBar, WBTabBarButton, WBTabBarItem,
//     BaseHomeViewViewController, WBNewHomeNavTitleView, WBFeedGroupManager, WBContactGroup, WBUniversalStatus
//
// jinsb 2.0 运行时约束（已核对 34306/jinsb Script.m）：
//   - always() 仅对返回类型为 "vBcCsSiIlLqQ@#*^" 的方法使用 0（不可用于返回 double 的 cellHeightWithCellData:）。
//   - filter("+Class") 在 jinsb 2.0 Script.m 中存在 metaclass 取本地代理的缺陷，因此类方法统一走 hook("+Class")。
//   - obj_to_js 会递归复制 NSDictionary，因此优先检查轻量 ObjC 标量属性，仅在必要时单次检查 dataDic 并按对象句柄缓存。

const VERSION = "1.0.0";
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

// 安全检查目标类与实例/类方法是否存在于当前微博版本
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
  // 开屏广告、红包挂件、顶部抽奖按钮
  splash: [
    ["WBAdSdkFlashAdView", "initWithWindow:", 0],
    ["WBAdSdkFlashAdView", "showAd", 0],
    ["WBAdInfo", "initWithDBDictionary:", 0],
    ["WBAdInfo", "initWithJsonDictionary:", 0],
    ["WBReadRedPacketView", "initWithFrame:completeCount:", 0],
    ["WBNavLotteryButton", "initWithFrame:", 0],
    ["WBAdManager", "loadServerAd", 0],
    ["WBAdManager", "presentAds", 0],
  ],
  // 评论区顶部推广横幅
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

// 开屏广告兜底：若 WBAdSdkFlashAdView 在注入前已创建或走其他初始化路径，挂载时立即隐藏关闭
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
// 2. 广告 & 超话卡片判定逻辑（优先检查轻量 ObjC 属性，按句柄缓存避免重复复制字典）
// ============================================================================
const AD_TYPE_RE = /(?:广告|廣告|热推|熱推|推广)/;
const SUPER_TOPIC_CARD_RE = /(?:超话里的好友|你可能感兴趣的超话|热门超话|推荐超话)/;

const classCaps = {};
function getObjCaps(obj, cname) {
  if (classCaps[cname]) return classCaps[cname];
  const caps = {
    adState: !!obj.respondsToSelector_("adState"),
    statusTypeName: !!obj.respondsToSelector_("statusTypeName"),
    adMark: !!obj.respondsToSelector_("adMark"),
    isAd: !!obj.respondsToSelector_("isAd"),
    isAdModel: !!obj.respondsToSelector_("isAdModel"),
    user: !!obj.respondsToSelector_("user"),
    status: !!obj.respondsToSelector_("status"),
    timelineItem: !!obj.respondsToSelector_("timelineItem"),
    viewData: !!obj.respondsToSelector_("viewData"),
    itemModel: !!obj.respondsToSelector_("itemModel"),
    dataDic: !!obj.respondsToSelector_("dataDic"),
    promotion: !!obj.respondsToSelector_("promotion"),
    itemid: !!obj.respondsToSelector_("itemid"),
    itemId: !!obj.respondsToSelector_("itemId"),
    cardTypeName: !!obj.respondsToSelector_("cardTypeName"),
    desc: !!obj.respondsToSelector_("desc"),
  };
  classCaps[cname] = caps;
  if (pref("probe")) {
    const flags = Object.keys(caps).filter(k => caps[k]);
    debugLog(`model caps ${cname}: [${flags.join(",")}]`);
  }
  return caps;
}

function hasNonEmptyValue(v) {
  if (v === null || v === undefined || v === false || v === 0) return false;
  if (typeof v === "string") return v.length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") {
    if (v.__h) return true;
    return Object.keys(v).length > 0;
  }
  return true;
}

function isAdDataDict(dict) {
  if (!dict || typeof dict !== "object") return false;
  const data = dict.data && typeof dict.data === "object" ? dict.data : dict;
  if (hasNonEmptyValue(data.ad_actionlogs)) return true;
  if (data.is_ad === 1 || data.ad_marked === true || data.is_ad_card === 1) return true;
  if (data.ad_state === 1) {
    const mark = typeof data.mark === "string" ? data.mark : "";
    const following = data.user && data.user.following === true;
    if (!mark.includes("WeiboADNatural") && !following) return true;
  }
  if (typeof data.mblogtypename === "string" && AD_TYPE_RE.test(data.mblogtypename)) return true;
  if (data.promotion && typeof data.promotion === "object") {
    if ((typeof data.promotion.type === "string" && data.promotion.type.includes("ad")) || data.promotion.adtype) {
      return true;
    }
  }
  if (data.page_info && data.page_info.actionlog && data.page_info.actionlog.source === "ad") return true;
  if (data.content_auth_info && typeof data.content_auth_info.content_auth_title === "string" && /(?:广告|廣告)/.test(data.content_auth_info.content_auth_title)) {
    return true;
  }
  if (data.ads_material_info && data.ads_material_info.is_ads === true) return true;
  return false;
}

function isSuperTopicFeedDict(dict) {
  if (!dict || typeof dict !== "object") return false;
  const data = dict.data && typeof dict.data === "object" ? dict.data : dict;
  if (dict.trend_name === "super_topic_recommend_card" || data.trend_name === "super_topic_recommend_card") return true;
  if (typeof data.card_type_name === "string" && SUPER_TOPIC_CARD_RE.test(data.card_type_name)) return true;
  const itemid = String(data.itemid || dict.itemid || "");
  if (itemid.includes("infeed_may_interest_in") || itemid.includes("feed_-_invite")) return true;
  if (typeof data.desc === "string" && SUPER_TOPIC_CARD_RE.test(data.desc)) return true;
  return false;
}

// 对象级判断缓存（按远程指针句柄缓存，限制最大容量防止内存增长）
const verdictCache = new Map();
function cacheVerdict(handle, flags) {
  if (verdictCache.size >= 512) {
    const firstKey = verdictCache.keys().next().value;
    verdictCache.delete(firstKey);
  }
  verdictCache.set(handle, flags);
  return flags;
}

let dataDicChecksWindow = 0;
let dataDicWindowTs = 0;

function inspectModelVerdict(obj, depth) {
  if (!obj || typeof obj !== "object" || !obj.__h || depth > 2) {
    return { ad: false, superTopic: false };
  }
  const h = obj.__h;
  const cached = verdictCache.get(h);
  if (cached) return cached;

  let ad = false;
  let superTopic = false;
  try {
    const cname = safeClassName(obj);
    const caps = getObjCaps(obj, cname);

    if (caps.isAd && !!obj.isAd()) ad = true;
    if (!ad && caps.isAdModel && !!obj.isAdModel()) ad = true;
    if (!ad && caps.statusTypeName) {
      const t = obj.statusTypeName();
      if (typeof t === "string" && AD_TYPE_RE.test(t)) ad = true;
    }
    if (!ad && caps.adMark) {
      const mk = obj.adMark();
      if (typeof mk === "string" && mk.length > 0) ad = true;
    }
    if (!ad && caps.adState && Number(obj.adState()) === 1) {
      let following = false;
      if (caps.user) {
        const u = obj.user();
        if (u && u.__h && u.respondsToSelector_("following")) {
          following = !!u.following();
        }
      }
      if (!following) ad = true;
    }

    // 超话推荐卡片轻判断
    if (caps.cardTypeName) {
      const ctn = obj.cardTypeName();
      if (typeof ctn === "string" && SUPER_TOPIC_CARD_RE.test(ctn)) superTopic = true;
    }
    if (!superTopic && caps.itemid) {
      const iid = String(obj.itemid() || "");
      if (iid.includes("infeed_may_interest_in") || iid.includes("feed_-_invite")) superTopic = true;
    }
    if (!superTopic && caps.itemId) {
      const iid = String(obj.itemId() || "");
      if (iid.includes("infeed_may_interest_in") || iid.includes("feed_-_invite")) superTopic = true;
    }
    if (!superTopic && caps.desc) {
      const d = obj.desc();
      if (typeof d === "string" && SUPER_TOPIC_CARD_RE.test(d)) superTopic = true;
    }

    // 递归检查嵌套模型：card.itemModel / card.status / card.viewData.timelineItem
    if (!ad && caps.status) {
      const sub = inspectModelVerdict(obj.status(), depth + 1);
      if (sub.ad) ad = true;
      if (sub.superTopic) superTopic = true;
    }
    if (!ad && caps.timelineItem) {
      const sub = inspectModelVerdict(obj.timelineItem(), depth + 1);
      if (sub.ad) ad = true;
      if (sub.superTopic) superTopic = true;
    }
    if (!ad && caps.viewData) {
      const sub = inspectModelVerdict(obj.viewData(), depth + 1);
      if (sub.ad) ad = true;
      if (sub.superTopic) superTopic = true;
    }
    if (!ad && caps.itemModel) {
      const sub = inspectModelVerdict(obj.itemModel(), depth + 1);
      if (sub.ad) ad = true;
      if (sub.superTopic) superTopic = true;
    }

    // 兜底检查 GTWeibo 证实的 itemModel.dataDic (含速率保护，防主线程桥接卡顿)
    if (!ad && caps.dataDic) {
      const now = Date.now();
      if (now - dataDicWindowTs > 1500) {
        dataDicWindowTs = now;
        dataDicChecksWindow = 0;
      }
      if (dataDicChecksWindow < 24) {
        dataDicChecksWindow++;
        const dic = obj.dataDic();
        if (dic && typeof dic === "object") {
          if (isAdDataDict(dic)) ad = true;
          if (isSuperTopicFeedDict(dic)) superTopic = true;
        }
      }
    }
  } catch (e) {
    debugLog(`inspectModelVerdict err: ${e}`);
  }
  return cacheVerdict(h, { ad, superTopic });
}

function shouldDropFeedObject(obj) {
  const wantAd = !!pref("feedads");
  const wantST = !!pref("hideSuperTopic");
  if (!wantAd && !wantST) return false;
  const v = inspectModelVerdict(obj, 0);
  return (wantAd && v.ad) || (wantST && v.superTopic);
}

// ============================================================================
// 3. 信息流与评论区广告 Hook
// ============================================================================

// 3a. 现代微博 WBS3 卡片组：WBSCellCardGroup (GTWeibo 2025/10 实测路径)
//     支持 creatCellCards 在后台线程执行的情况：在主线程 cards/numberOfItems/cellCardAtIndex:
//     按句柄 + 原始长度懒计算并缓存，确保三者返回完全一致不触发 CollectionView 越界崩溃。
const groupCache = new Map();
let inGroupCards = false;

function filterGroupCardsArray(groupObj, raw) {
  if (!pref("feedads") && !pref("hideSuperTopic")) return null;
  if (!groupObj || !groupObj.__h || !Array.isArray(raw) || !raw.length) return null;
  const h = groupObj.__h;

  const existing = groupCache.get(h);
  if (existing && existing.origLen === raw.length) {
    return existing.dropped > 0 ? existing.kept : null;
  }

  const kept = [];
  let dropped = 0;
  for (const card of raw) {
    if (shouldDropFeedObject(card)) {
      dropped++;
    } else {
      kept.push(card);
    }
  }

  if (groupCache.size >= 256) {
    const firstKey = groupCache.keys().next().value;
    groupCache.delete(firstKey);
  }
  groupCache.set(h, { origLen: raw.length, kept, dropped });
  if (dropped > 0) {
    debugLog(`WBSCellCardGroup dropped ${dropped}/${raw.length}`);
    return kept;
  }
  return null;
}

function ensureGroupCache(groupObj, expectedOrigLen) {
  if (!groupObj || !groupObj.__h) return null;
  const existing = groupCache.get(groupObj.__h);
  if (existing && (expectedOrigLen < 0 || existing.origLen === expectedOrigLen)) {
    return existing.dropped > 0 ? existing.kept : null;
  }
  if (inGroupCards) return null;
  inGroupCards = true;
  let raw = null;
  try {
    raw = groupObj.cards();
  } finally {
    inGroupCards = false;
  }
  return filterGroupCardsArray(groupObj, raw);
}

if (hasMethod("WBSCellCardGroup", "cards")) {
  installHook("WBSCellCardGroup", "creatCellCards", (self, orig) => {
    if (self && self.__h) groupCache.delete(self.__h);
    orig();
  });

  installHook("WBSCellCardGroup", "cards", (self, orig) => {
    const raw = orig();
    if (inGroupCards || (!pref("feedads") && !pref("hideSuperTopic"))) return raw;
    try {
      const kept = filterGroupCardsArray(self, raw);
      if (kept !== null) return kept;
    } catch (e) {
      debugLog(`WBSCellCardGroup cards err: ${e}`);
    }
    return raw;
  });

  installHook("WBSCellCardGroup", "numberOfItems", (self, orig) => {
    const origN = orig();
    if (!pref("feedads") && !pref("hideSuperTopic")) return origN;
    try {
      const n = Number(origN);
      if (n <= 0) return origN;
      const kept = ensureGroupCache(self, n);
      if (kept !== null) return kept.length;
    } catch (e) {}
    return origN;
  });

  installHook("WBSCellCardGroup", "cellCardAtIndex:", (self, orig, idx) => {
    if (!pref("feedads") && !pref("hideSuperTopic")) return orig(idx);
    try {
      const kept = ensureGroupCache(self, -1);
      if (kept !== null) {
        const i = Number(idx);
        if (i >= 0 && i < kept.length) return kept[i];
      }
    } catch (e) {}
    return orig(idx);
  });
}

// 3b. 经典/兼容信息流数组过滤
installHook("WBFeedGroup", "status", (self, orig) => {
  const arr = orig();
  if (!Array.isArray(arr) || !arr.length || (!pref("feedads") && !pref("hideSuperTopic"))) return arr;
  try {
    const kept = arr.filter(item => !shouldDropFeedObject(item));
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
    const kept = arr.filter(card => !shouldDropFeedObject(card));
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
      const cname = safeClassName(card);
      if (cname === "WBPageSingleTextCard" && card.respondsToSelector_("promotion")) {
        const p = card.promotion();
        if (p !== null && p !== undefined) return false;
      }
      return !shouldDropFeedObject(card);
    });
    if (kept.length < arr.length) {
      debugLog(`WBPageMultiCardCard.subcards dropped ${arr.length - kept.length}/${arr.length}`);
      return kept;
    }
  } catch (e) {}
  return arr;
});

// 3c. 评论区广告（WBTrendCommentCellData / WBContentHeaderTrendCell / WBTrendCommentCell）
function filterCommentCellModels(arr, tag) {
  if (!Array.isArray(arr) || !arr.length || !pref("commentads")) return arr;
  try {
    const kept = arr.filter(m => {
      if (!m || !m.__h) return true;
      const cname = safeClassName(m);
      if (cname === "WBTrendCommentCellData" || cname.includes("AdComment") || cname.includes("TrendAd")) {
        return false;
      }
      return !shouldDropFeedObject(m);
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
// 4. 底部 Tab 栏隐藏「视频」与「超话」并自动等宽重排（不改动 viewControllers 防越界）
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

// 记录每个底栏按钮初始 X 坐标以便多次 layoutSubviews 保持原有从左到右顺序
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

let hookedOverlay = false;
for (const clsName of ["WBTabBarOverlay", "WBCustomTabBarOverlay"]) {
  if (hasMethod(clsName, "layoutSubviews")) {
    installHook(clsName, "layoutSubviews", (self, orig) => {
      orig();
      layoutCleanTabContainer(self, clsName);
    });
    hookedOverlay = true;
  }
  if (hasMethod(clsName, "setItems:animated:")) {
    installHook(clsName, "setItems:animated:", (self, orig, items, anim) => {
      orig(items, anim);
      layoutCleanTabContainer(self, clsName + ".setItems");
    });
  }
}

if (hasMethod("WBTabBar", "setItems:animated:")) {
  installHook("WBTabBar", "setItems:animated:", (self, orig, items, anim) => {
    orig(items, anim);
    const ov = safeCall(self, "tabBarOverlay");
    if (ov && ov.__h) layoutCleanTabContainer(ov, "WBTabBar.overlay");
    else layoutCleanTabContainer(self, "WBTabBar");
  });
}
if (!hookedOverlay && hasMethod("UITabBar", "layoutSubviews")) {
  installHook("UITabBar", "layoutSubviews", (self, orig) => {
    orig();
    layoutCleanTabContainer(self, "UITabBar");
  });
}

function sweepTabBarsNow() {
  for (const name of ["WBTabBarOverlay", "WBCustomTabBarOverlay", "WBTabBar", "UITabBar"]) {
    try {
      const list = views(name) || [];
      for (const v of list) {
        layoutCleanTabContainer(v, `sweep:${name}`);
      }
      if (list.length && (name === "WBTabBarOverlay" || name === "WBCustomTabBarOverlay")) break;
    } catch (e) {}
  }
}

// ============================================================================
// 5. 首页顶部栏去除「超话」入口（如左上角超话抽屉按钮 / 顶部频道中的超话按钮）
// ============================================================================
const hiddenTopControls = new Set();

function isTopSuperTopicButton(view) {
  if (!view || !view.__h) return false;
  try {
    const f = view.frame();
    if (!Array.isArray(f) || f.length < 4) return false;
    // 仅处理小尺寸导航/标签按钮，绝不误伤整页容器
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
    // 1. WBNewHomeNavTitleView 中的标题按钮
    const navViews = views("WBNewHomeNavTitleView") || [];
    for (const nv of navViews) {
      const btns = safeCall(nv, "titleButtons");
      if (Array.isArray(btns)) {
        for (const b of btns) {
          if (!b || !b.__h) continue;
          if (isTopSuperTopicButton(b)) {
            b.setHidden_(hideST);
            b.setUserInteractionEnabled_(!hideST);
            if (hideST) hiddenTopControls.add(b.__h);
            else hiddenTopControls.delete(b.__h);
          }
        }
      }
    }

    // 2. 顶部导航栏区域（y < 140）内的 UIButton
    const allBtns = views("UIButton") || [];
    for (const btn of allBtns) {
      if (!btn || !btn.__h) continue;
      // 跳过已由 TabBar 处理的按钮
      const cn = safeClassName(btn);
      if (cn.includes("TabBar")) continue;
      const win = safeCall(btn, "window");
      if (!win || !win.__h) continue;
      const rectInWin = btn.respondsToSelector_("convertRect:toView:")
        ? btn.convertRect_toView_(btn.bounds(), null)
        : btn.frame();
      if (!Array.isArray(rectInWin) || rectInWin[1] > 140 || rectInWin[1] < -10) continue;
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

installHook("WBNewHomeNavTitleView", "layoutSubviews", (self, orig) => {
  orig();
  if (pref("hideSuperTopic")) sweepTopSuperTopicEntries();
});

// ============================================================================
// 6. 默认进入「最新微博」分组（每次进程会话仅自动切换一次，不锁死用户手动切组）
// ============================================================================
let didAutoSwitchLatest = false;

function findLatestFeedGroup() {
  try {
    const Mgr = cls("WBFeedGroupManager");
    if (!Mgr || !Mgr.respondsToSelector_("sharedManager")) return null;
    const mgr = Mgr.sharedManager();
    if (!mgr || !mgr.__h || !mgr.respondsToSelector_("getGroupArrayWithGroupType:")) return null;

    for (const gtype of [0, 1, 2]) {
      const arr = mgr.getGroupArrayWithGroupType_(gtype);
      if (!Array.isArray(arr) || !arr.length) continue;
      for (const g of arr) {
        if (!g || !g.__h) continue;
        const name = safeCall(g, "name");
        const navTitle = safeCall(g, "navgationTitle");
        if (name === "最新微博" || navTitle === "最新微博") {
          const gt = g.respondsToSelector_("groupType") ? Number(g.groupType()) : gtype;
          debugLog(`found latest group name=${name} groupID=${safeCall(g, "groupID")} type=${gt}`);
          return { group: g, groupType: gt };
        }
      }
    }
  } catch (e) {
    debugLog(`findLatestFeedGroup err: ${e}`);
  }
  return null;
}

function findHomeViewController() {
  try {
    const UIApp = cls("UIApplication");
    if (!UIApp) return null;
    const app = UIApp.sharedApplication();
    const wins = safeCall(app, "windows") || [];
    const targetCls = cls("BaseHomeViewViewController");
    const visited = new Set();

    function walkVC(vc, depth) {
      if (!vc || !vc.__h || depth > 8 || visited.has(vc.__h)) return null;
      visited.add(vc.__h);
      if (targetCls && vc.isKindOfClass_(targetCls)) return vc;
      const cn = safeClassName(vc);
      if (cn.includes("HomeView") && vc.respondsToSelector_("groupItemBeClick:groupType:")) return vc;

      for (const sel of ["selectedViewController", "topViewController", "visibleViewController", "presentedViewController"]) {
        const sub = safeCall(vc, sel);
        const found = walkVC(sub, depth + 1);
        if (found) return found;
      }
      for (const arrSel of ["viewControllers", "childViewControllers"]) {
        const arr = safeCall(vc, arrSel);
        if (Array.isArray(arr)) {
          for (const sub of arr) {
            const found = walkVC(sub, depth + 1);
            if (found) return found;
          }
        }
      }
      return null;
    }

    for (const w of wins) {
      const root = safeCall(w, "rootViewController");
      const found = walkVC(root, 0);
      if (found) return found;
    }
  } catch (e) {}
  return null;
}

function trySwitchToLatestGroup(reason, vcOverride) {
  if (!pref("defaultLatest") || didAutoSwitchLatest) return;
  try {
    const vc = vcOverride || findHomeViewController();
    if (!vc || !vc.__h) {
      debugLog(`defaultLatest(${reason}): HomeVC not found yet`);
      return;
    }
    const found = findLatestFeedGroup();
    if (!found) {
      debugLog(`defaultLatest(${reason}): 最新微博 group not found in WBFeedGroupManager`);
      return;
    }
    // 若顶栏存在「关注/推荐」切换，确保选中索引 0（关注）
    const navTitle = safeCall(vc, "navTitleView");
    if (navTitle && navTitle.__h && navTitle.respondsToSelector_("selectedIndex") && Number(navTitle.selectedIndex()) !== 0) {
      if (navTitle.respondsToSelector_("clickTitleViewBtnAtIndex:")) {
        navTitle.clickTitleViewBtnAtIndex_(0);
      } else if (navTitle.respondsToSelector_("setSelectedIndex:animated:")) {
        navTitle.setSelectedIndex_animated_(0, false);
      }
    }
    if (vc.respondsToSelector_("groupItemBeClick:groupType:")) {
      vc.groupItemBeClick_groupType_(found.group, found.groupType);
      didAutoSwitchLatest = true;
      say(`WBNoAds: switched home feed to 最新微博 (${reason})`);
    }
  } catch (e) {
    debugLog(`defaultLatest(${reason}) err: ${e}`);
  }
}

installHook("BaseHomeViewViewController", "mainTimelineDidAppear", (self, orig) => {
  orig();
  if (pref("defaultLatest") && !didAutoSwitchLatest) {
    after(0.4, () => trySwitchToLatestGroup("mainTimelineDidAppear", self));
  }
  if (pref("hideSuperTopic")) after(0.3, sweepTopSuperTopicEntries);
});

installHook("BaseHomeViewViewController", "viewDidAppear:", (self, orig, anim) => {
  orig(anim);
  if (pref("defaultLatest") && !didAutoSwitchLatest) {
    after(0.6, () => trySwitchToLatestGroup("viewDidAppear", self));
  }
  if (pref("hideSuperTopic")) after(0.3, sweepTopSuperTopicEntries);
});

// ============================================================================
// 7. 诊断探针（仅开启 probe 时运行，平时零开销）
//    打印实时 TabBar、根控制器、首页 VC、顶部按钮、分组列表与可见列表数据源，
//    用于在微博新版改名时一次抓齐全部真实类名与 selector。
// ============================================================================
let probeDone = false;

function runProbe(reason) {
  if (!pref("probe")) return;
  try {
    debugLog(`=== WBNoAds probe (${reason}) ===`);

    // 1. 探测核心类是否存在
    const probeClasses = [
      "WBAdSdkFlashAdView", "WBS3ItemModelFactory", "WBSCellCardGroup",
      "WBS3CollectionViewManager", "WBTabBarController", "WBTabBarOverlay",
      "WBCustomTabBarOverlay", "WBTabBar", "BaseHomeViewViewController",
      "WBNewHomeNavTitleView", "WBFeedGroupManager", "WBFeedGroup",
      "WBFeedListViewController", "WBStatus", "WBContentBaseViewModel",
    ];
    const present = probeClasses.filter(c => !!cls(c));
    debugLog(`classes present (${present.length}/${probeClasses.length}): ${present.join(", ")}`);

    // 2. 探测 Root VC 与 TabBar 结构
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
            const title = safeCall(vc, "title") || safeCall(top, "title") || "";
            return `${idx}:${safeClassName(vc)}->${safeClassName(top)}(${title})`;
          });
          debugLog(`rootVC=${rName} tabs=[${desc.join(" | ")}]`);
        } else {
          debugLog(`rootVC=${rName}`);
        }
        break;
      }
    }

    // 3. 探测可见 TabBar 按钮文本与类名
    for (const tbName of ["WBTabBarOverlay", "WBTabBar", "UITabBar"]) {
      const list = views(tbName) || [];
      if (!list.length) continue;
      for (const tb of list) {
        const subs = safeCall(tb, "buttons") || safeCall(tb, "subviews") || [];
        const items = [];
        for (const s of subs) {
          if (!s || !s.__h) continue;
          const lbls = collectViewText(s, 0);
          const f = safeCall(s, "frame");
          if (lbls.length || safeClassName(s).includes("Tab")) {
            items.push(`${safeClassName(s)}[${lbls.join("/")}]@${f ? Math.round(f[0]) + "," + Math.round(f[2]) : "?"}`);
          }
        }
        debugLog(`tabView ${tbName} (${items.length}): ${items.join(" ; ")}`);
      }
    }

    // 4. 探测顶部区域（y < 140）按钮/标签
    const topBtns = [];
    for (const b of (views("UIButton") || [])) {
      if (!b || !b.__h) continue;
      const f = b.respondsToSelector_("convertRect:toView:") ? b.convertRect_toView_(b.bounds(), null) : safeCall(b, "frame");
      if (!Array.isArray(f) || f[1] > 140 || f[1] < -10) continue;
      const lbls = collectViewText(b, 0);
      if (lbls.length) topBtns.push(`${safeClassName(b)}[${lbls.join("/")}]@${Math.round(f[0])},${Math.round(f[1])}`);
    }
    if (topBtns.length) debugLog(`topButtons: ${topBtns.slice(0, 16).join(" ; ")}`);

    // 5. 探测 WBFeedGroupManager 分组列表
    const Mgr = cls("WBFeedGroupManager");
    if (Mgr && Mgr.respondsToSelector_("sharedManager")) {
      const mgr = Mgr.sharedManager();
      if (mgr && mgr.__h && mgr.respondsToSelector_("getGroupArrayWithGroupType:")) {
        for (const gt of [0, 1]) {
          const arr = mgr.getGroupArrayWithGroupType_(gt);
          if (Array.isArray(arr) && arr.length) {
            const names = arr.slice(0, 12).map(g => `${safeCall(g, "name")}(${safeCall(g, "groupID")})`);
            debugLog(`feedGroups[type=${gt}]: ${names.join(", ")}`);
          }
        }
      }
    }

    // 6. 探测可见列表 CollectionView / TableView 数据源
    for (const listCls of ["UICollectionView", "UITableView"]) {
      const lists = views(listCls) || [];
      const seen = [];
      for (const lv of lists) {
        const ds = safeCall(lv, "dataSource");
        const del = safeCall(lv, "delegate");
        const sig = `${safeClassName(lv)}(ds=${safeClassName(ds)},del=${safeClassName(del)})`;
        if (!seen.includes(sig)) seen.push(sig);
      }
      if (seen.length) debugLog(`lists ${listCls}: ${seen.slice(0, 6).join(" ; ")}`);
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
  groupCache.clear();
  verdictCache.clear();
  sweepTabBarsNow();
  sweepTopSuperTopicEntries();
  if (pref("defaultLatest") && !didAutoSwitchLatest) {
    trySwitchToLatestGroup("prefs");
  }
  if (pref("probe")) {
    if (!probeDone) {
      probeDone = true;
      after(1.0, () => runProbe("prefs"));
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
  trySwitchToLatestGroup("init1");
});

after(3.5, () => {
  sweepTabBarsNow();
  sweepTopSuperTopicEntries();
  trySwitchToLatestGroup("init2");
  if (pref("probe")) runProbe("init");
});

say(
  `WBNoAds ${VERSION} ready (always ${stats.alwaysOk}/${stats.alwaysOk + stats.alwaysMiss}, ` +
  `hook ${stats.hookOk}/${stats.hookOk + stats.hookMiss})`
);
