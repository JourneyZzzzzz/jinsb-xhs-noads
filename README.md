# XHS NoAds — jinsb 2.0 小红书去广告插件源

面向 iOS `jinsb 2.0`（[34306/jinsb](https://github.com/34306/jinsb)）的小红书（`com.xingin.discover`）去广告插件源与源码工程。

## 功能与独立开关

全部开关位于 jinsb 2.0 插件设置页，修改后立即同步（已在屏幕上的旧卡片需下拉刷新或切页）：

| 设置项 | 默认 | 作用范围 |
|---|---|---|
| 去除开屏广告（含热启动） | 开 | 拦截热启动/回前台开屏决策、开屏路由与配置更新 |
| 去除首页与发现信息流广告 | 开 | 拦截首页第 2/6 位强插广告、开屏联动信息流广告，并在数据源层过滤纯广告卡片与带 `isAds`/`adsInfo`/`isAdsNumber` 标记的推广笔记 |
| 去除视频流与视频中插广告 | 开 | 关闭视频流中插广告开关与缓存，并在视频数据源层过滤广告视频模型 |
| 去除搜索结果与推荐广告 | 开 | 屏蔽搜索推荐位广告，并在搜索结果列表层整条剔除广告卡片（避免留白） |
| 去除笔记详情与评论区广告 | 开 | 屏蔽图文/视频笔记详情的评论区置顶广告、评论区广告卡片与广告控件 |
| 输出诊断日志 | 关 | 在 jinsb 的 Log 标签页输出缺失 Hook、过滤计数及首次遇到的信息流模型类名/前缀，用于新版小红书适配排查 |

## 目录结构

```text
jinsb-xhs-noads/
├── source/
│   ├── source.json                       # 插件源元数据
│   ├── icon.png                          # 源图标
│   └── tweaks/XHSNoAds/
│       ├── icon.png                      # 插件图标
│       ├── package.json                  # 插件清单（app: com.xingin.discover）
│       └── tweak.js                      # 去广告脚本源码
├── tools/
│   └── make_source.py                    # 按 jinsb 2.0 规范生成静态源（repo.json + packages/）
├── public/                               # 构建产物，可直接部署到 GitHub Pages 或任意 HTTPS/HTTP 静态服务器
│   ├── repo.json
│   ├── icon.png
│   ├── icons/com.ephs.xhsnoads.png
│   └── packages/com.ephs.xhsnoads-1.0.0.json
└── tests/
    └── verify_tweak.py                   # 离线静态校验脚本（含 ObjC 元数据交叉核验）
```

## 构建与校验

```bash
# 1. 构建可部署静态源目录 public/
python tools/make_source.py source -o public

# 2. 运行离线校验（不传 --metadata 时检查 JSON/SHA-256/pref/NSPredicate；传入元数据可核验全部类与方法签名）
python tests/verify_tweak.py --metadata /path/to/objc_metadata.json
```

## 发布与导入 jinsb 2.0

1. 将 `public/` 目录下的全部文件推送到任意静态站点（例如 GitHub Pages 的 `gh-pages` 分支或仓库 `docs/` 目录，或局域网 HTTP 服务器如 `python3 -m http.server 8080 -d public`）。
2. 打开 iPhone 上的 **jinsb 2.0**：
   - 先在 **Log** 标签页点击 **Inject** 完成 SpringBoard 注入。
   - 切到 **Sources** 标签页，添加静态源地址（指向 `public/` 根目录或直接指向 `repo.json` 的 URL），安装 **小红书去广告**。
   - 切到 **Apps** 标签页，找到 **小红书**（`com.xingin.discover`），点击 **Inject**（每次重启小红书后需重新点一次 Inject，这是 jinsb 2.0 的 App 注入机制决定的）。
3. 提示：jinsb App 注入是在小红书进程启动后挂载，因此**首次冷启动**的开屏广告可能发生在注入之前；注入完成后，后续切后台再回前台的热启动开屏、下拉刷新及浏览过程中的所有信息流/视频流/搜索/评论广告都会被拦截。

## 符号出处与版本适配说明

- 脚本内所有 Objective-C / Swift 运行时类名与方法签名均对照 `com.xingin.discover` 的真实 Mach-O ObjC 元数据转储（`0000000000-ops/xhs-tweak-build/objc_metadata.json`）核验，无臆造符号。
- `tweak.js` 启动时会自动逐条检查目标类与方法在当前安装的小红书版本中是否存在，缺失条目安全跳过并在 Log 中统计命中数（例如 `XHSNoAds 1.0.0 ready (always X/Y, filter A/B, hook 1)`）。
- 若小红书后续大版本重命名了某个类或方法，打开插件设置中的 **输出诊断日志**，重新进入小红书并刷新首页，在 jinsb 的 Log 中即可看到具体 `miss ...` 项和实际信息流模型类名；也可以按 `jinsb` 官方文档用 `inject cmd` 的 `enter com.xingin.discover` + `app cls("...")._shortMethodDescription()` 直接查询新签名。
