# Source Insight Context & Relation

**本地增强版 2.1.1-PR.3**，`-PR.` 前是上游基线，后面是本地修订号。扩展显示名、安装清单和 VSIX 文件名使用同一个版本号。沿用原扩展 ID，安装官方版本会覆盖本地改动。

这是 SemVer 预发布版本，排序低于同一基线的正式版。首次从正式版或旧版切换时，建议先卸载旧版再安装本地 VSIX。

## 排除目录

点击 Source Insight 顶栏右侧的**齿轮**直接打开插件设置。切换到“工作区”，滚动到页面底部的 **Index Exclude（排除目录和文件）**，点击“添加项”，每项填写一条规则。

例如，添加 `**/test/**` 排除任意层级的 `test` 及其全部子目录，不影响 `tests`、`my_test`、`test_main.c`。删除规则即可恢复。也可按 `Ctrl+Shift+P` 运行 **Source Insight: 选择排除目录**，直接选择工作区内的子目录。

默认递归排除 `.codegraph`、`.cursor`、`.git`、`.vscode`、`node_modules`、`build`、`out`、`dist`、`Debug`、`Release`、`AUTOPACK`、`CHECK`、`UNPACK_TPK_NLD`、`font`、`fonts`。还会跳过 `.xml`、常见字体格式和 `lv_font_helvetica_bold_72.c` 等字体源码。字体按路径和文件名识别，自定义命名的字模表可用排除规则补充。

规则更改后会自动重扫已启动的索引，更新覆盖率和未锁定的关系图。详见[排除目录与文件](docs/USER_GUIDE.md#排除目录与文件)。

## C 符号索引状态

Source Insight 顶栏的实心数据库图标同时显示覆盖率。点击图标可手动重建，悬停查看文件数、待更新数、超限和失败数。

- 红色：尚未建索引或当前覆盖为零。旋转外圈表示正在扫描或更新。
- 由下往上填充绿色：例如 50% 时下半绿、上半红。全部扫描文件更新完成后显示绿色 100%。
- 编辑、保存、增删、改名只更新受影响文件。切换分支时根据 Git 前后提交的差异更新，无法取得差异时重扫。锁定的视图保留快照。
- 后台线程解析源码、生成单文件索引。重新打开工作区时校验文件内容并复用本地缓存；点击重建会跳过缓存，强制重新解析。

覆盖率只统计工作区扫描范围内的 `.c/.h/.inc/.s/.asm` 文件，不代表整个 Git 仓库的所有文件或每个符号都已正确解析，也不是 clangd 或 CodeGraph 进度。详见[使用说明](docs/USER_GUIDE.md#c-符号索引状态)。

## 大工程性能

- **Context** 可滚动到文件末尾，只渲染可见行和少量缓冲行。关闭文档后释放对应的预览缓存。光标在同一符号内移动不会反复查询；定义在其他文件中改动后，预览会自动更新，锁定时等解锁再更新。
- **Relation** 先过滤再限量。比如 `sourceInsight.maxReferences` 设为 20，在“调用者”模式下，原型和取址不会挤掉真正的调用。超过 20 个有效调用点时会显示截断提示，恰好 20 个时不会。
- **多窗口** 按文件和符号变化刷新。独立的 Context 窗口不接收关系树，Relation 窗口不接收源码全文。还原分屏时自动补发缺少的数据。

排查卡顿时，在齿轮设置中打开 **Performance Logging**，从 **输出 → Source Insight** 查看 `[perf]` 日志。详见[缓存与性能日志](docs/USER_GUIDE.md#缓存与性能日志)。

## 分别打开或关闭 Context 和 Relation

- 在 Source Insight 顶栏点击 **Context** 或 **Relation** 分别开关。也可点击对应标题栏的 **×** 关闭，另一栏会自动占满可用宽度。
- 关闭 Relation 窗口会保留当前会话中的标签、分屏、历史和锁定。标签上的 **×** 则只删除该标签。
- 两栏都关闭后，可从顶栏单独打开，也可按 `Ctrl+Alt+I` 同时恢复。开关状态按工作区记忆。命令面板中搜索 `Source Insight` 可分别打开或关闭两个窗口。
- 独立浮窗点 **×** 关闭对应窗口；若希望回到底部面板，请点 **停靠**。

## 同时看多个符号

1. 在代码中选中 A，按 `Ctrl+Alt+I`。点 Relation 标签旁的 `+`，新标签复制当前图，默认不锁定。
2. 在编辑器里点 B。只有活动且未锁定的标签跟随光标，切回标签 1 仍能看到 A。每个标签独立保存根符号、锁、关系模式、层级、图布局和关系历史。
3. 点 **左右** 或 **上下**，同时显示最多 6 张图。点击任意分屏激活它，再用上方工具栏切换关系类型或图布局。每张图能单独滚动、折叠、锁定。
4. 点击某张图的 **⛶** 最大化，点击 **还原** 回到原分屏。**单视图** 则只显示当前标签，并保留旁边的 Context。
5. 顶栏点 **弹出 ↗** 打开整个 Source Insight。在 Context、Relation 各自的标题栏点 **弹出 ↗** 可分别打开独立窗口。三窗可同时存在，共享同一工作区的数据。窗口重叠时，用 `Alt+Tab` 切换，拖到不同位置。点 **停靠** 或运行 **Source Insight: 全部停靠到底部面板** 返回。若 IDE 不支持自动弹出，可将编辑器标签拖出。

### 单独刷新关系图

- 每张图的 **锁** 旁都有 **刷新**。点击后只更新这张图，不切换活动标签，也不改变锁定状态。
- **未锁定**：增量更新时只刷新可能受影响的可见关系图。隐藏的图在重新显示时补刷。手动重建会刷新所有未锁定的图。只有活动视图会跟随光标切换符号。
- **已锁定**：在代码区点击、选中或悬停到新符号，再点目标图的 **刷新**，即可换符号并继续锁定。比如上下两图分别锁住 A、B，悬停到 C 后点击上图的刷新，结果是 C、B。没有有效符号时重查原图。
- 悬停需等 IDE 触发悬停事件；若已关闭悬停提示，请单击符号或选中名称。移动光标或改变选区会取消之前的悬停目标。

## 符号高亮与书签

- 在代码区右键可直接选择 **高亮 / 取消高亮当前符号**、**清除所有符号高亮**、**添加 / 编辑书签…** 或 **查看所有书签**。
- 选中标识符或把光标放在单词上，按 `F8` 高亮，再按一次只取消该符号。不同符号用不同颜色。按完整标识符、区分大小写匹配，不区分同名变量的作用域。
- 在已保存文件中按 `Ctrl+M`，弹窗同时显示当前行的保存操作和工作区全部书签。输入名称后按 Enter 保存，留空用文件名和行号。当前行已有书签时可直接改名。保存后弹窗保留全部书签，按 Esc 关闭。
- `Ctrl+Alt+B` 快速切换当前行书签；`Ctrl+Alt+J` 直接搜索全部书签。按名称、路径、行号筛选，回车跳转，或点右侧按钮改名、删除。

`F8` 和 `Ctrl+M` 仅在代码编辑器获得焦点时绑定，可能覆盖 IDE 的“下一个问题”和“切换 Tab 键移动焦点”。用户自定义按键优先。

### 自定义多符号高亮快捷键

1. 安装增强版后，依次按 `Ctrl+K`、`Ctrl+S` 打开“键盘快捷方式”（macOS 用 Cmd 替代 Ctrl）。
2. 搜索 `@command:sourceInsight.toggleHighlight`（默认 `F8`）、`@command:sourceInsight.clearHighlights`（默认 `Ctrl+Alt+Shift+H`）或 `@command:sourceInsight.addBookmark`（默认 `Ctrl+M`）。
3. 双击对应命令，按下新组合键，确认没有冲突后按 Enter 保存。两个命令分别设置，编辑器获得焦点时生效。
4. 要恢复默认值，右键该命令，选择“重置键绑定”。搜索 `sourceInsight` 也可以修改书签等其他命令的快捷键。

> 把 Source Insight 4 的 **Context Window** 和 **Relation Window** 搬到 VS Code 底部面板，并为 C 语言内置了独立的符号数据库（宏、typedef、结构体成员、函数声明/定义、变量、汇编标签）。

![Source Insight Context & Relation](https://raw.githubusercontent.com/SpiritualHeart/source-insight-context-relation/main/media/preview.png)

> **第一次使用？** 按 `Ctrl+Shift+P` 运行 **Source Insight: 打开使用说明**；或直接按 `Ctrl+Alt+I` 打开面板。

## 主要功能

- **底部双栏**：左侧 Context 显示定义代码，右侧 Relation 显示可递归展开的关系图。
- **自带 C 符号索引（2.1.0 新增）**
  - 打开工程后后台扫描 `.c/.h/.s/.asm/.inc`，建立类似 Source Insight 的符号数据库。
  - 识别对象宏 / 函数式宏、typedef（含指针/函数指针别名）、struct/union/enum 及其成员、函数原型与定义、全局变量、数组、指针、汇编标签。
  - 索引失败或文件未收录时自动回退到 VS Code 语言服务，不影响原有 C/C++ 工程。
- **按符号类型区分的关系逻辑**
  - 函数：默认 **References（引用，所有使用）**，可选调用者 / 被调用 / 双向 / 声明与定义。
  - 宏：宏引用（不含 `#define` 本身）、宏定义；函数式宏的调用点标记为“调用”。
  - 结构体 / 联合体：成员、变量实例（自动区分 **值实例** 与 **指针实例**）、类型别名、引用、声明/定义。
  - 枚举：枚举成员、引用、声明/定义。
  - typedef：目标类型、成员、变量实例、引用。
  - 变量 / 指针变量：引用、类型、**成员访问（区分 `.` 与 `->`）**、类型全部成员、声明/定义。
  - 汇编标签：调用者、被调用、引用、声明。
- **Context**
  - 定义 / 声明 / 类型三种视图；函数原型与定义严格区分（原型在 `.h`、定义在 `.c`）。
  - 指针变量与结构体变量分别标注「结构体指针」「结构体变量」「指针成员」等类型。
  - 定义行与符号名高亮、同名符号匹配导航、锁定、后退/前进、复制名称、打开定义、可选行号。
- **Relation**
  - 1–6 层自动展开；节点可按需展开；循环检测；读/写/调用/取址次数标记。
  - 节点显示属性标签：指针、数组、extern、static、原型、函数式宏、`→ 类型` 等。
  - 成员访问节点显示 `值访问 · 字段` / `指针访问 · 字段`，并列出每个读写位置。
  - 单击节点在 Context 中预览，双击跳转，右键打开关系菜单（含新增“变量实例 / 成员访问 / 声明与定义”）。
  - 多个 Relation 标签页、横向/纵向/轮廓布局、折线/曲线/直线、箭头、间距和阴影。
- **状态栏**：显示当前 Context 符号和关系数量；点击可聚焦对应窗口。

> 默认关系按 Source Insight **Relation Window Options**：Types → Contents，Functions → References，Variables / Constants → References。

## 安装

```powershell
cursor --install-extension .\dist-vsix\source-insight-context-relation-2.1.1-PR.3.vsix
```

安装后重新加载 Cursor 或 VS Code：

1. 打开 C 工程，等待后台符号索引完成（可在状态栏/输出面板 `Source Insight` 查看）；
2. 按 `Ctrl+Alt+I` 打开底部面板；
3. 把光标放到函数、宏、变量、结构体成员或 `p->field` 上，面板自动分析。

## 快捷键

| 命令 | 快捷键 |
| --- | --- |
| 打开 / 聚焦 Context / Relation 面板 | `Ctrl+Alt+I` |
| 切换光标跟随 | `Ctrl+Alt+F` |
| 高亮 / 取消当前符号 | `F8` |
| 清除全部高亮 | `Ctrl+Alt+Shift+H` |
| 新增 / 删除当前行书签 | `Ctrl+Alt+B` |
| 添加 / 编辑当前行书签并查看列表 | `Ctrl+M` |
| 打开书签列表 | `Ctrl+Alt+J` |
| 重命名书签（当前行或弹窗选中项） | `Ctrl+Alt+Shift+R` |
| 删除书签（当前行或弹窗选中项） | `Ctrl+Alt+Shift+D` |
| 刷新指定关系图 | 对应视图锁旁的“刷新”按钮 |
| 重建 C 符号索引 | 顶栏数据库图标或命令面板 |

## 关系示例

```text
[定义] ──┬── [声明]            ← 函数原型 / extern 变量 / struct 前置声明
         ├── [调用者 A] ── [调用者 A 的调用者]
         ├── [调用者 B]
         └── ...

[结构体 ST] ──┬── [成员 state]
              ├── [变量实例 g_value      (值实例)]
              ├── [变量实例 gp_ptr       (指针实例)]
              └── [类型别名 ST_Handle]

[变量 gp_ptr] ──┬── [state  (指针访问 · 结构体成员)]  Line 12 写
                └── [count  (指针访问 · 结构体成员)]  Line 18 读
```

## 设置

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `sourceInsight.enableProjectIndex` | `true` | 启用插件自带的 C/汇编符号索引 |
| `sourceInsight.indexOnStartup` | `true` | 打开工程后自动后台建立索引 |
| `sourceInsight.maxIndexFileSize` | `2097152` | 跳过超过该字节数的文件 |
| `sourceInsight.performanceLogging` | `false` | 在输出面板记录索引、查询、构图和渲染耗时 |
| `sourceInsight.followCursor` | `true` | 面板可见时跟随编辑器光标 |
| `sourceInsight.trackingMode` | `symbol` | `symbol` 跟踪符号，`enclosing` 跟踪所在函数，`off` 关闭 |
| `sourceInsight.autoReveal` | `false` | 光标变化时自动打开面板 |
| `sourceInsight.contextLines` | `12` | 旧版兼容项，当前不限制预览范围 |
| `sourceInsight.contextLineNumbers` | `true` | Context 显示行号 |
| `sourceInsight.maxContextLines` | `600` | 旧版兼容项，当前按可见区域渲染 |
| `sourceInsight.maxReferences` | `300` | 每个符号在当前模式下的有效引用位置上限 |
| `sourceInsight.maxRelationNodes` | `500` | 关系树节点上限 |
| `sourceInsight.defaultDepth` | `1` | 新 Relation 默认层级（1–6） |
| `sourceInsight.debounceMs` | `280` | 跟随刷新防抖 |
| `sourceInsight.providerTimeoutMs` | `15000` | 语言服务查询超时（索引回退时使用） |
| `sourceInsight.excludeMacros` | `false` | 调用图排除 C 函数式宏 |
| `sourceInsight.excludedSymbols` | `[]` | 不展开的函数/符号名 |
| `sourceInsight.expandDuplicateBranches` | `false` | 自动展开重复分支 |
| `sourceInsight.showLocations` | `false` | 节点显示文件/行号列 |
| `sourceInsight.relationLineStyle` | `elbow` | `elbow` 折线、`curve` 曲线、`direct` 直线 |
| `sourceInsight.relationSpacing` | `40` | 图节点列间距 |
| `sourceInsight.relationArrows` | `true` | 连接线末端显示箭头 |
| `sourceInsight.relationNodeShadow` | `true` | 节点阴影 |
| `sourceInsight.sortReferencesByFile` | `true` | 引用按文件/行号排序 |
| `sourceInsight.indexExclude` | `[]` | 追加排除目录或文件的规则，按工作区根目录匹配 |

## 命令

| 命令 | 说明 |
| --- | --- |
| `Source Insight: 打开上下文 / 关系窗口` | 打开面板并分析当前符号 |
| `Source Insight: 刷新当前符号` | 清除缓存并重新分析 |
| `Source Insight: 重建 C 符号索引` | 重建工程符号数据库 |
| `Source Insight: Relation 显示变量实例（值/指针）` | 结构体 / typedef 实例 |
| `Source Insight: Relation 显示成员访问（. / ->）` | 变量实际访问的字段 |
| `Source Insight: Relation 显示声明/定义` | 原型、extern、前置声明与定义 |
| `Source Insight: 跳转到当前符号定义` | 打开定义位置 |
| `Source Insight: 清空窗口` | 清空面板状态 |

## 已知边界

- 内置索引按声明级启发式解析 C（包含常见的宏、typedef、struct/union/enum、函数、全局变量、复杂声明），不做完整预处理/宏展开；`#if` 各分支会同时收录。
- 函数体内的局部变量仍交给语言服务处理；全局符号、宏、结构体和汇编标签优先使用内置索引。
- 汇编目前按标签和 `call/jmp/b/bl/...` 目标建立关系，不做指令级数据流分析。
- C++ 模板、命名空间和类继承仍以语言服务结果为准。
- 宏展开后的类型推导、宏参数级关系不在此版本范围内。

## 开发

```powershell
npm install
npm run check
npm test
npm run test:integration   # 虚拟文档 + 自定义 Provider 端到端测试
npm run test:index         # 临时工作区：覆盖率、文件事件、Git 切分支
npm run test:cpp           # 本机 ms-vscode.cpptools 真实 C 工程 + 截图
npm run package
```

产物：`dist-vsix/source-insight-context-relation-2.1.1-PR.3.vsix`。

发布下一次本地修订前运行 `npm run version:local`，只递增 `-PR.` 后的序号。实际合入新版上游后才运行 `npm run version:local -- 2.1.2`，更换基线并从 `-PR.1` 开始。脚本同步更新显示名、安装清单、锁文件和文档。重复执行 `npm run package` 不会改版本。

## License

MIT
