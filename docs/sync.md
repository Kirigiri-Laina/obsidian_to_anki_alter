# Obsidian_to_Anki Alter 3.7.0 源码说明

[版本说明](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/docs/releases/3.7.0.md) · [使用与排错](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/README.md) · [3.6.0 至 3.7.0 的变更](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/compare/3.6.0...3.7.0)

**文件哈希决定是否解析，笔记 ID 决定核对对象，Anki 的实际状态决定写入内容。** 一个文件有 263 条笔记，修改其中一条答案会触发整个文件的解析。若其他内容均一致，插件只更新这一条笔记的答案字段，并复查更新后生成的卡片。

## 1. 源码与安装文件

Obsidian 加载 `main.js`。源码分布在三个共享作用域的文件中，[build.mjs](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/build.mjs) 在它们之间插入两段经过校验的上游依赖。修改核心逻辑后应重新构建，直接编辑安装目录中的生成文件会在升级时丢失。

| 3.7.0 源码 | 对应 main.js 行号 | 主要职责 |
| --- | ---: | --- |
| [src/notes.js](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/notes.js) | 1–1090 | AnkiConnect 请求、设置界面、卡片识别、字段组装 |
| 上游 Markdown 依赖 | 1091–69697 | MD5、Showdown、HTML 实体、代码高亮等 |
| [src/markdown.js](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/markdown.js) | 69698–70320 | 字段渲染、文件解析、定位与回写 |
| 上游文件匹配依赖 | 70321–72366 | glob 匹配与辅助函数 |
| [src/sync.js](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js) | 72367–73396 | 差异计算、请求分批、类型转换、缓存与插件入口 |

以上行号含段间空行，以发布版 `main.js` 为准。其 SHA-256 为 `ad7718a1062deb1a9e44a4fad63ba5cb5fbcabbaaf22d444e63df20ee15974a0`。安装包另含 `manifest.json` 和 `styles.css`。用户设置与恢复记录保存在安装目录的 `data.json`，升级时保留。

## 2. 从扫描到写回

```mermaid
flowchart TD
  A["scanVault 选择扫描范围，比较配置"] --> B["initialiseFiles 读取文件并比较哈希"]
  B -->|内容一致且无待恢复记录| C["跳过该文件"]
  B -->|发生变化或待恢复| D["scanFile 识别卡片，生成目标字段"]
  D --> E["checkConflicts 检查同一 ID 的指令"]
  E --> F["syncMedia 核对媒体上传结果"]
  F --> G["syncEntries 比较已有笔记的类型、字段、牌组、标签"]
  G --> H["syncAdditions 恢复或新增，复查新增笔记"]
  H --> I["复查本轮新增的缺失 ID，执行删除"]
  I --> J["writeBack 核对原文，写入 ID 并移除已确认的删除指令"]
  J --> K{"文件成功且无待恢复记录？"}
  K -->|是| L["保存最新哈希"]
  K -->|否| M["保留失败信息，下轮复查"]
```

从 [MyPlugin.scanVault](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L912) 进入。手动命令、侧栏按钮与定时入口共用扫描锁。`finally` 负责解除锁和关闭进度提示。无变更且没有待恢复操作时，扫描可在没有 Anki 请求的情况下完成。

[initialiseFiles](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L288) 先过滤扫描目录与忽略规则，每批最多并发读取 8 个文件，通过 `Promise.allSettled` 分开处理读取错误。哈希命中时跳过元数据查询和解析对象的创建。文件共享本轮配置，牌组和标签按各自的目录单独计算。每批读取结束后，累计运行超过 32 ms 时让出界面线程。单个大文件的解析仍是同步执行。

## 3. 识别、渲染和定位

| 环节 | 实现与边界 |
| --- | --- |
| 编译规则 | [settingToData](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/notes.js#L1022) 根据语法和设置构造正则、模板和字段映射。扫描开始时无需先拉取全集合 ID |
| 文件准备 | [AllFile.scanFile](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/markdown.js#L580) 读取冻结字段、目标牌组和文件标签。启用自定义规则时才建立忽略区间 |
| 识别入口 | [scanDelimited](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/markdown.js#L541) 处理块和行内语法。[search](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/markdown.js#L551) 对每条自定义正则组合有无 ID、标签的四种尾部形式，优先尝试带 ID 的规则 |
| 忽略区间 | [findignore](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/markdown.js#L333) 按起点排序，顺序跟踪可覆盖匹配的最远终点，保留原有单字符容差。此机制针对自定义正则，不能假定块和行内标记在代码示例中也自动失效 |
| 字段识别 | [Note](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/notes.js#L834) 按行分字段，[InlineNote](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/notes.js#L885) 读取方括号内的类型，[RegexNote](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/notes.js#L930) 按捕获组顺序对应字段字典 |
| 单卡异常 | [parseMatch](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/markdown.js#L509) 隔离格式错误并记录路径和行号。类型未知、ID 非法会报错。新 Cloze 缺少挖空时跳过匹配。内部错误标记使用 Symbol，数值 ID 42 和 69 可以正常使用 |
| 格式转换 | [MdFieldProcessor](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/markdown.js#L47) 处理原始 Markdown，[MdToAnkiHtml](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/markdown.js#L125) 转换 HTML 并还原受保护的片段 |
| 目标笔记 | [AnkiNoteBuilder](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/notes.js#L790) 组装目标字段、文件链接、冻结字段、上下文、牌组和标签。字段字典与实际模型不符时检查设置中的类型表 |
| ID 写回 | [writeIDs](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/markdown.js#L599) 按块、行内、正则三组索引对应返回的 ID，保留失败位置，按源文位置排序后一次拼接。支持 LF 和 CRLF |

启用字段内 Obsidian 标签提取时，提取发生在 HTML 转换和代码遮蔽之前。它能避开 HTML 实体中的井号，但代码或公式里的标签状文本仍需留意。随后遮蔽原有挖空、数学和代码，处理反斜杠转义，将 Obsidian 数学转换为 Anki 定界符，再处理花括号、高亮、媒体和链接。渲染前还原代码，Showdown 完成转换后还原数学和挖空。

[FormatConverter](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/markdown.js#L164) 在文件内按引用原文去重链接与媒体。只有出现相应标记的字段才遍历映射。标题上下文按标题层级预计算，再用二分查找确定卡片所在章节，因而可支持多轮正则以不同顺序访问同一文件。

## 4. 已有笔记的差异判断

[syncFiles](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L740) 汇总本轮待处理文件。[checkConflicts](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L720) 检测不同目标内容共用同一 ID 或同一 ID 同时被更新和删除的情形。冲突条目跳过并使相关文件进入重试。哈希命中的文件未参加这次冲突检查。

[syncEntries](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L485) 每批最多处理 100 条笔记，按以下依赖顺序执行。某条笔记失败后，跳过它后续的依赖步骤。

1. [fetchNotes](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L327) 按 ID 调用 `notesInfo`，检查长度、顺序对应的 ID、模型、字段、标签和卡片数组。首次查询某项返回空对象时标为缺失。查询失败、响应残缺或 ID 错位按错误处理。若缺失 ID 恰由本轮新增返回，会再核对一次。
2. [syncFields](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L356) 对同类型笔记使用 [fieldChanges](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L40) 比较 HTML，等价的 Unicode NFC 文本视为一致。只提交差异字段，再次查询写入结果并刷新卡片 ID，涵盖新挖空和可选反向模板生成的卡片。类型不同时走转换分支。
3. [syncDecks](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L407) 每次最多查询 100 张卡的实际牌组，仅对不同的卡片按目标牌组合并 `changeDeck`。文件指定的牌组优先，其次由最近的父目录映射和默认牌组决定。
4. [syncTags](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L443) 按大小写无关的标签名比较，合并具有相同增删差异的笔记。先补缺失标签，再删除过期的受管标签。添加失败时跳过该组的删除，删除失败时保留此前的归属供复查。

目标标签来自模板、文件夹、文件、卡片和可选的正文提取。插件只管理自己添加的标签和新建笔记的目标标签。首次核对已有笔记时，已存在且没有归属记录的标签按个人标签保留。升级前创建的同名标签可能需要手动整理。

## 5. 类型转换与复习历史

[convertNoteType](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L147) 通过 `noteTypes.get` 核验源模型与目标字段，查询 `cardsInfo` 找到 `ord = 0` 的原卡。目标 Cloze 的问题模板引用的挖空字段必须含 `c1`。若原正向卡不存在、目标字段不完整或条件不满足，跳过转换。

| 目标 | 保留的卡片 | 其他卡片 |
| --- | --- | --- |
| Basic | 原正向卡或 c1 | 移除旧反向卡或额外挖空卡 |
| Basic (and reversed card) | 原正向卡或 c1 | 按目标模板生成新反向卡 |
| Cloze | 原正向卡作为 c1 | 按目标内容生成其他编号的挖空卡 |

普通类型之间显式映射第一模板。Anki 的 Cloze 转换使用空模板映射，原有序号可能被沿用。因此涉及 Cloze 且源有多张卡时，必要时先经过单模板 Basic，避免把旧反向卡的历史带到第二个挖空。每一步先调用 `notes.planConversion`，再调用 `notes.convert`。转换完成后写一次目标字段，复查笔记 ID、目标模型、字段和正向卡 ID。

**只有原正向卡的复习记录随转换保留。** 多步转换没有跨请求回滚。若中断时已转为 Basic，下轮从当前模型继续。若模型已转换而字段未写完，下轮走同类型字段核对。临时集合测试另行核对正向卡的排程和复习历史。

## 6. 新增、媒体与删除

[新增流程](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L610) 允许内容相同的不同笔记。每批发送前保存源文件哈希、目标笔记哈希、原位置索引和随机标识。新笔记的首个非空字段暂附 `<!--otapending…-->`。保存返回的 ID 后，插件核对远端内容，移除临时注释，复查字段，再写入 Markdown。

| 中断点 | [recoverAdditions](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L566) 的处理 |
| --- | --- |
| Anki 明确拒绝新增 | 清除对应待处理记录，保留原位置供重试 |
| 请求结果未知 | 用恢复标识调用 `findNotes`。仅唯一命中时接续，零个或多个结果都会暂停该文件新增 |
| 已有 ID，原文发生变化 | 通过目标笔记哈希重新定位。多个同内容候选无法区分时提示人工核对 |
| ID 已写回，待处理记录还在 | 检查原文中已识别的 ID，跳过已关联记录 |

[syncMedia](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L505) 按引用路径合并上传任务。只有返回的文件名与预期一致时才记录成功，同名文件内容变化需清除媒体缓存。[syncDeletions](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L537) 在准备删除前重新核对源文件，逐条检查删除结果。只有成功的 ID 才会清除相应标记。删除指令应独占原卡位置，保留无 ID 的卡片正文可能在后续扫描时触发新增。

[writeBack](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L695) 优先使用 `vault.process`，在回调中核对路径和原文。旧版 Obsidian 缺少此接口时先读取再调用 `modify`，两步之间仍存在并发编辑的时间窗口。

## 7. 请求边界和持久化

[actionBatches](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L12) 计算 UTF-8 JSON 的实际字节数，包括外层请求和分隔符。每批最多 100 个子操作，常规请求不超过 1 MiB。较大的单项独立发送，超过 16 MiB 则拒绝。[runActions](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L113) 验证返回数量并逐项读取结果。子项失败可以单独报告，整批响应丢失或长度异常会中断当前扫描。两种 HTTP 接口的超时均为 120 秒。

[loadSettings](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L835) 与 [saveAllData](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L853) 保留四个顶层键。保存按顺序执行，等待写入完成。除插件设置外，三个同步状态保存在 `settings.syncState` 下。

| 数据路径 | 用途 |
| --- | --- |
| `settings.syncState.config` | [configHash](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/src/sync.js#L866) 比较渲染设置、映射、字段字典与库名。忽略规则、扫描目录、定时间隔只影响扫描范围或时机 |
| `settings.syncState.managed` | 按笔记 ID 记录受管标签 |
| `settings.syncState.pending` | 按文件路径保留待确认或待写回的新增操作 |
| `fields_dict` | 模型的有序字段列表。模型字段变更后使用 Regenerate Note Type Table |
| `File Hashes` | 路径到文件内容 MD5 的映射，计算时包含写回后的 ID |
| `Added Media` | 已成功上传的媒体引用列表 |

升级后首次扫描沿用已有哈希。此后配置哈希变化会使旧文件哈希失效。未完成新增或发生错误的文件不提交成功哈希。单独的 `missingId` 可以保留文件哈希。保存失败时，本轮变更文件的内存哈希也会失效。重新扫描按实际状态核对，已经执行的 Anki 写入不会自动回滚。

## 8. 构建与回归验证

在源码仓库根目录运行 `npm ci`、`npm run build` 和 `npm run test:unit`。首次构建校验上游 3.6.0 发布文件和两段依赖。版本 3.7.0 的 33 项自动化测试在构建后的插件上运行，覆盖解析、增量写入、标签归属、请求大小、写回冲突、保存失败和重启恢复。

[原生测试与性能对照](https://github.com/Kirigiri-Laina/obsidian_to_anki_alter/blob/3.7.0/README.md#原生集成测试) 使用独立临时集合、Anki Python 包和 AnkiConnect 的兼容接口实现。15 项原生测试覆盖六个转换方向、正向卡 ID 与历史、中断重试和同内容笔记新增。可选第四个参数指向本项目 3.6.0 的 `main.js`，用于对照两版的写入次数与耗时。测试模拟 Obsidian 和 HTTP 传输，实际桌面端耗时还取决于运行环境。
