# Obsidian_to_Anki Alter

基于 Pseudonium 的 [Obsidian_to_Anki 3.6.0](https://github.com/ObsidianToAnki/Obsidian_to_Anki/releases/tag/3.6.0) 的非官方修改版。2026-12-14 整理发布，沿用上游 [GPL v3](LICENSE)。[查看相对上游的核心代码改动](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/commit/4aa8c8557cacc8ff267342a6c9ece4c75225bf9a)。

## 同步行为

- 先在 Markdown 字段中提取 Obsidian 标签，再转换为 HTML，避免把 HTML 实体中的 `#` 识别为标签。转换期间分别保护公式、代码与 Anki 挖空标记。
- 扫描时检查已有笔记的 ID 和类型。类型变化时，保留笔记 ID 和正向卡（模板序号 0，Cloze 对应 `c1`）的 ID、排程与复习历史。更新失败的文件不保留旧哈希，下次扫描会重试。
- **类型转换会移除旧的非正向卡，按目标模板重新生成所需卡片。这些卡片的复习历史不会转移。** 涉及多张卡和 Cloze 时，转换可能经过单模板 `Basic`，中断后可能暂时停留在该类型。首次使用前请备份 Anki 集合与笔记库。

类型转换依赖本地 AnkiConnect 的 `/api/v1` 接口及 `noteTypes.get`、`notes.planConversion`、`notes.convert` 方法。目标 Cloze 的问题字段须包含 `c1`。

## 直接安装

从 [最新 Release](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/releases/latest) 下载 [obsidian-to-anki-plugin.zip](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/releases/latest/download/obsidian-to-anki-plugin.zip)。关闭 Obsidian，把压缩包里的 `obsidian-to-anki-plugin` 文件夹解压到笔记库的 `.obsidian/plugins/` 下，重启后启用插件。

本项目沿用原插件 ID。升级前请备份原插件目录，保留已有的 `data.json`。从社区插件市场更新可能覆盖此修改版。

## 从源码构建

需要 Node.js 20 或更高版本、npm 和 curl。在仓库根目录运行

```sh
npm ci
npm run build
```

首次构建会下载并校验上游 3.6.0 的 `main.js`，后续使用 `.cache/` 中的副本。已有该版本的原始文件时，可用 `npm run build -- "/path/to/main_original.js"` 跳过下载。

构建结果位于仓库根目录。手动安装时，将 `main.js`、`manifest.json` 和 `styles.css` 复制到上述插件目录。

## 自动构建与发布

[GitHub Actions](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/actions/workflows/release.yml) 在推送到 `main`、向 `main` 提交拉取请求或手动运行时构建插件，执行 `node --test tests/bundle.test.cjs`，并将通过测试的产物保留 14 天。下方的 Anki 原生集成测试依赖本机环境，需单独运行。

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

## 集成测试

构建后运行以下命令，三个参数依次指向与 Anki 兼容的 Python、Anki 的 `app_packages` 目录和含 `services.py` 的 AnkiConnect 目录。已在 Python 3.13 与 Anki 26.9.5 上验证。

```sh
npm test -- "/path/to/python" "/path/to/Anki/app_packages" "/path/to/AnkiConnect"
```

测试用临时集合执行原生类型转换，模拟 Obsidian 和 HTTP 请求，覆盖六种类型互转、正向卡历史保留、转换中断及扫描重试。测试不访问用户集合，也不验证运行中的 AnkiConnect 服务。
