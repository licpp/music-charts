# 音乐榜

音乐榜是 licpp 个人开发的 BiliMusic 插件，插件 ID 为 `licpp.music-charts`。插件包含华语、粤语、英语、日语、ACG、原创、Billboard 和歌手榜，并提供歌手歌曲排行。Billboard 在插件内显示当期 Hot 100 的 100 首歌曲，沿用官方名次。

## 本地运行

使用 Node 24、pnpm 12 和 Python 3.9 以上版本。构建锁定 [vendor](vendor/) 中的 Vite 适配器。它基于 `cec352c`，包含 WebView 目标去重、QuickJS 模块打包和命令参数绑定修复。上游草稿 PR 包含相同的三项修复，提交为 `db7cc2711d3067097915361d6dfe4a27a8107f3e`。 [Sunsy30/bilimusic-plugin#44](https://github.com/Sunsy30/bilimusic-plugin/pull/44)

```sh
pnpm install --frozen-lockfile
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
pnpm typecheck
pnpm test
.venv/bin/python -m unittest discover -s tests
pnpm build
```

`pnpm build` 直接生成 `dist/plugin/production/licpp.music-charts-0.1.2.bmplugin`。浏览器预览使用 `.local/current-preview.json`。执行 `pnpm dev` 后访问 `/src/views/home/`。预览文件、原始取样和导出的数据分片均保留在忽略目录。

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

- 华语覆盖确认以中文演唱的录音，粤语在独立分类保留。语种来自录音证据。发行市场、艺人国籍和曲名字符只提供核对线索。
- ACG 采用明确的动画、游戏和虚拟歌手榜证据。原创采用平台对原创音乐人或原创作品的资格说明。分类确认后，综合热歌榜的实际名次也可作为独立热度证据。
- 综合榜把来源排名换算为随名次递减的分数。同一数据家族每首歌只计最高一次，积分、独立榜源数和最佳原榜名次相同的录音并列。已确认分类且只出现在其他类型榜单的歌曲排在有本类榜源支持的歌曲之后，详情标明证据。曲库已收录但未上榜、确认受限、原因待核实及榜源不可用分别显示。缺失记录不参与计分。
- 歌手榜按得分最高的三首歌曲加权，合作署名均分该录音积分。歌手榜反映本期采样榜单热度，区域榜高位也能贡献积分。艺人详情独立融合已核实的 QQ、网易云和 Apple Music 艺人热门歌曲。同一家族只计最高一次，未观测到的名次视为未知，Apple 地区周榜仅补充来源证据。艺人详情统一显示「热门歌曲」，每首保留来源名次。
- Billboard 的名次和可用的上周名次取自 Hot 100，独立于综合榜和歌手榜的计分。

## 数据与发布

生成快照需要有 100 条名次完整的 Hot 100 榜单记录。`scripts.generate --release` 还要求全部分类都有内容、每个综合榜至少有两个独立榜源，并已有本期身份、分类和跨源顺序核对记录。2026-12-12 期的本地发布审查、来源样本和留出检验局限详见 [真实数据验证](VALIDATION.md)。

通过审核后，`scripts.export_feed` 同时生成旧版 `latest.json` 和按需读取的 `latest-v2.json`。新版索引附首屏歌手，其他榜按页读取，艺人目录和热歌各自分片。所有分片小于 512 KiB，文件名使用内容摘要。发布时先上传不可变分片，再替换索引。客户端验证榜期、榜单和分页位置，离线可读取设备保存的索引和近期访问过的分片。设备仍可读取旧版全量缓存。

艺人采集使用当期核实的来源 ID，`--source-archive` 保留当日逐源观察，可离线重放融合。可用 `scripts.enrich_qq_recordings` 从 QQ 目录补齐归档榜中疑似重复录音的音频编码大小，用于识别单曲与专辑重发。

```sh
.venv/bin/python -m scripts.collect_artist_top snapshot.json selected-issues.jsonl recording-reviews.json artist-top.json \
  --date 2026-12-11 --source-archive artist-sources.json
.venv/bin/python -m scripts.export_feed snapshot.json feed-dir --artist-top artist-top.json
```

旧版宿主支持点击播放单曲和手选分 P。整榜队列与推荐入口矢量图标的宿主接入条件见 [TODO](docs/TODO.md)。

`pnpm plugin:publish --dry-run --registry-dir <registry>` 核对本地包与作者元数据。目标 Release tag 为 `plugin-licpp.music-charts-v0.1.2`。市场元数据中的维护者为 `licpp`。包声明 macOS、Windows、Linux、Android 和 iOS，原生安装证据限 macOS。
