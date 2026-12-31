// 小红书去广告 (XHSNoAds) - jinsb 2.0 App 插件 ("app": "com.xingin.discover")
//
// 目标符号来源：
//   - 来自 com.xingin.discover ObjC 运行时元数据转储 (0000000000-ops/xhs-tweak-build/objc_metadata.json)
//   - 全部类与 selector 在注入时均按运行时存在性动态校验，缺失时跳过并记日志，不崩溃。
//
// 线程与容器约束（基于 34306/jinsb Script.m / Hook.m 实现）：
//   - always() 直接通过 class_replaceMethod 替换为返回 0/1 的常量函数，全线程生效、零额外开销。
//   - filter() 在目标进程内直接用 [array filteredArrayUsingPredicate:] 替换数组参数，全线程生效；
//     因返回不可变 NSArray，仅用于接收 NSArray 的方法，绝不用于 NSMutableArray setter。
//   - hook() 仅在主线程触发 JS 回调（后台线程自动直通原方法），此处仅用于补充拦截自定义 description 的模型。

const VERSION = "1.0.2";
let logBudget = 200;
const say = msg => {
  if (logBudget > 0) {
    logBudget--;
    log(msg);
  }
};
const debugLog = msg => {
  if (pref("probe")) say(msg);
};

// 安全检查目标类与实例/类方法是否存在于当前小红书版本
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

// ============================================================================
// 1. 常量返回类 Hook (always) — 全线程生效
//    格式：[classSpec, selector, returnValue (0 或 1)]
// ============================================================================
const ALWAYS_GROUPS = {
  // 开屏广告（含后台回前台的热启动开屏、UDP 预决策与路由跳转）
  splash: [
    ["XYSplashAdsCherryPickManager", "startSplashAdsProcessWithIsHot:fromDeeplink:", 0],
    ["XYSplashAdsCherryPickManager", "showSplashUI", 0],
    ["XYSplashAdsCherryPickManager", "willShowSplash", 0],
    ["XYSplashAdsCherryPickManager", "showingSplash", 0],
    ["XYSplashAdsCherryPickManager", "startUdpRequestBeforeNetworkLaunchItemFromDeeplink:", 0],
    ["_TtC11XYAdsSplash21XYAdsSplashServiceImp", "launchSplashAdsBeforeNetWorkFromDeepLink:", 0],
    ["_TtC11XYAdsSplash21XYAdsSplashServiceImp", "launchSplashAdsWithIsHot:fromDeepLink:", 0],
    ["_TtC11XYAdsSplash21XYAdsSplashServiceImp", "showSplashAds", 0],
    ["_TtC11XYAdsSplash21XYAdsSplashServiceImp", "willShowSplashAds", 0],
    ["XYPHSplashAdsManager_CPT", "updateSplashAdsConfig", 0],
    ["XYPHSplashAdsConfig_CPT", "currentAdsGroups", 0],
    ["XYPHSplashAdsConfig_CPT", "adsGroups", 0],
    ["_TtC11XYAdsSplash14XYSplashRouter", "performToDestination:context:", 0],
  ],

  // 首页发现流第 2/6 位强插广告 & 开屏联动信息流广告
  homefeed: [
    ["XYIndepHomeFeedDataSource", "insert2PostionAd", 0],
    ["XYIndepHomeFeedDataSource", "insert2Remove6Ad", 0],
    ["XYIndepHomeFeedDataSource", "realPerfomSecondPositionAdAction", 0],
    ["XYIndepHomeFeedDataSource", "handleSplashAdLinkedNoteInfoAdId:noteJsonString:decisionResult:", 0],
    ["XYIndepHomeFeedDataSource", "handleSplashAdUserAction:", 0],
    ["XYIndepHomeFeedDataSource", "secondPosiAdInfo", 0],
    ["XYIndepHomeFeedDataSource", "setSecondPosiAdInfo:", 0],
    ["XYEXHomeFeedViewController", "handleSplashAdLinkedNoteInfo:", 0],
  ],

  // 视频流中插广告开关与缓存
  videofeed: [
    ["+XYVFExpManager", "vfMidRollAdEnable", 0],
    ["+XYVFExpManager", "adsMidRollPreAdNewVersionEnable", 0],
    ["XYVFVideoContentModel", "midRollCache", 0],
    ["XYVFVideoContentModel", "queryMidRollCache", 0],
    ["XYVFVideoContentModel", "updateMidRollData:", 0],
    ["XYVFVideoContentModel", "setMidRollCache:", 0],
  ],

  // 搜索推荐顶部广告（保留 XYPHSRNoteContainerModel.ads 可读，供下方 filter 整条剔除广告卡片，避免留白）
  search: [
    ["XYPHSRNotesRecommendModel", "ads", 0],
    ["XYPHSRNotesRecommendModel", "setAds:", 0],
    ["XYPHSRNotesDataSource", "loadedAds", 0],
  ],

  // 笔记详情与评论区广告位
  comment: [
    ["XYVFVideoContentModel", "adsComment", 0],
    ["XYVFVideoContentModel", "setAdsComment:", 0],
    ["XYVFVideoContentModel", "adsViewComment", 0],
    ["XYVFVideoContentModel", "setAdsViewComment:", 0],
    ["XYVFVideoContentModel", "adsCmtTopModel", 0],
    ["XYVFVideoContentModel", "setAdsCmtTopModel:", 0],
    ["_TtC11XYNoteBasic14XYPortraitNote", "adsComment", 0],
    ["_TtC11XYNoteBasic14XYPortraitNote", "setAdsComment:", 0],
    ["_TtC11XYNoteBasic14XYPortraitNote", "adsViewComment", 0],
    ["_TtC11XYNoteBasic14XYPortraitNote", "setAdsViewComment:", 0],
    ["_TtC11XYNoteBasic14XYPortraitNote", "adsCmtTopModel", 0],
    ["_TtC11XYNoteBasic14XYPortraitNote", "setAdsCmtTopModel:", 0],
    ["_TtC12XYNoteModule14AdsCommentView", "updateWithAdsComment:isVideo:", 0],
    ["_TtC12XYNoteModule14AdsCommentView", "setAdsComment:", 0],
    ["_TtC12XYNoteModule16AdsCommentWidget", "updateWithAdsComment:", 0],
    ["_TtC12XYNoteModule16AdsCommentWidget", "setAdsComment:", 0],
    ["_TtC12XYNoteModule18NoteAdsCommentView", "setAdsComment:", 0],
    ["_TtC12XYNoteModule18CommentOutlineView", "setAdsCommentView:", 0],
    ["_TtC12XYNoteModule18CommentOutlineView", "setAdsCommentWidget:", 0],
    ["_TtC12XYNoteModule18CommentOutlineView", "noAdsComment", 1],
    ["XYAdsTopCommentSlotView", "updateWithModel:", 0],
  ],
};

// ============================================================================
// 2. NSPredicate 数组过滤 (filter) — 全线程生效、零 JS 往返
//    所有属性访问前均通过 CAST(SELF, "NSString") BEGINSWITH "<ClassName:" 守卫，
//    防止对未实现对应 key 的对象或纯 Swift 对象访问 KVC 导致崩溃。
// ============================================================================
const isClass = name => `CAST(SELF, "NSString") BEGINSWITH "<${name}:"`;
const dropClasses = names => names.map(n => `NOT (${isClass(n)})`).join(" AND ");

// 首页/发现流纯广告卡片类（含 Swift 运行时类名与 mangled 名双保险）
const HOME_PURE_AD_CLASSES = [
  "XYAKHomeFeedAdModel",
  "XYAKHomeFeedNativeVideoBannerCellModel",
  "XYPHADBanner",
  "XYEXNativeBanner",
  "XYPHExploreADBannerCardViewModel",
  "XYAdsBannerCellModel",
  "XYAdsNoteCellModel",
  "XYAdsTUCellModel",
  "XYAdsBusiness.XYAKHomeFeedTUCardCellModel",
  "_TtC13XYAdsBusiness27XYAKHomeFeedTUCardCellModel",
  "XYAdsBusiness.XYAKHomeFeedImageCardCellModel",
  "_TtC13XYAdsBusiness30XYAKHomeFeedImageCardCellModel",
];

// 首页/发现流保留条件（保留非广告项）
// 实机日志证实 XYEXExploreNote 重写了 -description，格式为 "NoteId:...,NoteTitle:...,UserId:..."，
// 因此同时匹配 "NoteId:" 与 "<XYEXExploreNote:" 前缀。
const isExploreNote = `(CAST(SELF, "NSString") BEGINSWITH "NoteId:" OR ${isClass("XYEXExploreNote")})`;
const HOME_FEED_KEEP = [
  dropClasses(HOME_PURE_AD_CLASSES),
  `(NOT (${isExploreNote}) OR (SELF.isAds == NO AND SELF.adsInfo == nil AND (SELF.isAdsNumber == nil OR SELF.isAdsNumber.intValue == 0)))`,
  `(NOT (${isClass("XYEXLiveNote")}) OR (SELF.isAds == NO AND (SELF.isAdsNumber == nil OR SELF.isAdsNumber.intValue == 0)))`,
  `(NOT (${isClass("XYEXLiveV2Note")}) OR (SELF.isAds == NO AND SELF.adsInfo == nil AND (SELF.isAdsNumber == nil OR SELF.isAdsNumber.intValue == 0)))`,
  `(NOT (${isClass("XYPHFeedNote")}) OR (SELF.adsInfo == nil AND SELF.adInfo == nil AND (SELF.isAdsNumber == nil OR SELF.isAdsNumber.intValue == 0)))`,
].join(" AND ");

// 视频流保留条件
const VIDEO_FEED_KEEP = [
  dropClasses(["XYAdsBase.VFAdViewModel", "_TtC9XYAdsBase13VFAdViewModel"]),
  `(NOT (${isClass("XYVFVideoContentViewModel")}) OR (SELF.isAdvertisement == NO AND SELF.isListAds == NO))`,
  `(NOT (${isClass("XYVFVideoContentModel")}) OR (SELF.advertisement == nil AND (SELF.isAdsNumber == nil OR SELF.isAdsNumber.intValue == 0)))`,
].join(" AND ");

// 搜索结果保留条件
const SEARCH_PURE_AD_CLASSES = [
  "XYAdsBannerCellModel",
  "XYAdsNoteCellModel",
  "XYAdsSearchLiveCellModel",
  "XYAdsTUCellModel",
];
const SEARCH_KEEP = [
  dropClasses(SEARCH_PURE_AD_CLASSES),
  `(NOT (${isClass("XYPHSRNoteContainerModel")}) OR (SELF.ads == nil AND SELF.modelType != "ads" AND (SELF.note == nil OR SELF.note.isAdsNumber == nil OR SELF.note.isAdsNumber.intValue == 0)))`,
  `(NOT (${isClass("XYPHSRNote")}) OR (SELF.isAdsNumber == nil OR SELF.isAdsNumber.intValue == 0))`,
].join(" AND ");

// 注意：绝不对 XYIndepHomeFeedDataSource.setMutableModelList: 使用 filter()（其 ivar 为 NSMutableArray）。
// 以下方法经元数据核验均接收不可变 NSArray 参数。
const FILTER_GROUPS = {
  homefeed: [
    ["XYIndepHomeFeedDataSource", "validateModels:", 0, HOME_FEED_KEEP],
    ["XYIndepHomeFeedDataSource", "filterDeDupNotesIfNeeded:", 0, HOME_FEED_KEEP],
    ["XYIndepHomeFeedDataSource", "filterDuplicateLive:isRefresh:", 0, HOME_FEED_KEEP],
    ["XYIndepHomeFeedDataSource", "filterWeakNetNodes:", 0, HOME_FEED_KEEP],
    ["XYEXExploreNotesViewModel", "addNotes:", 0, HOME_FEED_KEEP],
    ["XYEXExploreNotesViewModel", "populateWithNotes:fromCache:", 0, HOME_FEED_KEEP],
  ],
  videofeed: [
    ["XYVFVideoDataSource", "addViewModels:", 0, VIDEO_FEED_KEEP],
    ["XYVFVideoDataSource", "addViewModels:atIndex:", 0, VIDEO_FEED_KEEP],
    ["XYVFVideoDataSource", "addViewModels:atIndex:ignoreRepeat:", 0, VIDEO_FEED_KEEP],
    ["XYVFVideoDataSource", "addViewModels:enterNoteId:isReplaceEnter:", 0, VIDEO_FEED_KEEP],
    ["XYVFVideoAbstractDataSource", "setViewModelList:", 0, VIDEO_FEED_KEEP],
    ["XYVFVideoAbstractDataSource", "replaceViewModelList:", 0, VIDEO_FEED_KEEP],
    ["XYVFVideoAbstractDataSource", "replaceViewModelListByNotes:", 0, VIDEO_FEED_KEEP],
  ],
  search: [
    ["XYPHSRNotesData", "setItems:", 0, SEARCH_KEEP],
    ["XYPHSRNotesData", "updateItems:", 0, SEARCH_KEEP],
    ["XYPHSRNotesData", "setRecommendItems:", 0, SEARCH_KEEP],
    ["XYPHSRNotesDataSource", "processItems:", 0, SEARCH_KEEP],
  ],
};

// ============================================================================
// 3. 安装 always() 与 filter()，并按开关分组管理
// ============================================================================
const switches = { splash: [], homefeed: [], videofeed: [], search: [], comment: [] };
const stats = { alwaysOk: 0, alwaysMiss: 0, filterOk: 0, filterMiss: 0, hookOk: 0 };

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

// ============================================================================
// 4. 主线程兜底 Hook：XYIndepHomeFeedDataSource.appendModels:
//    XYEXExploreNote 重写了 -description，若某版本中其 description 不以
//    "<XYEXExploreNote:" 开头，NSPredicate 无法凭前缀识别；此处在主线程
//    直接按真实类名与属性方法判断，作为双保险。
// ============================================================================
const PURE_AD_CLASS_SET = new Set(HOME_PURE_AD_CLASSES);
const classCaps = {};

function inspectCaps(item, className) {
  if (classCaps[className]) return classCaps[className];
  const caps = {
    pureAd: PURE_AD_CLASS_SET.has(className),
    isAds: !!item.respondsToSelector_("isAds"),
    adsInfo: !!item.respondsToSelector_("adsInfo"),
    adInfo: !!item.respondsToSelector_("adInfo"),
    isAdsNumber: !!item.respondsToSelector_("isAdsNumber"),
  };
  classCaps[className] = caps;
  if (pref("probe")) {
    let prefix = "";
    try {
      prefix = String(item.description()).slice(0, 64).replace(/\s+/g, " ");
    } catch (e) {}
    debugLog(`seen feed model ${className} caps=${JSON.stringify(caps)} desc="${prefix}"`);
  }
  return caps;
}

function isHomeFeedAdItem(item) {
  if (!item || typeof item !== "object" || !item.__h) return false;
  try {
    const className = String(item.class());
    const caps = inspectCaps(item, className);
    if (caps.pureAd) return true;
    if (caps.isAds && !!item.isAds()) return true;
    if (caps.adsInfo && item.adsInfo() !== null) return true;
    if (caps.adInfo && item.adInfo() !== null) return true;
    if (caps.isAdsNumber) {
      const n = item.isAdsNumber();
      if (n !== null && n !== undefined && Number(n) > 0) return true;
    }
  } catch (e) {
    debugLog(`isHomeFeedAdItem error: ${e}`);
  }
  return false;
}

if (hasMethod("XYIndepHomeFeedDataSource", "appendModels:")) {
  if (hook("XYIndepHomeFeedDataSource", "appendModels:", (self, orig, models) => {
    if (!pref("homefeed") || !Array.isArray(models) || !models.length) {
      orig(models);
      return;
    }
    try {
      const kept = models.filter(m => !isHomeFeedAdItem(m));
      if (kept.length < models.length) {
        debugLog(`homefeed appendModels: filtered ${models.length - kept.length} ad(s), kept ${kept.length}`);
        orig(kept);
        return;
      }
    } catch (e) {
      debugLog(`appendModels filter error: ${e}`);
    }
    orig(models);
  })) {
    stats.hookOk++;
  }
}

// ============================================================================
// 5. 诊断模式实时列表探针（仅开启 probe 时运行，平时零开销）
//    jinsb 的 filter() 在目标进程内静默执行，不会输出日志。
//    此处在屏幕刷新或定时采样时打印当前 UICollectionView 的真实数据源与模型类型，
//    用以确认过滤是否命中以及 XYEXExploreNote.description() 的真实格式。
// ============================================================================
let probeScans = 0;
const lastSummaries = {};

function summarizeItems(tag, items) {
  if (!Array.isArray(items) || !items.length) return;
  const counts = {};
  let adCount = 0;
  for (const item of items) {
    if (!item || typeof item !== "object" || !item.__h) continue;
    let cname = "unknown";
    try { cname = String(item.class()); } catch (e) {}
    const ad = isHomeFeedAdItem(item);
    if (ad) adCount++;
    const key = cname + (ad ? "[AD]" : "");
    counts[key] = (counts[key] || 0) + 1;
  }
  const line = `${tag}: total=${items.length} adsLeft=${adCount} types=${JSON.stringify(counts)}`;
  if (line !== lastSummaries[tag]) {
    lastSummaries[tag] = line;
    debugLog(line);
  }
}

function scanVisibleLists(reason) {
  if (!pref("probe")) return;
  try {
    const lists = views("UICollectionView") || [];
    const seenDS = [];
    for (const cv of lists) {
      try {
        const ds = cv.dataSource();
        const del = cv.delegate();
        const dsName = ds && ds.__h ? String(ds.class()) : "none";
        const delName = del && del.__h ? String(del.class()) : "none";
        if (!seenDS.includes(dsName)) {
          seenDS.push(dsName);
          debugLog(`probe(${reason}) CV ds=${dsName} del=${delName}`);
        }
        if (ds && ds.__h) {
          if (ds.respondsToSelector_("models")) summarizeItems(`${dsName}.models`, ds.models());
          else if (ds.respondsToSelector_("notes")) summarizeItems(`${dsName}.notes`, ds.notes());
          else if (ds.respondsToSelector_("items")) summarizeItems(`${dsName}.items`, ds.items());
          else if (ds.respondsToSelector_("dataSource")) {
            const inner = ds.dataSource();
            if (inner && inner.__h) {
              const inName = String(inner.class());
              if (inner.respondsToSelector_("models")) summarizeItems(`${inName}.models`, inner.models());
              else if (inner.respondsToSelector_("notes")) summarizeItems(`${inName}.notes`, inner.notes());
            }
          }
        }
        // 沿响应链查找所属 ViewController 的 dataSource / viewModel
        const VC = cls("UIViewController");
        for (let r = cv.nextResponder(), hops = 0; r && r.__h && hops < 8; r = r.nextResponder(), hops++) {
          if (VC && r.isKindOfClass_(VC)) {
            const vcName = String(r.class());
            if (r.respondsToSelector_("dataSource")) {
              const vds = r.dataSource();
              if (vds && vds.__h) {
                const vdsName = String(vds.class());
                if (vds.respondsToSelector_("models")) summarizeItems(`${vcName}->${vdsName}.models`, vds.models());
                else if (vds.respondsToSelector_("notes")) summarizeItems(`${vcName}->${vdsName}.notes`, vds.notes());
              }
            }
            break;
          }
        }
      } catch (e) {}
    }
    if (!seenDS.length) debugLog(`probe(${reason}): no UICollectionView on screen`);
  } catch (e) {
    debugLog(`probe(${reason}) err: ${e}`);
  }
}

for (const comp of ["XYEXHomeFeedCollectionComponent", "XYEXExploreFeedCollectionComponent"]) {
  if (hasMethod(comp, "didRefreshedCollectionViewData")) {
    if (hook(comp, "didRefreshedCollectionViewData", (self, orig) => {
      orig();
      if (pref("probe")) after(0.5, () => scanVisibleLists(`${comp}.refresh`));
    })) {
      stats.hookOk++;
    }
  }
}

after(3, () => scanVisibleLists("init"));
const stopProbeTimer = every(12, () => {
  if (!pref("probe")) return;
  if (++probeScans > 5) {
    stopProbeTimer();
    return;
  }
  scanVisibleLists(`tick${probeScans}`);
});

// ============================================================================
// 6. 开关同步与运行状态报告
// ============================================================================
function applyPrefs() {
  for (const key in switches) {
    const on = !!pref(key);
    for (const turn of switches[key]) turn(on);
  }
  if (pref("probe")) {
    probeScans = 0;
    for (const k in lastSummaries) delete lastSummaries[k];
  }
  debugLog(
    `prefs synced: splash=${!!pref("splash")} homefeed=${!!pref("homefeed")} ` +
    `videofeed=${!!pref("videofeed")} search=${!!pref("search")} comment=${!!pref("comment")}`
  );
}

applyPrefs();
onPrefs(applyPrefs);

say(
  `XHSNoAds ${VERSION} ready (always ${stats.alwaysOk}/${stats.alwaysOk + stats.alwaysMiss}, ` +
  `filter ${stats.filterOk}/${stats.filterOk + stats.filterMiss}, hook ${stats.hookOk})`
);
