# XHS & Weibo NoAds — jinsb 2.0 插件源

面向 iOS `jinsb 2.0`（[34306/jinsb](https://github.com/34306/jinsb)）的小红书（`com.xingin.discover`）与微博（`com.sina.weibo`）去广告与界面净化插件源。

## 已包含插件

### 1. 小红书去广告 (`com.ephs.xhsnoads` / `com.xingin.discover`)

| 设置项 | 默认 | 作用范围 |
|---|---|---|
| 去除开屏广告（含热启动） | 开 | 拦截热启动/回前台开屏决策、开屏路由与配置更新 |
| 去除首页与发现信息流广告 | 开 | 拦截首页第 2/6 位强插广告、开屏联动信息流广告，并在数据源层过滤纯广告卡片与推广笔记 |
| 去除视频流与视频中插广告 | 开 | 关闭视频流中插广告开关与缓存，并在视频数据源层过滤广告视频模型 |
| 去除搜索结果与推荐广告 | 开 | 屏蔽搜索推荐位广告，并在搜索结果列表层整条剔除广告卡片 |
| 去除笔记详情与评论区广告 | 开 | 屏蔽图文/视频笔记详情的评论区置顶广告、评论区广告卡片与广告控件 |
| 输出诊断日志 | 关 | 在 jinsb 的 Log 页输出缺失 Hook、列表模型统计，用于新版适配排查 |

### 2. 微博去广告增强 (`com.ephs.wbnoads` / `com.sina.weibo`)

| 设置项 | 默认 | 作用范围 |
|---|---|---|
| 去除开屏广告与悬浮红包/抽奖 | 开 | 拦截 `WBAdSdkFlashAdView` 开屏广告、`WBAdInfo`、`WBReadRedPacketView` 与 `WBNavLotteryButton` |
| 去除信息流与发现页广告 | 开 | 过滤现代 `WBSCellCardGroup` 广告卡片（检查 `ad_actionlogs` / `adState` / `statusTypeName` 等）及兼容的 `WBFeedGroup` / `WBCardListBaseItem` / `WBPageMultiCardCard` 广告 |
| 去除评论区广告 | 开 | 过滤 `WBContentBaseViewModel` / `WBCommentViewModel` 中的 `WBTrendCommentCellData`，隐藏 `WBContentHeaderTrendCell` 与 `WBTrendCommentCell` |
| 去除底部 Tab 栏「视频」 | 开 | 隐藏底部 Tab 栏中的「视频 / 视频号」按钮并自动等宽重排剩余按钮，不改 `viewControllers` 数组避免索引越界 |
| 去除「超话」入口与推荐卡 | 开 | 隐藏底栏与顶部导航区域的「超话」入口按钮，并过滤信息流中的超话推荐卡片 |
| 默认进入「最新微博」分组 | 开 | 每次进程会话首次进入首页时通过 `WBFeedGroupManager` 与 `BaseHomeViewViewController` 自动切换到「最新微博」分组（切换后可自由手动切回其他分组） |
| 输出诊断日志 | 关 | 输出实时 TabBar 结构、根控制器、顶部按钮、分组列表与列表数据源，用于新版微博改名时快速定位 |

## 源地址（在 jinsb 2.0 的 Sources 页任选其一添加）

- 单文件内联源：`https://raw.githubusercontent.com/JourneyZzzzzz/jinsb-xhs-noads/main/xhs-noads-repo.json`
- 标准多文件源：`https://raw.githubusercontent.com/JourneyZzzzzz/jinsb-xhs-noads/main/docs/repo.json`
- GitHub Pages：`https://journeyzzzzzz.github.io/jinsb-xhs-noads/`

## 目录结构

```text
jinsb-xhs-noads/
├── source/
│   ├── source.json
│   ├── icon.png
│   └── tweaks/
│       ├── XHSNoAds/{icon.png,package.json,tweak.js}
│       └── WBNoAds/{icon.png,package.json,tweak.js}
├── tools/make_source.py
├── public/                        # 标准静态源输出
├── docs/                          # GitHub Pages 静态源输出
├── xhs-noads-repo.json            # 单文件内联源输出
└── tests/verify_tweak.py          # 离线静态校验脚本
```

## 构建与校验

```bash
python tools/make_source.py source -o public
python tools/make_source.py source -o docs
python tools/make_source.py source --inline xhs-noads-repo.json
python tests/verify_tweak.py --metadata /path/to/objc_metadata.json
```
