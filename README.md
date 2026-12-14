# 音乐榜

音乐榜是 licpp 个人开发的 BiliMusic 插件，插件 ID 为 `licpp.music-charts`。插件包含歌手、华语、英语、日语、韩语、ACG、原创和 Billboard 榜，并提供歌手歌曲排行。Billboard 在插件内显示当期 Hot 100 的 100 首歌曲，沿用官方名次。

## 本地运行

使用 Node 24、pnpm 12 和 Python 3.9 以上版本。构建锁定 [vendor](vendor/) 中的候选包。SDK、CLI 和标准界面包基于 [宿主 e52c7d06](https://github.com/licpp/BiliMusic-Desktop/commit/e52c7d06)。Vite 适配器基于 [Sunsy30/bilimusic-plugin](https://github.com/Sunsy30/bilimusic-plugin) 的 5ff3493，含标准页构建支持，尚未发布到 npm。

```sh
pnpm install --frozen-lockfile
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
pnpm typecheck
pnpm test
.venv/bin/python -m unittest discover -s tests
pnpm build
```

`pnpm build` 直接生成 `dist/plugin/production/licpp.music-charts-0.2.5.bmplugin`。浏览器预览使用 `.local/current-preview.json`。执行 `pnpm dev` 后访问 `/src/views/home/`，也可用 `MUSIC_CHARTS_PREVIEW` 指定快照路径。预览文件、原始取样和导出的数据分片均保留在忽略目录。

## 采集与核对

```sh
mkdir -p .local
.venv/bin/python -m scripts.collect .local/issues-2026-12-12.jsonl
.venv/bin/python -m scripts.enrich_apple .local/apple-2026-12-12.jsonl .local/issues-2026-12-12.jsonl
.venv/bin/python -m scripts.enrich_musicbrainz --week 2026-12-12 \
  --cache .local/musicbrainz-search-cache.json --output .local/musicbrainz-2026-12-12.jsonl \
  .local/issues-2026-12-12.jsonl .local/apple-2026-12-12.jsonl
.venv/bin/python -m scripts.generate --week 2026-12-12 \
  --output .local/current-preview.json --audit .local/current-audit.json \
  --reviews reviews/reference-recordings.json \
  --artist-lexicon ../BiliMusic/website/public/music-lexicon/lexicon-v1.json.gz \
  .local/issues-2026-12-12.jsonl .local/apple-2026-12-12.jsonl .local/musicbrainz-2026-12-12.jsonl
```

`--week` 表示汇总截止日期。每个来源使用七天窗口内最近一次完整榜期，详情保留各榜期日期和原始名次。QQ 音乐和网易云按榜源公布的名次深度采集。输入源按采集日期分别归档。支持历史的来源可指定 `来源=榜期`，例如 `billboard-hot-100=2026-12-12`。没有历史接口的来源使用已有归档。日榜快照只代表对应榜单更新时点。Apple RSS 的刷新时间可以变化而内容次序不变，短时拉取用于测接入成功率。

### 歌手和录音身份

- 生成和评估均可读取 BiliMusic 完整词库。词库只补充歌手别名。可通过重复传入 `--artist-profiles` 补充 MusicBrainz 艺人资料 JSON，资料中的别名遇到冲突时保留已有证据。榜源的艺人 ID 和官方重定向用于校验同名与迁移。 [MusicBrainz 数据结构](https://musicbrainz.org/doc/MusicBrainz_Database/Schema)
- 合作优先采用曲目页、榜源艺人列表或目录公开的逐位署名。MusicBrainz 补全在采集侧缓存，要求曲名、逐位署名和时长或 ISRC 一致，且只有一个录音候选。未解析的复合署名保留在歌曲详情和审计里，待核实的署名暂不计入个人歌手积分。 [MusicBrainz 录音](https://musicbrainz.org/doc/Recording)
- 录音先按平台曲目 ID、有效 ISRC、已核验的录音映射分组。其他匹配按完整歌手署名、版本、发行日和时长比较。同平台不同曲目 ID 需要更多一致证据。分组要求逐对兼容，存在多个不可兼容候选的记录进入审计。

可用 `scripts.check_netease_absences` 核对高位缺失。它要求曲名、署名、时长和曲库匹配，且要看到正向可播放证据才会记录为未进榜。疑似同一首已在榜的情况送回身份核对，查询失败和曲库无匹配均保留原状态。生成器通过 `--catalog-audit` 接收同一期核对结果。

### 封面和歌手头像

先生成榜期快照，再用同一期的选中榜源归档和生成快照时使用的身份核对输入补图。命令保留各榜顺序和榜源证据，并复用录音归并时已经确认的来源。

```sh
.venv/bin/python -m scripts.enrich_artwork \
  .local/experience-baseline.json .local/release-selected-inputs.jsonl \
  .local/release-recording-inputs.json .local/current-preview.json \
  --recording-artwork .local/artwork-by-provider.json \
  --reviewed-artwork reviews/artwork-recordings.json \
  --cache .local/artwork-cache
```

封面补正按来源录音 ID 记录目录证据。歌手头像用已确认的网易云艺人 ID 或 QQ 歌手 MID，图片需通过域名、路径、文件大小和解码核对。命令输出覆盖量。可换一个缓存目录重新检查远端响应。

## 排序口径

- 华语覆盖确认以中文演唱的录音，包含粤语录音和香港榜源。语种来自录音证据。发行市场、艺人国籍和曲名字符只提供核对线索。
- ACG 采用明确的动画、游戏和虚拟歌手榜证据。原创采用平台对原创音乐人或原创作品的资格说明。分类确认后，综合热歌榜的实际名次也可作为独立热度证据。
- 综合榜先用榜单深度校准倒数排名分数，再取 2/3 次幂，增加多个独立来源中上游名次的影响。同一数据家族每首歌只计最高一次，积分、独立榜源数和最佳原榜名次相同的录音并列。已确认分类且只出现在其他类型榜单的歌曲排在有本类榜源支持的歌曲之后，详情标明证据。曲库已收录但未上榜、确认受限、原因待核实及榜源不可用分别显示。缺失记录不参与计分。
- 歌手榜按当期全部上榜录音计分。跨分类同一录音只计一次，合作署名均分积分。按分摊后积分降序排列，第 n 首的权重为 `0.65^(n-1)`。第四首及以后仍参与计分，合计最多占歌手总得分的 27.4625%。歌手榜反映本期采样榜单热度，区域榜高位也能贡献积分。艺人详情独立融合已核实的 QQ、网易云和 Apple Music 艺人热门歌曲。同一家族只计最高一次，未观测到的名次视为未知，Apple 地区周榜仅补充来源证据。没有独立艺人榜的歌手在 v3 中单独按本周上榜歌曲排序。已有独立艺人榜的歌手只取该榜歌曲。每首保留来源名次。
- 韩语取 Circle Digital 周榜，沿用原相对次序，过滤有语种证据的外语录音和确认重复的发行版本。列表名次连续，详情显示原始名次和榜期。混合语种录音在含韩语演唱时可保留。
- Billboard 的名次和可用的上周名次取自 Hot 100，独立于综合榜和歌手榜的计分。

## 数据与发布

生成快照需要有 100 条名次完整的 Hot 100 榜单记录。韩语发布还要求 Circle 原始 200 名完整、无重复来源 ID，榜期结束日可比汇总截止日早至七天。`scripts.generate --release` 还要求全部分类都有内容、每个综合榜至少有两个独立榜源，并已有本期身份、分类和跨源顺序核对记录。2026-12-12 期的本地发布审查、来源样本和留出检验局限详见 [真实数据验证](VALIDATION.md)。

通过审核后，`scripts.export_feed` 同时生成全量快照入口 `latest.json`、兼容格式的 `latest-v2.json` 和 `latest-v3.json`。旧版两个入口保留独立粤语榜。v2 艺人页最多 50 行，v3 使用韩语入口并保留并列第 50 的所有行。包内 seed 包含歌手榜和韩语榜各前 40 条，续页读取内容摘要命名的分片。客户端在浏览与播放会话内固定榜期，后台刷新供新会话使用，并可回退到同一目录的 v2 索引和全量缓存。

艺人采集使用当期核实的来源 ID，`--source-archive` 保留当日逐源观察，可离线重放融合。可用 `scripts.enrich_qq_recordings` 从 QQ 目录补齐归档榜中疑似重复录音的音频编码大小，用于识别单曲与专辑重发。

```sh
.venv/bin/python -m scripts.collect_artist_top snapshot.json selected-issues.jsonl recording-reviews.json artist-top.json \
  --date 2026-12-11 --source-archive artist-sources.json
.venv/bin/python -m scripts.collect_circle .local/circle-archive.json
.venv/bin/python -m scripts.generate --base-snapshot snapshot.json \
  --circle-archive .local/circle-archive.json --audit .local/circle-audit.json \
  --output .local/combined-snapshot.json
.venv/bin/python -m scripts.export_feed .local/combined-snapshot.json .local/release-feed-standard \
  --artist-top artist-top.json --seed src/generated/artist-index.json
pnpm build
```

`snapshot.json` 是同一汇总周已审核的周榜快照。完整重建时也可在 `scripts.generate` 的原始归档命令加上 `--circle-archive`，预览和发布使用相同解析。采集默认使用 Circle 公布的最新榜期，可用 `--issue 202649` 或期末日期重取历史榜。语种和重发行核对记录在 [reviews/circle-recordings.json](reviews/circle-recordings.json)，按 Circle 录音 ID 跨周复用。

0.2.0 起，榜单入口与索引缓存独立于 0.1.x，旧包继续使用 `data/` 下的原有文件。向 GitHub Pages 的 `data/standard/` 复制 `.local/release-feed-standard/pages/*.json` 与 `.local/release-feed-standard/parts/*.json`，保留已有摘要文件供旧索引和当前会话续页。分片就绪后替换 `latest.json`、`latest-v2.json`、`latest-v3.json`。单个输出须小于 512 KiB。快照、审核和采集归档留在本地。

0.2.5 需要 BiliMusic 0.6.0 或更高版本。从探索打开标准列表，再次进入会直接记住上次停留在的榜单、歌手详情与滚动位置，仅在榜期更新时刷新并保留当前 Tab。点击歌手查看头像、简介和作品，支持标准页子导航的宿主可从详情返回原浏览位置。歌手简介使用包内核对过的公开音乐资料，歌手标识和名称均一致时显示。展开歌曲分别查看平台榜单、榜期和歌手热门歌曲排名，点击歌曲从当前位置整榜播放。使用插件命令“音乐榜 · 经典视图”查看榜源或使用旧版功能。旧宿主请保留 0.1.3，支持单曲播放和手选分 P。见 [播放与图标](docs/TODO.md)。

`pnpm plugin:publish --dry-run --registry-dir <registry>` 核对本地包与作者元数据。目标 Release tag 为 `plugin-licpp.music-charts-v0.2.5`。市场元数据中的维护者为 `licpp`。包声明 macOS、Windows、Linux、Android 和 iOS，原生安装证据限 macOS。

网易云音乐图标的白色轮廓取自 [Simple Icons](https://github.com/simple-icons/simple-icons/blob/develop/icons/neteasecloudmusic.svg)，沿用插件的圆角底色。
