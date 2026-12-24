# Obsidian_to_Anki Alter

基于 Pseudonium 的 [Obsidian_to_Anki 3.6.0](https://github.com/ObsidianToAnki/Obsidian_to_Anki/releases/tag/3.6.0) 的非官方修改版。2026-12-14 整理发布，沿用上游 [GPL v3](LICENSE)。[查看相对上游的核心代码改动](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/commit/4aa8c8557cacc8ff267342a6c9ece4c75225bf9a)。

## 同步行为

`main` 分支的 3.7.0 先按文件哈希筛选 Markdown，再按 Anki 笔记 ID 比较实际内容。文件没有变化且没有待恢复的新增操作时，扫描跳过解析和 Anki 查询。修改与卡片无关的 YAML 属性时，插件会重新核对该文件，内容一致便只更新本地缓存。

| Markdown 或 Anki 的状态 | Scan Vault 的处理方式 |
| --- | --- |
| 卡片没有 ID | 新建笔记，核实返回的 ID 并写回原位置。允许内容相同的多张卡片 |
| 已有 ID，字段不同 | 只发送不同的 HTML 字段。写入后复查字段及生成的卡片 |
| 牌组不同 | 只移动目标牌组不匹配的卡片，包括本次新生成的卡片 |
| 标签不同 | 先补上缺少的标签，再清理本插件曾添加且已从来源移除的标签 |
| 已有 ID 在 Anki 中不存在 | 报告文件、行号和 ID，保留原文并跳过。不会自动重建已删除的笔记 |
| 删除指令和 ID | 确认 Anki 删除成功后清除相应标记。删除失败时保留标记供下次重试 |

同步方向为 **Markdown → Anki**。如果只在 Anki 修改字段或牌组，下一次核对该文件时可能被 Markdown 的值覆盖。要强制重新核对全部文件，在插件设置中执行 **Clear File Hash Cache**，再运行 **Scan Vault**。更换同名媒体后使用 **Clear Media Cache**，它同时清除文件哈希，使未修改的 Markdown 也会重新上传媒体。

升级时保留 `data.json`。首次运行沿用已有文件哈希，此后更改字段映射、正则、牌组、标签或渲染设置会使旧哈希失效。仅调整定时扫描间隔不会触发全量重扫。首次遇到 Anki 中已有的标签时，插件保留其原有归属，即使它与 Markdown 标签同名。只有能确认由本插件添加的标签，才会在来源移除时自动删除。

### 笔记类型转换

保留原 ID，修改 `START`、`STARTI` 或自定义正则所对应的笔记类型，再运行 **Scan Vault**。Basic、Basic (and reversed card) 和 Cloze 之间的六个转换方向均保留笔记 ID、正向卡 ID、排程和复习历史。正向卡指模板序号 0，Cloze 对应 `c1`。

**旧反向卡和额外挖空卡的复习历史不会转移。** 插件按目标模板生成所需的新卡片。多卡与 Cloze 互转有时需经过只有一个模板的 `Basic`。若中途停止，笔记可能暂时停留在该类型，修复错误后再次扫描即可继续。

类型转换需要本地 AnkiConnect 的 `/api/v1` 接口及 `noteTypes.get`、`notes.planConversion`、`notes.convert` 方法。缺少原正向卡或目标 Cloze 的问题字段不含 `c1` 时，插件会跳过转换并报告原因。修改 Anki 字段定义后请先使用 **Regenerate Note Type Table** 刷新字段表。

Markdown 仍支持整块笔记、行内笔记和自定义正则。插件在转换 HTML 前提取 Obsidian 标签，避免把 HTML 实体中的 `#` 识别为标签。公式、代码与 Anki 挖空标记分别处理。

### 批处理和中断恢复

每次最多核对 100 条笔记或 100 张卡片。批量写入同时受 100 个子操作和 1 MiB 的 UTF-8 请求大小约束。单个较大的操作单独发送，超过 16 MiB 则报错。扫描时显示进度，同一插件实例只运行一次扫描。详情及各项写入计数见开发者控制台。

- 单张卡片解析失败会报告路径与行号，其他可解析的卡片照常处理。同一轮待处理文件若对一个 ID 有冲突的修改或同时要求删除和更新，插件会跳过该 ID。
- 写入失败的文件不保存成功哈希。重新扫描会查询 Anki 当前内容，跳过已经完成的修改。单独的 `missingId` 表示保留了失效 ID，下一次文件改动或强制重扫时才会重新核对。
- 新增请求发出前，插件在 `data.json` 的 `settings.syncState.pending` 中记录来源和恢复标识。新笔记的非空字段暂附一段 `<!--otapending…-->` 注释。收到并保存 ID 后，插件移除注释、复查内容，再把 ID 写回 Markdown。若请求响应丢失，下一次扫描按标识查找原笔记。
- 同步期间若修改了原文，插件会保留编辑内容并推迟写回。出现 `pending-add` 时，请按提示在 Anki 浏览器搜索恢复标识或笔记 ID，核对原文。若已找到对应笔记，可将其 ID 补回正确的卡片后重扫。无法唯一匹配时，该文件会暂停新增，避免误配或重复建卡。处理完待恢复操作前请保留文件路径和 `data.json`。

## 直接安装

要安装当前 `main`，可从 [GitHub Actions](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/actions/workflows/release.yml) 对应提交的成功构建下载 `plugin` 产物，解压后使用其中的 `obsidian-to-anki-plugin.zip`，也可按下节从源码构建。推送到 `main` 不会自动创建 Release。

已发布的版本可从 [最新 Release](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/releases/latest) 下载 [obsidian-to-anki-plugin.zip](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/releases/latest/download/obsidian-to-anki-plugin.zip)。关闭 Obsidian，把压缩包里的 `obsidian-to-anki-plugin` 文件夹解压到笔记库的 `.obsidian/plugins/` 下，重启后启用插件。

本项目沿用原插件 ID。升级前请备份原插件目录，保留已有的 `data.json`。从社区插件市场更新可能覆盖此修改版。

## 从源码构建

需要 Node.js 20 或更高版本、npm 和 curl。在仓库根目录运行

```sh
npm ci
npm run build
npm run test:unit
```

首次构建会下载并校验上游 3.6.0 的 `main.js`，后续使用 `.cache/` 中的副本。已有该版本的原始文件时，可用 `npm run build -- "/path/to/main_original.js"` 跳过下载。

构建结果位于仓库根目录。手动安装时，将 `main.js`、`manifest.json` 和 `styles.css` 复制到上述插件目录。

## 自动构建与发布

[GitHub Actions](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/actions/workflows/release.yml) 在推送到 `main`、向 `main` 提交拉取请求或手动运行时构建插件，执行 `npm run test:unit`，并将通过测试的产物保留 14 天。下方的 Anki 原生集成测试依赖本机环境，需单独运行。

发布新版本时，先将 `manifest.json` 的 `version` 更新为新版本号，提交并推送到 `main`。确认构建通过后，在对应提交上创建同名标签。以 `3.6.1` 为例

```sh
git tag 3.6.1
git push origin 3.6.1
```

只有推送形如 `3.6.1` 的标签才会触发发布。标签须与清单版本完全一致，不带 `v` 前缀。工作流重新构建、测试并校验文件后，创建公开 Release，附带安装包、三个独立插件文件和 `SHA256SUMS`。

## 源码结构

三个文件按原始打包顺序共享作用域。修改 `src/` 后重新构建即可，直接修改生成的 `main.js` 会在下次构建时被覆盖。

| 构建顺序 | 内容 | 来源 |
| --- | --- | --- |
| 1 | AnkiConnect 请求、设置、笔记识别与字段组装 | [src/notes.js](src/notes.js) |
| 2 | CommonJS 辅助函数、MD5、Showdown、he、highlight.js 等 | 上游发布文件 |
| 3 | Markdown 转换、文件扫描、ID 回写 | [src/markdown.js](src/markdown.js) |
| 4 | balanced-match、brace-expansion、minimatch、multimatch 等文件匹配依赖 | 上游发布文件 |
| 5 | 类型转换、批量同步、失败重试、插件入口 | [src/sync.js](src/sync.js) |

[构建脚本](build.mjs) 按声明定位两段依赖，统一换行和格式后分别校验 SHA-256。初次发布的完整 `main.js` 的 SHA-256 为 `cd4b06afc79f2d2c355307fc66534ba08230f4395e893cf99bf53ebf5c76cae6`。

## 验证和性能对照

`npm run test:unit` 加载构建后的插件，模拟 Obsidian 和 AnkiConnect，覆盖字段差异、标签归属、牌组变更、缺失 ID、并发编辑、批次大小、失败重试和新增恢复。测试不需要打开 Anki。

下表来自一次本地对照。对同一临时集合中的 263 条 Basic 笔记交替运行本仓库 3.6.0 与 3.7.0，每项取五轮中位数。写入计数只统计 `updateNoteFields`、`addTags` 和 `removeTags` 子操作。计时包含 Markdown 解析、Anki 查询和原生集合读写，模拟了 Obsidian、HTTP 传输及界面调度。实际耗时会随集合、模板与运行环境变化。

| 修改范围 | 3.6.0 写入次数 | 3.7.0 写入次数 | 3.6.0 耗时 | 3.7.0 耗时 |
| --- | ---: | ---: | ---: | ---: |
| 只改无关 YAML 属性 | 789 | 0 | 602 ms | 102 ms |
| 只改一条答案 | 789 | 1 | 579 ms | 100 ms |

### 原生集成测试

构建后运行以下命令，三个参数依次指向与 Anki 兼容的 Python、Anki 的 `app_packages` 目录和含 `services.py` 和 `legacy.py` 的 AnkiConnect 目录。已在 Python 3.13 与 Anki 26.9.5 上验证。

```sh
npm test -- "/path/to/python" "/path/to/Anki/app_packages" "/path/to/AnkiConnect"
```

测试用临时集合执行原生类型转换，模拟 Obsidian 和 HTTP 请求，覆盖六种类型互转、正向卡历史保留、转换中断及扫描重试。测试不访问用户集合，也不验证运行中的 AnkiConnect 服务。

在上述命令末尾追加第四个参数，指向本仓库 [3.6.0 发布版](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/releases/tag/3.6.0) 的 `main.js`，即可运行 [性能对照](tests/benchmark.cjs)。脚本会核对写入次数、修改后的答案和个人标签，并打印各轮计时。第四个参数应使用本分支的历史发布文件，构建脚本缓存的是上游原版。
