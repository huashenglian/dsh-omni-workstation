# Changelog — dsh-omni-workstation

> [Back to root AGENTS.md](..)

## v2.22 / 0.2.3 — 视觉提示词拆成「无视觉」默认 + 「用于审查」可选开关

- **默认视觉分析提示词改为只覆盖「自身没有视觉能力」的场景**：`DEFAULT_PROMPTS.vlm` 现在明确说明 `analyze_image` 接入另一个强视觉模型（需传 `image_path` / `attachment_id` 与具体问题、注意跨模型传录的信息流失），保留多图对照、`{{max}}` 张数、`image_diff` / 已有结论不重复调用 / `show_image` 说明；**移除自带的「你自身能看图时，直接看即可…」分支**。
- **新增开关「视觉分析用于审查」**（设置 → 开关扩展 → VLM，`globalConfig.visionReview`，**默认关闭**，鼠标悬停开关显示 tooltip）：开启后把固定文案「你自身能看图时，直接看即可，该工具接入强视觉模型，只有需要像素级细节、精确色值/坐标、图内文字、UI 布局等更精确分析时才用它辅助作为图像审查工具。」追加进 `【图片】` 提示段；用户自定义 `prompts.vlm` 也照样追加（与「图片上限」同等待遇，不随覆盖丢失）。VLM 关闭时整段不注入（0 token）。
- **配套**：`omni-vision.schema.json`、README（中/英）、功能文档与配置参考同步；`applyPatch` 支持 `visionReview` 布尔写入。
- **测试**：新增默认文案断言 / 开关开闭与覆盖组合 / patch 写入 3 条，单测 **612 全绿**；E2E 安装到 web profile 并用 `agnes-3.0-flash` 对话验证。
- **版本号**：`package.json` → **`0.2.3`**（正式版）。

## v2.21 / 0.2.2-beta.5 — 修复 dsh 0.3.0 下对话被吞（vision section 缺 `order`）

- **修复「本轮运行失败 / 消息被吞」**：`system-prompt/assemble` 监听注入的 `omni:workstation:vision` section 缺少 `order` 字段。dsh **0.3.0-rc.1** 的 `dsh-system-prompt` 会读取每个 section 的 `order` 并写进 `system/message` 事件，缺失值为 `undefined`，被新版 `dsh-util-values.snapshotJsonValue()` 拒收 → `session.append("system/message", …)` 抛 `session event "system/message" carries non-JSON-serializable data` → 整轮对话失败，用户发出的消息不落库、界面表现为「吞消息」。**补 `order: 2951`**（紧跟主 section `omni:workstation` 的 `2950`）。
- **为何以前没事**：0.2.x 运行时不校验 section 的 `order`，该字段缺失被静默容忍；升级到 0.3.0 后才触发。注册视觉 section 时相邻的正规 section 一直带 `order: 2950`，属遗漏而非设计。
- **测试**：`tests/vision-capability-prompt.test.js` 增加 3 条断言（order 存在 / 为有限数 / 等于 2951）作为回归保护；单测 **609 全绿**，无 E2E。
- **版本号**：`package.json` → **`0.2.2-beta.5`**。**本地工作区改动，尚未发布**（无 tag / 无 push / 无 npm publish）。
- **注意**：安装副本 `~/.dsh/profiles/web/node_modules/dsh-omni-workstation/` 的旧版此前已手工打过同一行补丁；将来用 beta.5 覆盖安装即可保持一致。

## v2.20 / 0.2.2-beta.4 — 原生视觉优先默认开 + 审查/复查场景可走 analyze_image

- **原生视觉优先默认开启**：`globalConfig.nativeVisionGate` 缺省值由 `false` 改为 `true`（字段缺失即开；用户显式写入的 `false` 原样保留）。`omni-vision.schema.json`、README（中/英）、功能文档同步。
- **拦截文案补「特殊场景」**：`analyze_image` 被拦时改为「analyze_image 未执行：当前模型可直接看图，请直接查看图片（或 read_image）。若你实际看不到图片或特殊场景需要调用analyze_image，重试并传 native_vision_failed: true。」——明确告诉模型：即使自身有视觉，审查、复查等需要交叉验证的场景仍可用该工具。`native_vision_failed` 参数说明与视觉能力段的拦截提示同步写明这一逃生口。
- **测试**：新增「默认开 / 显式 false 保留」纯函数断言与「配置缺字段时 listener 默认拦截且文案含特殊场景」断言；单测 609 全绿（基线 607 + 2 新增），无需 E2E。
- **版本号**：`package.json` → **`0.2.2-beta.4`**（发布记录见根 AGENTS.md）。

## v2.19.1 / 0.2.2-beta.3 — 恢复「真正无视觉」错误的强提示

- **只给 `IMAGE_UNSUPPORTED_MODEL` 追加提示**：`read_image` 失败时读取 `result.error.info.code`，仅当路由本身不支持图片输入（dsh 的 `IMAGE_UNSUPPORTED_MODEL`）才追加一句强提示：「当前模型没有视觉能力，看不到图片；不要再用 read_image，立刻改用 analyze_image（传 image_path / attachment_id 并给出具体问题）」。
- **其它错误继续原样返回**：`.ts` 路径、格式不符、文件过大、损坏、无错误码等一律不追加任何插件文案，避免把「用错路径」误翻译成「没有视觉能力」。
- **能力段补充兜底句**：视觉模型的能力声明加入「如果你实际看不到图片内容（没有收到图像），不要假装看过，直接用 analyze_image」——覆盖「声明了 image 但实际无视觉」的模型（如 ZhipuAI/GLM-5.2）。
- **纯文本读图风险写进提示**：实测发现部分上游纯文本模型调用 `read_image` 会让请求直接中断，因此纯文本能力段与 `IMAGE_UNSUPPORTED_MODEL` 强提示都明确写「会被拒绝、部分上游还会让本次请求直接中断」。
- **版本号**：`package.json` → **`0.2.2-beta.3`**（**2026-11-23 已发布**：发布树 `main`/`master` + tag `v0.2.2-beta.3` + GitHub Release（prerelease）+ npm dist-tag `beta`；`latest` 仍是 `0.1.2`）。真机验证因上游纯文本读图会中断请求而中止；单测 607 全绿。

## v2.19 / 0.2.2-beta.2 — 视觉能力声明 / 移除 read_image 误判提示 / 上限对模型可见

- **修复「一次 read_image 读错文件，AI 从此以为自己没有视觉」**：删除 v2.17 的 `read_image` 失败追加提示（它不区分原因，把 `.ts` 路径错误也翻译成「你看不到图片，改用 analyze_image」）。现在 `read_image` 成功/失败都**原封不动返回 dsh 原生结果**，AI 按真实报错自行修正。
- **每回合视觉能力声明（仅由模型能力决定）**：新增 `system-prompt/assemble` 监听，按当前步骤 `modelSelection` 解析 `inputModalities`：
  - 声明含 `image` 且「动态多模态适应」开启 → 明确告知「当前模型支持图片输入」，并点明历史里「无法查看图片」类提示只针对当时某次调用，避免 AI 自我设限。
  - 纯文本模型 → 只说「不能直接看图，用 analyze_image」，**绝不出现「支持图片输入」**。
  - 动态适应关闭 / 能力无法解析 / VLM 未配置 → 整段不注入（0 token）。
- **`analyze_image` 描述改为场景排序**：主场景是「模型自身没有视觉能力时用它看图」，次场景才是「有视觉能力时的精确分析辅助」；不使用「兜底 / 复核」这类贬低定位的词。
- **图片张数上限对模型可见**：上限数字写入工具 description、`image_paths`/`attachment_ids` 参数说明、系统提示词不可编辑的「【图片上限】」行（用户自定义提示词也挤不掉）。设置改动会按签名重注册 `analyze_image`，描述里的数字与硬拦截始终一致；不再出现「上限 6、AI 却按 1 张分批」。
- **设置页收紧**：「单次最多图片数」移除长说明，只保留标签 + 数字框 + 单位「张」，悬停显示「1–20，默认 6」。
- **`viewImageToolHint` 修正**：原生视觉优先**关闭**时，视觉模型的图片 marker 也指向自身视觉（此前只看开关，会把视觉模型推给 analyze_image）。
- **测试**：606 全绿（新增 8：能力段四态、上限重注册、工具描述场景排序、read_image 原样返回、marker 文案）。
- **版本号**：`package.json` → **`0.2.2-beta.2`**（**2026-11-23 已发布**：发布树 `main`/`master` + tag `v0.2.2-beta.2` + GitHub Release（prerelease）+ npm dist-tag `beta`；`latest` 仍是 `0.1.2`）。

## v2.18 / 0.2.2-beta.1 — analyze_image 多图对照（硬上限）

- **一次传多张图**：`analyze_image` 新增 `image_paths` / `attachment_ids`（数组，按顺序编号「图1、图2…」）。四种协议（openai-completions / responses / anthropic / gemini）都会把多张图放进**同一个请求**，文本块前缀列出「图1：a.png」，模型能回答「图1 和图2 的按钮有什么区别」。单图老参数与单图行为完全不变。
- **张数硬拦截（不是提示词）**：新增 `globalConfig.analyzeImageMaxCount`（默认 **6**，范围 **1–20**）。超过上限的调用在 `resolveImages()` 里**直接抛错**，发生在任何网络请求之前——不烧 VLM token；报错含当前上限与分批建议。设为 1 即 v2.17 的单图行为。
- **其它闸门**：单张 20MB（原有限制，错误信息带「第 N 张（文件名）」）、合计 40MB（新增，防 6×20MB 撑爆请求体）。
- **附件 id 支持前缀**：纯文本模型只能看到 8 位短句柄（`attachment sha256:1a2b3c4d`），此前精确匹配会报「未知附件 id」。现在接受唯一前缀，多命中时报错并提示加长。
- **失败回退**：多图 413/400 时同卡**降采样重试一次**（不消耗重试次数）；JPEG 仍走逐张 JPEG→PNG；兜底卡始终逐张降采样；再失败才回退下一张卡。
- **提示词**：`vlm` 默认文案加入多图用法与「只比像素差异用 image_diff」的分工；上限用 `{{max}}` 动态注入（改配置即变，用户自定义提示词里也能用）。
- **设置 UI**：设置 → 开关扩展 → VLM 新增「单次最多图片数」（1–20，失焦/回车才钳制）。
- **版本号**：`package.json` → **`0.2.2-beta.1`**（**2026-11-23 已发布**：发布树 `main`/`master` @ `bb8ef69` + tag `v0.2.2-beta.1` + Release id `454768433`（prerelease）+ npm dist-tag `beta`；`latest` 仍是 `0.1.2`）。

## v2.17 / 0.2.1-beta.1 — 兜底开关 / 原生视觉优先开关 / 提示词卡片 / 输入框失焦钳制

- **兜底模型可停用（req 1）**：`fallbackConfig.enabled`（默认 `true`），卡片头部展开图标左侧新增开关。关闭后所有卡片失败**直接报错**，不再退回能力较弱的免费模型；若一张完整卡都没有，`analyze_image` / `ocr_image` / `detect_elements` 随之不注册（0 token），而不是拿兜底模型硬顶。所有判定统一走 `fallbackHasModels()`（语义改为「真的会被调用」）。
- **原生视觉优先改为开关（req 3）**：`globalConfig.nativeVisionGate` **默认关闭**。开启（且「动态多模态适应」开启、当前模型声明图片输入）时，`analyze_image` 被拦截并提示「若你实际看不到图片，重试并传 native_vision_failed: true」——文案不再暴露「动态多模态适应」这类插件内部机制。关闭时（默认）模型可直接调用 VLM，适合像素游戏等「模型自带视觉较弱」的场景。
- **`read_image` 失败兜底提醒**：`tools/post-execute` 监听原生 `read_image` 的失败结果，在 VLM 有效且动态适应开启时追加一句「若你看不到图片内容，改用 analyze_image（image_path 传同一路径）」。异常一律放行原结果。
- **插件提示词卡片（req 4）**：设置页新增「插件提示词」卡片（位于模块开关与扩展卡片之间），5 个小卡：视觉分析 / 视觉工具箱 / 生图 / 视频 / 语音。每行右侧 🖊 打开编辑弹窗（textarea + 恢复默认 + 保存），自定义过的行带「已自定义」标记。文案存 `globalConfig.prompts`，留空即恢复默认。
- **提示词注入**：`systemPrompt.section({name:'omni:workstation', order:2950})` 把「已启用模块」的提示词拼成一段系统提示；文本是 provider，面板保存后**下一步即生效**，无需重启；模块全关则整段消失（0 token）。
- **输入框改为失焦钳制（req 5）**：`show_image` / `show_video` 的最大高度输入框改成草稿态，`blur` / Enter 才钳制（Esc 还原）；`videoCardLimit` 同病同治。此前输入「100」会被立刻改写成 64，根本打不进去。
- **版本回退告警**：配置新增 `meta.lastKnownVersion`。当运行版本比记录版本更旧（profile 依赖被重置成注册表旧版本时会发生），启动日志 warn，设置页「关于」显示黄色提示与修复命令。
- **镜像模型**：保留（dsh 核心上传门禁读用户所选模型的 `inputModalities`，插件层绕不过），文案改为说明「声明含 image 可直接上传，纯文本模型需镜像或换模型」，卡片默认折叠。
- **版本号**：`package.json` → **`0.2.1-beta.1`**（**2026-11-23 已发布**：发布树 `main`/`master` @ `2833e99` + tag `v0.2.1-beta.1` + Release id `454583170`（prerelease）+ npm dist-tag `beta`；`latest` 仍是 `0.1.2`）。

## v2.16 / 0.2.0-beta.1 — show_image 改为正文插图

- **图片移到对话正文**：`show_image` 不再注册 `tool.call.toolview` 卡片（那张卡落在「已调用工具」折叠区里，默认看不到）。新增 `conversation.chat.turnTail` 插图槽：本轮所有 `show_image` 的图片以「轻小说插图」样式出现在**回复正文结尾**（居中、圆角、带文件名图注、点击放大灯箱），与工具折叠状态无关。
- **AI 可决定穿插段落**：模型若在最终回复里写 `![说明](绝对路径)`，dsh 原生 Markdown 会就地渲染；插图槽检测到该路径已被正文引用就跳过它，避免同一张图出现两次。仅「正文里真的写了图片语法」才算，**只是嘴上说「已展示 D:\...png」不会**让插图消失。
- **版本号**：`package.json` 由 `0.1.2` 提升为 **`0.2.0-beta.1`**（未发布、未打 tag、未推送）。设置页「关于」与 `GET /omni/config.version` 运行时读取该文件。

## v2.15 — 默认全开 / 严格工具门禁 / 图片灯箱 / dsh 源码启动

- **模块默认改开**：生图（`imggenEnabled`）、视频（`videoEnabled`）、语音总开关（`voiceEnabled`）由 `false` 改为 `true`；`ttsEnabled` 保持 `true`；`sttEnabled` **保持默认关**（D1：默认配置是免 Key 的本地 FunASR，默认开就会指向未启动的本机服务）；`visionToolsEnabled` 保持 `true`。只影响「字段缺失」的配置，显式写入的 `false` 原样保留（D3）。
- **auto-vision 默认关闭**：`mirrorConfig.autoVisionEnabled` 由 `true` 改为 `false`；显式 `true` 的旧配置仍生效，模型选择器里不再默认出现 `auto-vision`。
- **开关只决定上限，工具只在配置完整时注册**：所有工具注册、`/omni/config` 可见性与启动日志统一走同一组门禁谓词（`isVlmLive` / `isImggenLive` / `isVideoLive` / `isVoiceLive` / `isSttLive` / `isMediaLive` / `toolkitToolNames`）。配置不完整时 schema 不进模型上下文（0 token）。**兜底模型算「已配置」（D2）**：`fallbackConfig.models` 非空时 `analyze_image` 仍注册，即使一张完整卡都没有。
- **工具箱收窄**：`zoom_image` / `sample_colors` / `image_diff` / `show_image` / `show_video` 无需任何配置；`ocr_image` / `detect_elements` 需要一张完整 VLM 卡片或非空的 `fallbackConfig.models`，否则不注册。
- **`show_image` 强化**：单图点击放大灯箱（同页遮罩 + 原图，Esc / 点遮罩 / 关闭按钮退出）；输出改为绝对路径，可被 dsh 原生 Markdown 图片渲染器接住（不再用 `file:///` 前缀）。`generate_image` 输出同步改绝对路径。多图 ≤8 与高度设置不变。toolview 改用 Tool 槽提供的 Gateway `loadImage`（旧 `sessions.binding(sessionId)` 在新壳子里拿不到附件，卡片会显示「图片读取失败」）；仅剩附件 id、没有完整 ref 的 sanitized marker 仍保留旧读取路径。
- **`dsh web` 从源码启动修复**：本地 `deepseek-harness` 源码树缺 client/typert 构建产物导致 `startup failed: 1 required plugin did not activate`。执行 `pnpm run build`（或 `build:artifacts`）生成产物即可，**不修改 dsh 源码**。构建步骤见 [`docs/plan/v2.15-defaults-gating-image-display.md`](../plan/v2.15-defaults-gating-image-display.md)。

## v2.14 — 适配 dsh CLI/headless：配置文件双位置 + 免重启热加载 + JSON Schema

- **CLI / headless 真正可用（此前完全不可用）**：`inject` 由 `['tools','webServer','llm']` 收窄为 `['tools','llm']`。cordis 语义是「inject 内的服务全部可用插件才加载」，而 `@deepseek-ai/dsh-headless` 的 patch 明确写着不挂 Host / HTTP server —— 也就是说 `dsh --profile headless "…"` 里插件**根本没加载过**，所有工具都不存在。现在 `/omni/*` 路由改为 `bindWebRoutes(ctx)`：有 `webServer` 才绑（`ctx.effect` 收 disposer，避免 `register` 重复路径直接 throw），并用 `ctx.inject(['webServer'], …)` 兜住「webServer 晚于插件提供」的情况；没有 webServer 的组合照样注册工具、不报错。
- **配置文件位置：双位置兼容**（新增 `lib/config-path.js`，纯函数）：
  1. `$DSH_OMNI_WORKSTATION_CONFIG_DIR/omni-vision.json`（测试/高级覆盖，语义不变）
  2. `~/.dsh/omni-vision.json`（设了 `DSH_HOME` 则为 `$DSH_HOME/omni-vision.json`）—— **推荐位置**，存在即优先；全新安装也写这里
  3. `~/.dsh/profiles/<profile>/node_modules/dsh-omni-workstation/omni-vision.json` —— 旧位置（v2.5–v2.13），home 没有配置时继续沿用，**不自动搬家、不丢配置**
  每次读取都重新判定优先级（运行期新建/删除 home 文件会在下一次读取切换，并日志报 `config path changed`）。原 v2.5 的 legacy 探测（`settings.prepareDocument()` dirname / `$DSH_HOME` / `homedir()`）被这一级取代并删除。
- **改文件免重启**：`agent/pre-step` 里按 `path+mtimeMs+size` 戳比对（无 watcher、无轮询），变了就重跑 `syncToolRegistration()` + `syncBuilderCommand()` —— 手改配置存盘后**下一个 agent 步**工具即出现/消失。自己写盘（设置页保存）的 mtime 记入 `selfWriteStamp`，不会把自动保存误报成「外部编辑」。
- **坏配置不再被覆盖**：`loadConfig` 解析失败时**只内存回退** `.bak`，用户的文件原样保留（旧实现会 `copyFileSync(bak, file)`，手改少一个逗号就把整份改动丢掉）。`storeConfig` 改为「临时文件 + `renameSync`」原子替换（并发 profile 不会读到半截 JSON），写前 `mkdirSync(recursive)`，并且每次写盘把 `$schema` 补回第一个键（`normalizeConfig` 只回填已知字段，否则首次保存后补全提示就没了）。
- **启动日志（CLI 唯一的反馈通道）**：`[dsh-omni-workstation] config: <绝对路径> (<home|plugin|home-new|env>) | vlm=on(2 cards) toolkit=on media=off imggen=off video=on(1) tts=off stt=off fallback=on`；无 webServer 时追加「无设置页与 /omni 路由，直接编辑该文件即可」；配置仍在旧位置 / 两份同时存在 / 一个模块都没生效（默认空卡）时各给一条 warn 并指出缺什么。
- **JSON Schema**（新增 `omni-vision.schema.json`，随包发布）：draft 2020-12，33 个顶层键全覆盖、关键枚举（VLM 供应商 33 个 / 4 协议、生图 4 协议、视频 9 供应商 + 7 协议、语音 7 供应商、STT 5 供应商 + 4 输出样式）与代码常量对齐；插件启动/写盘时把 schema 复制到配置文件同目录，因此 `"$schema": "omni-vision.schema.json"` 在 home 与插件目录两种位置都能被编辑器解析。
- **设置页「关于」显示配置文件绝对路径**（读 `GET/POST /omni/config` 的 `path`），web 用户也能一眼看到文件在哪。
- **测试**：新增 5 个套件 —— `config-path`（优先级矩阵 8 例）、`config-write`（建目录/原子写/`$schema`/坏 JSON 不覆写 3 例）、`cli-mount`（无 webServer 挂载 + 14 条路由只绑一次 2 例）、`config-hot-reload`（改文件生效 / 关模块生效 2 例）、`schema-coverage`（schema 与 `normalizeConfig({})` 键集不漂移 + `$ref` 可达 5 例）。全量 **548/548 通过**（基线 528 + 20）。
- **文档**：README（中/英）新增「配置文件 / Configuration」与「CLI / headless」两节（写明路径、优先级、Windows 示例、迁移命令、免重启与排错），「工作原理」「卸载」两段纠正（home 配置卸载后保留、插件目录内旧配置随插件移除）；新增 [`docs/reference/configuration.md`](../reference/configuration.md)（字段级参考 + 编辑器补全 + 排错表）；`package.json` `files` 补 `omni-vision.schema.json` 与 `lib/config-path.js`。
- **验证阶段修掉的两处真 bug**：① `resolveActiveConfig` 的 `exists` 默认值误写成 `() => false`，导致每次启动都判定成 `home-new`、**插件目录里的旧配置被静默忽略**（老用户等于丢配置）——改为默认 `node:fs` 的 `existsSync`，并补一条真实临时目录的回归用例；② `ctx.logger` 的 info/warn 在部分组合里不落到终端，CLI/headless 面看不到启动报告——`omniLog` 改为 warn/error 一律回显 stderr、无 `webServer` 时 info 也回显；「无设置页」提示延后 2.5s 判定（`webServer` 可能晚于插件提供，否则 web 启动会被误标成 headless）。
- **不做**：不新增任何斜杠指令 / CLI 子命令（配置只用文件），不加文件监听器，不自动搬家旧配置，`package.json` 版本号仍为 `0.1.2`（按约定发布时才提）。

## 0.1.2 — 正式版（v2.13 里程碑）

- package.json 版本由 `0.1.1` 提升为 **`0.1.2`**（设置页「关于」与 `GET /omni/config` 的 `version` 均由服务端运行时读取该文件，无需改前端，`lib/**` 不硬编码版本串）。本版对应开发里程碑 **v2.13 —— STT 语音转文字模块**（见下方 v2.13 条目）：新增 `voiceConfigStt` 配置层与 `sttEnabled` 子开关、5 家供应商共用 `openai-stt` 协议的 `transcribe` 工具（默认 funasr 本机零配置）、四种输出样式（text/timestamps/srt/vtt）、与 `analyze_media` 的三层冲突接管（STT 有效时音频一律走 transcribe，视频通道不受影响），以及 `/omni/models {stt}`、`/omni/key {stt}`、`/omni/stt/test` 新路由；已通过真实浏览器 E2E（SiliconFlow）验证，并修正了一处转写结果无损 JSON 序列化的真 bug（`f297558`）。
- **已发布**（2026-10-16）：GitHub（`main` / `master` + tag `v0.1.2`）+ npm（`dsh-omni-workstation@0.1.2`）。发布内容 = v2.13（STT 语音转文字）+ 下方 v2.13.2 两条目（动态多模态硬拦截、导航图标与文档整理）。

## v2.13.2 — 动态多模态适应硬拦截

- **`analyze_image` 硬拦截（用户问题修复）**：当 `globalConfig.dynamicMultimodalAdapt` 开启 **且** 当前会话模型声明图片输入（`inputModalities` 含 image）时，`tools/pre-execute` 拦截 `analyze_image` 调用并拒绝（`kind: 'deny'` + 明确的中文 reason，指路「直接看图 / read_image」）。仅在以下两种情况**允许**用兜底：(a) 调用显式传 `native_vision_failed: true`（模型实际看不到图片 —— 包括 image 字段被错误填到纯文本模型、消息里根本没图片、视觉调用报错），(b) `dynamicMultimodalAdapt` 关闭 / 当前模型声明非多模态。**纯函数** `nativeVisionDenyReason(adapt, accepts, tool, args)` 导出，新增 `dsh-omni-workstation/tests/dynamic-vision-gate.test.js`（9 条用例：6 纯函数 + 3 监听器）覆盖所有门控组合。
- **设计要点**：闸门只针对 `analyze_image` —— 因为它是被原生视觉（直接看图 / `read_image`）**等价替代**的唯一工具。其它 5 个视觉工具箱工具（`zoom_image` / `sample_colors` / `image_diff` / `ocr_image` / `detect_elements`）没有原生替代，是真有功能差异的辅助工具，保持可调。视频 / 音频通道 dsh 原生不支持（视频走 `analyze_media`、音频走 `transcribe`），不受影响。
- **`analyze_image` 工具描述 + 新参数**：`native_vision_failed: { type: 'boolean' }`（可选，无 `required` 键）——仅在模型实际看不到图片时传 true；动态多模态适应开启下不传此字段会被拦截。措辞同步更新：「...仅当直接看图或 read_image 失败时才调用本工具——动态多模态适应开启时此类兜底调用必须传 native_vision_failed: true，否则会被拦截」。
- **测试 setter**：新增 `_setLastSourceAcceptsImages(v)`（test-only），与既有 `_setLastSource` / `_resetLastSource` 配套，单测可直接驱动模块状态而无需走完整的 `agent/request → agent/pre-step` 流程。
- **验证**：528/528 单测绿（基线 519 + 9 新增）；浏览器真机 E2E（tier-lite，声明 image 但实际看不到）实测：第一次直接调 `analyze_image` → 被拒绝并触发 `read_image` 失败 → 模型自动改用 `native_vision_failed: true` 兜底并成功返回完整图像分析。

## v2.13.2 — 全模态导航图标 + 文档整理

- **设置左侧导航「全模态」图标改为「工作箱」字形**（`client.js`）：宿主 `settings.section` 合约只有 `id/order/label`、**无 icon 字段**，第三方设置壳（`@michengai/dsh-codex-ui` 的 `sectionIcon()`）对未知 id 一律回退到默认的 lucide `Box` 立方体。实现：`lib/client.js` 挂一个 `MutationObserver`，在宿主自身 rAF 之后重写该导航行 `<svg>`（viewBox `0 0 1024 1024`、`fill: currentColor` 跟随主题），带 `data-omni-nav-icon` 标记保证幂等；切换分区 / 重开设置面板均稳定生效（已浏览器实测）。
- **文档整理**：README（中/英）把「安装」移到正文最上方（封面 + 徽章之下），改为居中标题头 + 锚点导航行（参考 dsh-livechat 版式）。本轮为纯图标 + 文档调整，**无工具行为变化**、无版本号变更（仍 `0.1.2`）。

## v2.13 — STT 语音转文字模块

- **新增 STT 配置层** `voiceConfigStt`（+ `voicePresetsStt` 预设栏、`sttEnabled` 子开关）：`{provider, protocol, endpoint, apiKey, model, timeoutMs, retryCount, language, hotwords, outputMode, extraParams}`。`normalizeSttConfig` 对旧 TTS 形状的 `voiceConfigStt`（provider=mimo 等）静默回退到默认配置，旧配置照常加载。默认供应商 **funasr**（本机跑 FunASR 即可零配置、无需 Key）。版本号已提升为 **0.1.2**（见上方 0.1.2 条目；仅本地，未发布）。
- **5 家供应商共用一套协议** `openai-stt`：`POST {endpoint}/audio/transcriptions`（multipart，`file`+`model`，可选 `language`、`prompt`=热词、`extraParams` 展开）。openai（25MB）/ groq（25MB）/ siliconflow（50MB）/ funasr（无限制）/ custom（自填端点，无限制）；无厂商上限者走 64MB 安全上限。
- **新增工具 `transcribe`**：参数 `audio_path` | `attachment_id`（二选一，attachment_id 优先）+ 可选 `language` / `hotwords` 覆盖面板配置。返回 `{ok, text, language, duration, filePath, segments, detail}`，**只出文本块**（音频块会被纯文本模型的 sanitize 静默剥离）。门控 `voiceEnabled === true && sttEnabled === true && isSttConfigValid(voiceConfigStt)`，默认关闭；关闭或配置无效时**完全不注册（0 token）**。
- **输出样式** `outputMode`：`text`（纯文字）/ `timestamps`（带时间戳）/ `srt` / `vtt`（字幕文件，落 `<工作区>/.omni-workstation/transcripts/`）。
- **与 `analyze_media` 的三层冲突接管**（STT 有效时音频一律走 transcribe）：① `analyze_media` 工具描述改写为「仅视频分析」；② `tools/pre-execute` 在请求发出**前**拦截音频调用（deny + 指路 transcribe，零浪费 VLM 请求）；③ `askMedia` 兜底拦截抛错。**视频通道不受影响**（视频分析行为完全不变）；STT 关闭时三层全部失效，恢复原行为。
- **面板**：语音 tab → STT 子页表单（供应商 / 端点 / Key+眼睛 / 模型+获取 / 输出样式；「高级选项」默认折叠：语言 / 热词 / 超时 / 重试次数 / 附加参数 JSON）；「试一下」区支持选本地音频或麦克风录音，当场显示转写结果（音频仅内存 base64 传输，录音不落磁盘）。
- **新路由**：`/omni/models {stt:true}`（拉模型，关键词过滤 + 空结果兜底）、`/omni/key {stt:true}`（查看 Key）、`/omni/stt/test`（`POST {base64, name}`，**仅 base64**——不接受路径，避免把任意本地文件直接上传到第三方端点；srt/vtt 落 `<配置目录>/transcripts/`）。
- **重试语义**：`retryCount` = 总尝试次数（1–10），仅在**网络错误 / 429 / 5xx** 时重试，其余 4xx 立即抛错。
- **未做（留待评估）**：超限音频或不支持格式只报错 + 给建议（如「先压缩或切片，或改用本地 FunASR」），**不做自动切片/转码**；无说话人分离（diarization）开关。
- **验证**：单元测试五个套件（`stt-config` / `stt-conflict` / `stt-execution` / `stt-routes` / `stt-tool`）全绿。

## 0.1.1 — 正式版（v2.12 里程碑）

- package.json 版本由开发期 `2.12` 正式定为 **`0.1.1`**（设置页「关于」与 `GET /omni/config` 的 `version` 均由服务端运行时读取该文件，无需改前端）。开发里程碑仍用 v2.x.y 记在 changelog/plan，见根 AGENTS.md「版本号约定」。
- **VLM 卡片新增两个模态开关** `video` / `audio`（默认关闭）：视频/音频直连卡片 API 做分析，卡片开关是唯一门控 —— 没有任何卡片开启对应模态时 `analyze_media` 完全不注册（0 token）。
- **`show_image` 支持一次展示多张**（`image_paths`，最多 8 张，横向并排），单图用法与行为不变。
- **新增 `show_video` 工具 + 内嵌播放器**：只展示不分析，视频字节经 `POST /omni/media`（base64 JSON，32 MB 上限，仅限工作区内路径）取回。
- **「工具设置」新增两个显示尺寸输入**：图片 `showImageMaxHeight`（默认 180）、视频 `showVideoMaxHeight`（默认 360），仅影响展示，不进任何工具 schema。
- 本版**仅本地版本号提升，未发布**：无 tag、无 push、无 subtree split。

## v2.12 — 卡片视频/音频模态 + analyze_media + 媒体展示

- **VLM 卡片新增两个模态开关** `video` / `audio`（默认关闭，只在卡片展开体内可切换）。经既有三处持久化白名单（`masked` / `patchCard` / 整表 `apis`）真实落盘，`normalizeConfig` 补上同语义透传；旧配置自动补齐为 `false`，新建卡片默认 `false`。

- **新增单一工具 `analyze_media`**：把视频/音频**直连卡片 API**（绕过 harness 的 text/image 模态体系）。参数 `media_path` / `attachment_id`（二选一）+ `question`（必填），返回 `{ ok, answer, model, api, attempts, usage }`。
  - **注册门控**：没有任何卡片开启 `video` 或 `audio` 时，工具**完全不注册（0 token）**；开关一改即重注册/注销，未新增模块开关。
  - **回退选路**：只尝试开启了所需模态的卡片，未开启的卡片**零次请求**；单卡达 `retryCount` 上限后跳到下一张支持卡；支持卡全部失败则报错结束；**兜底模型（fallbackConfig）全程不参与**。
  - **协议形态**（实测）：`openai-completions` 视频走 `image_url` + `data:video/...` 数据 URL（`video_url` 会被端点半途静默丢弃，**禁止使用**）、音频走 `input_audio {data, format}`；`google-gemini` 走 `inline_data`；`openai-responses` / `anthropic-messages` 未验证，返回 null 即跳过该卡。
  - 媒体读取走 `resolveMedia`，单文件上限 64 MB；路径按会话工作目录解析，不回退 `process.cwd()`。

- **`show_image` 支持一次展示多张**：新增 `image_paths` 数组参数（最多 8 张），工具卡片内**横向并排**渲染；单张解析失败只让该张显示错误标记，其余照常显示；单图（`image_path` / `attachment_id`）行为不变。

- **新增 `show_video` 工具 + 内嵌播放器**：只做展示、不分析（理解内容请用 `analyze_media`），工具结果只出文本块。播放器小屏默认暂停、无原生控件，**hover 才显示**底部进度条（可点击跳转）、全屏按钮、画面中央播放键与右下角暂停键；全屏为**页面内更大模态**（非浏览器原生全屏）。视频字节经 `POST /omni/media`（base64 JSON，**32 MB** 上限，限定当前工作区内路径）取回。

- **「工具设置」新增两个显示尺寸输入**：图片 `showImageMaxHeight`（默认 **180**）、视频 `showVideoMaxHeight`（默认 **360**），钳制 64–2000 px，仅影响展示，不进任何工具 schema。

- **验证**：单元测试 385 全绿；E2E 用真实 Gemini 卡片 + `tier-lite` 对话模型跑通视频与音频（视频得到画面内容描述，音频得到逐字转录）。

## 0.1.0 — 正式版

- package.json 版本由开发期 `2.11.3` 正式定为 **`0.1.0`**（设置页「关于」显示 0.1.0）。开发里程碑仍用 v2.x.y 记在 changelog/plan，见根 AGENTS.md「版本号约定」。
- VLM 卡片「上下文窗口 / 最大输出」改为 i18n（zh/en：Context Window / Max Output）。
- 开关扩展 → 视频：去掉「开启后在斜杠菜单出现 /build-video-tool…」长提示（溢出可视区）。
- 关于：「说明」→「帮助」；帮助窗口静态文案清空（保留 UI），预留 `HELP_DOC_SOURCES` + `fetchGithubDoc` 从 raw.githubusercontent.com 拉文档（CORS 可用，推送后填源即可）；检测更新右侧新增 GitHub 图标按钮。
- 关于：GitHub 按钮跳转 `https://github.com/huashenglian/dsh-omni-workstation`；「检测更新」走 `GET /omni/update-check`（GitHub releases → tags → raw package.json），有新版本时结果可点击打开发布页。已推送仓库并打 tag `v0.1.0`。

## v2.11.3 — 动态多模态适应开关 + 多模态生图验证提示

- **新配置** `globalConfig.dynamicMultimodalAdapt`（默认开）。设置 → 开关扩展 → VLM 折叠区新增「动态多模态适应」。
- **开启时**：按当前对话模型 `inputModalities` 是否含 image 自适应——多模态则跳过 tool-result 图片 sanitize、生图验证提示用「必须立即视觉验证此图片…」（**即使 VLM 开**）；纯文本则固定 `analyze_image`。
- **关闭时**：回到旧行为——始终 sanitize + VLM 开时始终 `analyze_image` 提醒。
- **防重复识图**：`analyze_image` 描述与 `viewImageToolHint` 明确「多模态优先 read_image/原生看图，仅失败才回退 analyze_image，禁止成功后再调用」。
- **验证**：单元 11/11；E2E：UI 有开关；adapt 开+sensenova+VLM 开 → native 提醒且无 analyze 提醒；adapt 关 → analyze 提醒。

## v2.11.2 — 视觉路由 + 生图验证提醒按 VLM 切换

- **当前模型视觉能力检测**：`sourceModelAcceptsImages(ctx)` 经 `llm.registration(provider).adapter.resolveModel` 读 `inputModalities`（对应 settings.yaml 的 `input: [text, image]`）。`agent/request` 与 `agent/pre-step` 缓存 `lastSourceAcceptsImages`。
- **图片识别路由**：
  - 视觉模型（`input` 含 image）：`agent/pre-step` **跳过** tool-result 图片 sanitize，模型可直接看图；看图失败再回退 `analyze_image`。
  - 纯文本模型：保持 sanitize + 强制走 `analyze_image`。
  - `analyze_image` 描述与 `viewImageToolHint` 按能力动态提示优先路径。
- **生图后自动验证提醒**：标签去掉「需 VLM 开启」。`resolveVerifyReminderMode`：
  - VLM 开 + `analyze_image` 已注册 → `⚠️ 必须立即使用 analyze_image 工具验证…`（原路径）
  - VLM 关（或无卡片）→ `⚠️ 必须立即视觉验证此图片：传入图片路径 "…" …`（适配原生视觉模型）
  - 开关关 → 不注入
- **验证**：单元 8/8（vision-routing）；E2E：sensenova 不强制 analyze_image；deepseek-v4-flash 调用 analyze_image；VLM 关生成后工具结果含「必须立即视觉验证」且无 analyze_image 提醒。

## v2.11.1 — 视频卡片上限配置 + `/build-video-tool` 自定义视频工具构建

- **视频卡片上限改为配置项** `videoCardLimit`（默认 10，硬顶 10）。设置页「开关扩展 → 视频」折叠区可改；`videoCardAdd` / `videoCardAddAi` 均做物理门禁（达上限直接 throw）。

- **开关扩展新增「视频」折叠区**（位于 VLM 下方）：
  - 「斜杠指令构建自定义视频工具」开关（默认开）→ 控制 dsh 斜杠菜单是否出现 `/build-video-tool`
  - 「视频卡片上限」数字输入（1–10）

- **斜杠指令 `/build-video-tool`**：
  - 程序先检测卡片数 vs 上限；达上限返回 error，**不注入**指南
  - 未达上限则 `agent.steer` 注入 skill 式构建指南（含脚手架、`videoCardAddAi` 契约、自检清单、详细度策略）
  - 用户只发指令无额外内容时，指南要求 AI 先向用户询问平台文档/URL/Key/模型
  - 构建知识全部在指令触发时注入，**不**做常驻 system prompt
  - 开关关闭 → 指令从菜单消失

- **AI 自定义视频卡片**：
  - 新 applyPatch：`videoCardAddAi`（limit + toolName 唯一 + adapter 校验）
  - 卡片 `source:'ai'` → 前端卡片头部**最左侧**（模型类型标签左侧）显示紫色 **AI** 徽章；**不渲染预设栏**（防预设覆盖自定义配置）
  - 折叠/展开/删除/编辑弹窗等常规操作不变
  - AI 卡的 toolName 不被 type 推导覆盖（用户卡仍保持旧逻辑）

- **custom-adapter 协议**：AI 可写 `adapterCode`（JS 对象表达式：`buildSubmit`/`parseTaskId`/`pollUrl`/`parseStatus`）对接内置协议未覆盖的平台。`isVideoConfigValid` 对 custom-adapter 仅要求 endpoint + 合法 adapterCode（model/key 可选）。运行时 `runCustomAdapterVideo` 执行提交/轮询/下载。

- **脚手架**：`video-builder.js` 导出 `ADAPTER_SCAFFOLD` 与 `buildVideoBuilderGuide()`；指南含完整字段表、错误接口、常见错误清单。

- **验证**：11/11 新单元测试 + 全量 272/273 通过（1 个协议列表断言已更新）；Playwright E2E：斜杠菜单出现 `/build-video-tool` → 发送 happyhorse 构建 prompt → 指南注入 → AI 70s 内创建 `generate_video_happyhorse[AI]` 卡片（endpoint/model 正确）→ 设置页视频 Tab 显示 AI 徽章（类型标签左侧）→ 开关扩展区显示指令开关与上限 10；新会话真实生成：happyhorse-1.0-t2v 出片 4.2MB mp4（约 1m15s / ¥0.06）。

## v2.11 — 视频多卡片面板 + 手动保存预设 + 删除全部模态框

- **视频面板重构为多卡片列表**（对标 VLM 面板）：`videoCards[]` 数组替代旧 `videoConfig`/`videoPresets`/`activeVideoPreset`。每张卡片 = `{id, name, type, toolName, description, enabled, collapsed, config, presets[], activePreset}`。卡片头 = [类型标签] + [卡片名] + [...菜单] + [启用开关] + [折叠按钮]（无拖动块）。卡片"..."菜单 = [删除(二次确认)] + [重置配置(二次确认)]。批量菜单 = [收纳全部] + [展开全部] + [删除全部(模态框)]。

- **每卡片独立工具注册**：`buildVideoToolDef(vc, toolName, desc, cardType)` 闭包捕获 vc（不再 loadConfig 重读）；`videoDisposers[]` 数组 + `videoCardSigMap{}` per-card 签名（sig = `card.id + toolName + description + enabled + JSON.stringify(config)`，覆盖全部配置字段）。`syncToolRegistration` 循环 `videoCards`，每卡独立检查 `cfg.videoEnabled === true && card.enabled !== false && isVideoConfigValid(card.config)`，try/catch per card 注册。5 个内置类型（通用/文生视频/图生视频/视频编辑/参考生成）+ 自定义类型，每类型限一张卡片，最多 10 张。

- **AddVideoCardModal 模态窗口**：模型名称 + 模型类型（组合框：5 内置 + 自定义，已存在类型灰显）+ 工具名称（通用只读，其他可编辑自动建议 `generate_video_<type>`）+ 模型定义（通用只读动态生成，其他可编辑模板）+ 取消/确定。自定义类型可添加/删除（内置不可删改）。

- **手动保存预设（3 模块统一）**：imggen + video(每卡片) + voice(TTS+STT) 预设栏均新增"保存"按钮（"+"左侧）。移除三处自动同步镜像（imggen L4762-4766、voice L4637-4641、video 旧 L4532-4536）。`normalizeConfig` 改为 `src.imggenConfig`/`src.voiceConfig`/`src.voiceConfigStt` 作为运行时真值源（不再从活跃预设派生）。新增 `saveImggenPreset`/`saveVoicePreset(subtab)`/`saveVideoCardPreset(cardId)` applyPatch 操作。"保存" = 将当前运行时配置覆写到活跃预设快照。

- **删除全部模态框**：共享 `ConfirmDialog` 组件（复用 `omni-confirm-modal` CSS），替代 VLM + video 的二次确认状态。VLM `confirmDelAll` 状态移除，改为模态框。

- **路由扩展**：`/omni/config` GET+POST 返回 `videoTools[]` 数组 + `videoVisible` 从 videoCards 重算；`/omni/models` + `/omni/key` 接受 `cardId` 参数（缺失时回退首个有效卡片）。

- **normalizeConfig 关键修复**：卡片 `config` 从 `normalizeVideoConfig(c.config)` 派生（卡片自身配置 = 运行时真值源），**不**从 `activePresetObj.config` 派生（那会导致 videoCardPatch 修改被静默回滚）。默认卡片创建时 preset config 使用 `JSON.parse(JSON.stringify(dc))` 深拷贝（防止共享引用破坏手动保存模型）。

- **验证**：253/253 单元测试通过（+13 新测试：迁移、fresh install、masked()、CRUD、手动保存、闭包捕获、provider 级联、card-level vs config-level 路由、normalizeConfig 运行时保留）；8/8 E2E API 测试通过（添加卡片→工具注册、配置填充→visible、禁用→invisible、启用→re-visible、模块开关 OFF→全 invisible、ON→re-visible、saveVideoCardPreset、toolName 唯一性）；Playwright 快照验证 UI 结构（类型标签+卡片名+菜单+开关+折叠+预设栏+保存按钮+配置字段）。

## v2.10.1 — Agnes VLM 协议修正 + 工件子目录约定 + 工具描述澄清

- **Agnes/agnes-cn VLM 协议修正**：`PROVIDERS['agnes']` 和 `PROVIDERS['agnes-cn']` 的 `protocol` 由 `anthropic-messages` 改为 `openai-completions`（Agnes 实为 OpenAI 兼容 API，**不支持** Anthropic messages），端点补 `/v1` 后缀（agnes→`https://apihub.agnes-ai.com/v1`、agnes-cn→`https://api.agnes-ai.cn/v1`）。旧错配导致 VLM 调用失败、全部落到 fallback 模型（attempts>1）；修正后 E2E 验证 model=agnes-2.5-flash、card=VLM API 单卡一次成功（attempts=1）。

- **工件子目录约定**：generate_image 默认输出 `.omni-workstation/artifacts/images/`（替代工作区根）、generate_video 默认输出 `.omni-workstation/artifacts/videos/`、全部 7 个 TTS 函数（runMimoTts/runMinimaxTts/runDoubaoTts/runIndexTtsTts/runGptSovitsTts/runVoxCpmTts/runTtsWebuiTts）默认输出 `.omni-workstation/artifacts/audio/`（替代旧的扁平 `.omni-workstation/artifacts/`）；工具描述已同步更新反映新默认值。视觉工具箱工具（vision-tools.js）的工件路径仍为 `.omni-workstation/artifacts/`。

- **工具描述澄清**：analyze_image 标记为「【图片分析主工具】」（AI 应优先使用它进行图片理解）；show_image 澄清为「仅展示，不分析」（仅用于向用户呈现图片，不做内容分析）；ocr_image 澄清为「仅返回图中文字内容」（文本提取，非图片理解）。E2E 验证 AI 直接使用 analyze_image 而非 show_image 进行图片分析。

## v2.10 — 本地语音供应商完善（IndexTTS / GPT-SoVITS / VoxCPM / TTS-WebUI 桥接）

- **4 个本地语音供应商接入动态工具注册**：IndexTTS（POST /api/v1/tts/tasks，prompt_audio 参考音频，Bearer 可选认证）、GPT-SoVITS（POST /infer_classic，app_key 在 body 不在 header，version `::` 解析 + `custom_refs/` 路径补全）、VoxCPM（双端点 /v1/audio/clone | /v1/audio/design，X-API-Key 认证，指令前缀 `(style) text`）、TTS-WebUI（POST /v1/audio/speech，OpenAI 兼容协议）。所有合成函数严格对照 Siren-Voice 参考项目 API 模式实现。

- **复刻功能**：IndexTTS（POST /api/v1/upload 上传 → 返回音色名复用）、VoxCPM（POST /v1/audio/upload 上传 → 返回参考路径复用）、GPT-SoVITS（内联复刻——验证 refAudioPath 存在即返回，每次合成自动带参考音频）、TTS-WebUI（不注册 clone_voice——OpenAI speech 协议无克隆端点）。

- **动态注册扩展**：`syncToolRegistration` speak 注册条件扩展至全部 7 供应商；clone_voice 注册条件扩展至 mimo+minimax+doubao+indextts+gptsovits+voxcpm（clone 模式限定），不含 tts-webui。切换供应商时 voiceSig 含 provider 自动重注册；关闭语音模块开关自动注销全部语音工具。

- **voiceConfig 新增 6 字段**：gptModel、sovitsModel、refAudioPath、refText、promptLang、textLang（同步更新 defaultVoiceConfig + normalizeVoiceConfig + maskedVoice 三处，否则字段在保存/往返时丢失）。

- **model 门控修复**：isVoiceConfigValid 要求 model 非空，但 indextts/voxcpm 无 model 概念——changeVoiceProvider 为 indextts/voxcpm 设 placeholder model='default'。

- **面板更新**：移除 voiceStatusNoSynth 阻断（所有 7 供应商均已接入合成）；gptsovits 新增 4 个配置字段（gptModel/sovitsModel/refAudioPath/refText）+ i18n（中英文）；changeVoiceProvider 新增 model 重置。

- **路由新增**：POST /omni/indextts/clone、POST /omni/voxcpm/clone（面板上传参考音频，复用 doIndexTtsClone/doVoxCpmClone）。gptsovits 语音拉取走现有 fallback（返回空 + note）。

- **验证**：单测 240 全通过（21 个新增测试覆盖 4 个合成函数 + 2 个克隆函数 + 工具定义描述 + 版本解析 + 路径补全 + 双端点路由 + X-API-Key 认证 + app_key 在 body + FormData 上传）。

## v2.9.15 — ComfyUI 面板清理（移除历史导入）+ 模型计数修复 + 映射滚动修复

- **移除「从历史导入」按钮**：导入本质是 JSON 文件，统一走「导入工作流」文件通道。删除 WorkflowHistoryModal 组件、`POST /omni/comfy/history` 路由、5 个历史 state（histOpen/histItems/histLoading/histError/histBusyId）、3 个函数（openHistory/refreshHistory/pickHistory）、2 个 handler（fetchComfyHistory/importComfyHistory）、12 个 zh + 12 个 en DICTS key、9 条 CSS 类、2 个 props（onFetchHistory/onImportHistory）。新增 `comfyWfHelpClose` key 替代被删的 `comfyWfHistoryClose`。

- **更新教程「?」文案**：移除历史导入引用，改为强调 ComfyUI Save (API Format) → 「导入工作流」文件路径 + 三方节点兼容说明。映射说明保持不变。

- **修复「获取可用模型」计数**：ComfyUI 返回 checkpoints + unet + vae + clip 四类列表，旧代码只计 checkpoints（`igModelCount[1](fetchedModels.length)`）——使用 UNETLoader 的工作流 checkpoints=0 但 unets>0，toast 显示"可用模型 0 个"但下拉有模型。现改为 `totalCount = checkpoints + unets + vae + clip`，toast 和状态行显示总数。

- **修复映射列表溢出**：`.omni-comfy-wf-mapping-body` 无 max-height/overflow，添加多行映射后「添加映射」按钮被推出可视区。新增 `.omni-comfy-wf-mapping-rows`（max-height:200px + overflow-y:auto）包裹映射行，按钮在容器外始终可见。

- **三方节点工作流无需适配**：Job(1).json（API 格式，含 ImpactWildcardProcessor 自定义正/负编码器）经「导入工作流」成功导入并生成图片——`prepareComfyWorkflow` 直接处理 API 格式（仅过滤 class_type 节点），不经 `comfyUiToApi`，三方节点完整保留。E2E 测试验证：checkpoints=0/unets=1/vae=3/clip=4 → total=8（旧代码显示 0），PNG 生成成功。

- **验证**：单测 219 全通过；E2E（`tests/e2e_v2915_comfy_fixes.py`）1 例通过（导入 Job(1).json + AI 对话生图 + PNG 签名验证）。

## v2.9.14 — ComfyUI 执行历史导入（零导出）+ 自定义节点映射增强

- **「从历史导入」按钮**（导入工作流右侧）：新增 `POST /omni/comfy/history` 路由代理 ComfyUI `/history`（list：队列号/status/节点数/prompt 摘要，新→旧排序；get：取回**前端已转好的 API 格式图**——用户浏览器 Queue 后服务端必然存有），最小注入后重发。**彻底解决三方自定义节点工作流**：API 图由用户前端序列化、且在同一台服务器执行过（class\_type 必然存在），插件只认识注入点，不认识任何三方节点。

- **映射检测全面降级**：`detectComfyMapping` 不再 throw，返回 `missing[]`（未识别角色随 mapping 持久化）；新增泛化识别——任意带 positive/negative 数组输入的节点=采样器（覆盖 Efficiency/自定义采样器）、无采样器时 TextEncode 节点回退正/负、任意数值 width/height 节点=Latent。**永远能导入、永远能跑**（未识别角色生成时保留工作流原值）。

- **映射配置项可增/删 + 字段名覆盖**：8 角色逐行显示（节点号 + **可选字段名**，如自定义编码节点映射到 `prompt` 字段而非 `text`），✕ 删除行、「添加映射」追加空行；`applyPatch comfyWfUpdateMapping` 支持 `string | {node,field}`，空节点保留空行（仅 null 删除）、新增 `comfyWfDeleteMapping`。

- **"?" 教程浮窗**：工作流列表标题旁帮助按钮弹覆盖层（不占面板空间），内置两条路径教程（历史导入推荐路径 / 手动 Save (API Format) 导出路径）+ 映射说明。

- **注入守卫修复**：latent 的 width/height/batch\_size 仅写节点已有的键（自定义 Latent 缺 batch\_size 不再 400）；采样器 seed 字段自适应（KSamplerAdvanced 用 `noise_seed`）；单字段角色默认字段缺失时跳过（保留原值）、用户显式字段覆盖优先。

- **prepared 导入通道**：`/omni/config` 的 `comfyWfImport.prepared:true` 跳过本地转换（只校验 JSON 合法性），历史导入走单一写路径（applyPatch→storeConfig→syncToolRegistration）。

- **验证**：单测 219 全通过（新增 comfy-history.test.js 6 例、comfy-mapping +9 例含 applyPatch 4 例）；E2E 需本机 ComfyUI（见 plan doc 验证步骤）。

## v2.9.13 — 豆包双区独立 V1/V3 鉴权 + 自定义音色自动 ICL

- **V1 TTS 合成鉴权头修正**：合成按官方旧版控制台文档用 `X-Api-App-Id`+`X-Api-Access-Key`+`X-Api-Resource-Id`+`X-Api-Request-Id`（不再用 `Authorization: Bearer`——那是 mega\_tts 克隆专用）。V3：`X-Api-Key` 优先，无 KEY 回退 App-Key/Access-Key。

- **上（生成）/下（复刻）两区独立协议+凭据**：上方 doubao V1 显示 App ID+Access Token 行、V3 显示 KEY 行；复刻区每个预设自带「API 协议」选择器与对应凭据行（V1=App ID+Token / V3=KEY），预设新增 `apiKey` 字段；两区可配不同凭据。

- **自定义音色自动 ICL**：`resolveDoubaoClonePreset(speaker, cfg)`（已导出）—预设精确匹配或 `S_` 前缀活动预设兜底；`speak` 命中预设时用预设的 cloneModel（seed-icl-2.0）+预设协议/凭据合成（内置 s 音色仍用上方 seed-tts-2.0）。

- **预设为唯一凭据源**：`speak`/`clone_voice`/`/omni/doubao/clone` 均不复用上方 vc 的 appId/accessKey/apiKey，防止 V3 预设泄漏上方遗留 V1 凭据发错鉴权头；克隆 apiVersion 预设优先。

- **`isVoiceConfigValid`** **doubao**：V1 要求上方 appId+accessKey，V3 要求 apiKey（与协议一致）。

- **验证（真凭据浏览器 E2E + 后端复核）**：V1 克隆 S\_R4WKW0yd2 status=2 ✅；V1 生成内置语音 ✅（voice\_mthe7z86.mp3）；V1 生成自定义音色自动 seed-icl-2.0 ✅（voice\_mthe8uoa.mp3）；V3 生成内置 ✅（voice\_mtheibdx.mp3）；V3 生成自定义 S\_vx6CUo342 → seed-icl-2.0 ✅（voice\_mthewz1s.mp3，工具卡显示模型 seed-icl-2.0）。全套测试 205 通过。

- 排坑：同名 speaker 残留预设会抢先命中 find → `resolveDoubaoClonePreset` 匹配第一个即返回；V3 预设混入 V1 遗留凭据会发错头 → 预设唯一凭据源。

## v2.9.10 — doDoubaoClone V1 API 重写 + 6 项 UI 改动

- **`doDoubaoClone`** **重写为 V1 API（旧版控制台）**：端点 `POST /api/v1/mega_tts/audio/upload` + 轮询 `/api/v1/mega_tts/status`。Auth `Authorization: Bearer; <accessToken>` + `Resource-Id` 头。Body `{appid, speaker_id, audios:[{audio_bytes, audio_format}], source:2, model_type, language}`。Response `BaseResp.StatusCode===0`。**音频时长 ≥5s 否则报 1307 PromptAudioDurationTooShort**。

- **`doubaoClonePresets`** **加** **`cloneModel`** **字段**：每预设存独立复刻模型（`seed-icl-2.0`/`seed-icl-1.0`）。`doubaoClonePresetPatch` 支持更新 `cloneModel`。`/omni/doubao/clone` 路由和 `clone_voice` 工具传递 `dcp.cloneModel` 给 `doDoubaoClone`。

- **6 项 UI 改动**：①移除"仅显示 TTS 模型"开关；②TTS 模型下拉仅 `seed-tts-2.0`（ICL 移到复刻模型选择器）；③预置音色下拉显示复刻预设名（"默认（自定义）"）；④Access Key → Access Token 标签；⑤复刻模型选择器（ICL 模型下拉，存入 preset.cloneModel）；⑥行小标题（复刻模型/参考语音/speaker\_id）。

- **验证**：豆包克隆 V1 API ✅ SUCCESS（status=2, 10.2s, speaker\_id=S\_rJ9MW0yd2, audio=vo\_hutao\_draw\_appear.wav 1786KB）。

## v2.9.9 — doubao 克隆预设管理 + UI

- **`doubaoClonePresets`** **配置**：`{id, name, speakerId, refAudioPath}`，共享跨语音配置预设。applyPatch 支持 5 种操作（switch/add/delete/rename/patch）。

- **`DoubaoCloneSection`** **面板组件**：预设栏（名称输入+下拉+添加+删除）+ 路径输入 + 文件选择 + speaker\_id + 克隆按钮。

- **`/omni/doubao/clone`** **路由**使用当前预设的 speakerId/refAudioPath 作为默认值。

- **`clone_voice`** **工具 doubao 分支**使用预设的 appId/accessKey/speakerId，AI 可覆盖 `app_id`/`access_key`/`voice_sample_path`。

- **`X-Api-Request-Id`** **头**加到 doDoubaoClone（V3 API 需要，V1 不需要）。**`voiceStatusNoSynth`** **检查加 doubao**。

## v2.9.8 — 豆包声音复刻（TTS 合成 + 克隆 API + 面板 UI）

- **`runDoubaoTts(vc, args, exec)`**：`POST /api/v3/tts/unidirectional`，chunked JSON 响应解析（逐行 JSON.parse → base64 拼接 → mp3 buffer → 落 `<cwd>/.omni-workstation/artifacts/voice_<ts>.mp3`）。auth 双模式：legacy（`X-Api-App-Key`+`X-Api-Access-Key`）或新版（`X-Api-Key`）。model = `X-Api-Resource-Id`（`seed-tts-2.0` 预置 / `seed-icl-2.0` 复刻 2.0 / `seed-icl-1.0` 复刻 1.0）。

- **`doDoubaoClone(vc, refPath, speakerId, text)`**：`POST /api/v3/tts/voice_clone`，base64 音频入 JSON body（非 multipart）。后付费自定义 speaker\_id（`speaker_id='custom_speaker_id'`，`custom_speaker_id` = 用户定义，无需预购槽位）。训练异步：轮询 `POST /api/v3/tts/get_voice` 直到 status=2(Success)/4(Active)，最多 120s 3s 间隔。

- **`POST /omni/doubao/clone`** **路由**：面板入口，接受 `ref_audio_path` 或 `base64+mime`+`voice_id` → `doDoubaoClone` → 返回 `{ok, speaker_id, status, demo_audio}`。

- **speak/clone\_voice 工具加 doubao 分支**：`speak` execute 路由加 `vc.provider === 'doubao' ? runDoubaoTts`；`clone_voice` execute 加 doubao 分支（调 `doDoubaoClone` → 返回 speaker\_id）；`syncToolRegistration` 扩展到 mimo+minimax+doubao 三供应商注册。

- **`isVoiceConfigValid`** **doubao 鉴权**：接受 `appId+accessKey`（legacy）或 `apiKey`（新版 X-Api-Key），二选一即可。

- **`DoubaoCloneSection`** **面板组件**（client.js）：文件选择（audio/\*）→ base64 → speaker\_id 输入 → 克隆按钮 → `POST /omni/doubao/clone` → 成功 `patchVoice('voiceId', speaker_id)` + toast。仅在 `provider==='doubao'` 时渲染。

- **doubao 模型下拉**：已含 `seed-tts-2.0`/`seed-icl-2.0`/`seed-icl-1.0`（合成 + 复刻 2.0 + 复刻 1.0）。

- **测试**：新增 5 例（clone\_voice doubao description、speak doubao 无 voice\_sample\_path、isVoiceConfigValid doubao auth 3 例），全套 **44** 例通过。

- 验证：`node --check` + `node --test` 全通过；E2E 浏览器验证待进行。

## v2.9.7 — 统一 clone\_voice（clone-only）+ 语音面板修复

- **统一** **`clone_voice`**（clone-only，不合成）：mimo+minimax 均注册，替代旧 mimo clone+synthesize（一步克隆+合成）和旧 `minimax_clone_voice`（一步克隆+合成）。AI 克隆→拿 voice\_id（minimax 持久化）或 voice\_sample\_path（mimo 内联）→ 后续 `speak` 传 `voice`/`voice_sample_path` 复用，不写 config 防冲突。

- **`speak`** **工具更新**：加 `voice_sample_path` 参数（mimo-only，execute 覆写 model→`mimo-v2.5-tts-voiceclone`，`runMimoTts` line 2721 已处理 base64 inline）；description 改为 provider-aware（minimax 提示 voice\_id，mimo 提示 voice\_sample\_path）。

- **`syncToolRegistration`**：`cloneDisposer` 扩展到 mimo+minimax；`minimaxCloneDisposer` 移除（二 disposer）；旧 `buildMinimaxCloneVoiceToolDef` 删除。

- **`/omni/key`** **路由加 voice 分支**：`POST /omni/key {voice:true}` 返回 `voiceConfig.apiKey`，修复语音面板 key 眼睛按钮不显示问题（旧版无 voice 分支 → 404 card not found → `.catch` 吞掉 → key 永不显示）。

- **provider 切换重置 voiceId**：`applyPatch` provider 变更时自动重置——mimo→`mimo_default`、doubao→`zh_female_vv_uranus_bigtts`、其余→空，**minimax 除外**（保留克隆 voice\_id，防 `runMinimaxTts` 抛错）；客户端 `changeVoiceProvider` 同步更新本地 draft。

- **豆包 10 内置音色**：`DOUBAO_PRESET_VOICES`（client.js 常量，来自 `文档/豆包.txt`），默认 Vivi 2.0；面板 `Field`→`SelectField` 下拉（含 stale-value 兜底——自定义 voiceId 追加为额外选项）；`fetchVoiceModels` doubao 分支填充 `voiceVoiceList`。

- **导出**：`buildCloneVoiceToolDef`/`buildSpeakToolDef` 导出供测试直接调用（参照 `buildVideoToolDef` 模式）。

- **测试**：新增 8 例（clone\_voice 工具定义、speak provider-aware 参数、applyPatch voiceId 重置 5 例 + preset 同步），全套 **197** 例通过。

- 验证：`node --check` + `node --test` 全通过；E2E 手动验证待用户启动 `dsh web` 后进行。

## v2.9.6 — minimax 克隆音色区：音色库下拉菜单 + 选择/删除（对齐 mimo RefAudioRow 交互）

- **「选择参考音频」→「选择」**：上传按钮文案缩短为「选择」（`voiceClonePickRef`），完整提示移到 `voiceClonePickRefTitle`（按钮 title）。

- **输入框内右侧指示键**：voice\_id 输入框右侧新增 dropdown 按钮（`.omni-preset-dd-btn`，I\_EXPAND/I\_COLLAPSE 图标），点击展开**共享音色库菜单**（`voice-library` 列表，菜单项为库内音频名，active 高亮当前选中）。从菜单直接选择音频 → `refFile` 变 `{path,name}` 模式，克隆时走 `ref_audio_path` 直传（**无需重新上传**）。

- **「克隆」右侧新增垃圾桶删除键**：库条目（path 模式）→ 确认弹窗（复用 voiceRefAudioDelete\* 文案）→ `voice-library delete` 删库 + 刷新 + 清空选择；base64 本地回退 → 直接清空。

- **上传即入库**：点「选择」选文件后，base64 写入共享 `voice-library`（name=文件名去扩展名，服务端 dedup），成功后 refFile=库条目 path 模式 + 输入框自动填文件名（去后缀）+ toast「参考音频已导入」+ 刷新库；入库失败回退 base64 模式（仍可克隆）。

- **`onMinimaxClone`** **扩展**：接受 `{ref_audio_path, voice_id}`（库条目）或 `{base64, mime, voice_id}`（回退）。

- **布局**：`MinimaxCloneSection` 容器改为 `omni-preset-bar omni-ref-audio-bar omni-minimax-clone-bar`，输入组复用 `.omni-preset-input-wrap`（相对定位 + padding-right 留指示键空间 + `.omni-preset-menu` 下拉），outside-click 关闭复用父级 `.omni-preset-bar` 逻辑。

- **新 i18n**（zh/en）：`voiceClonePickRefTitle`、`voiceCloneLibMenu`（"音色库"）、`voiceCloneLibEmpty`。

- 验证：浏览器自动化（agent-browser）设置→全模态→语音→MiniMax——快照确认「选择」+ 输入框指示键 + 「克隆」+ 垃圾桶四控件同行；点指示键展开菜单显示空态文案「音色库为空，点击「选择」上传音频」；上传 `vo_BZLQ001_4_hutao_03.wav` 后输入框显示 `vo_BZLQ001_4_hutao_03`、克隆/删除按钮启用。189 单测通过。（注：本轮 E2E 运行环境的沙箱限制写入 `~/.dsh/.../omni-vision.json`（storeConfig EPERM），voice-library 入库在正常用户环境（无沙箱）下生效；dsh web 需由用户正常启动以完成全链路验证。）

## v2.9.5 — minimax 克隆音色区 UI 修复（文件名校入输入框 + 三控件同行）

- **上传按钮不再被文件名替换**：此前上传音频后，按钮文本会变为音频文件名（`vo_xxx.wav`），按钮视觉"撑宽"且与输入框错位。现文件名（去扩展名）自动填入 voice\_id 输入框作为建议值（用户可继续编辑），按钮文案恒定「选择参考音频」；输入框 `title` 保留完整文件名便于查看，有文件时隐藏 placeholder。

- **三控件同一基线**：`MinimaxCloneSection` 内部容器由 `omni-model-wrap`（block，input 与按钮上下堆叠）改为 `omni-model-wrap omni-voice-upload omni-minimax-clone-bar`，复用 indextts/voxcpm 的 flex 横排规则——voice\_id 输入框（`flex:1`）+「选择参考音频」按钮 + 右侧「克隆」按钮同一行垂直居中。

- **CSS**：`.omni-voice-upload` 增加 `align-items:center`；新增 `.omni-voice-upload .omni-input { flex:1; min-width:0 }`；`.omni-voice-upload .omni-btn` 移 `align-self:center`（由父容器统一居中）；新增 `.omni-minimax-clone-bar .omni-btn { align-self:center }`。

- 验证：浏览器自动化（agent-browser）打开设置→全模态→语音→MiniMax，上传 `vo_BZLQ001_4_hutao_03.wav`——快照确认输入框 value=`vo_BZLQ001_4_hutao_03`、按钮文本不变、三控件同组；截图视觉确认三控件同一行居中；189 单测通过。

## v2.9.4 — provider-gated 注册收窄（隐藏无效专用工具）

- **严格按当前供应商注册**（`syncToolRegistration`）：`speak` 仅 mimo/minimax；`clone_voice`（mimo 专用）仅 mimo；`minimax_clone_voice` 仅 minimax。doubao/indextts/voxcpm/gptsovits/tts-webui 下**不注册任何语音工具**（合成未接入，防 AI 调到错端点）。

- v2.9.3 旧版仅 minimax↔mimo 二分，doubao 等仍误注册 mimo `clone_voice`+`speak`（会打 MiMo 端点必坏）；v2.9.4 收窄为严格 provider 三元。

- 面板状态新增 `voiceStatusNoSynth`（"该供应商合成未接入，仅 mimo/minimax 可用"），非 mimo/minimax 供应商显示此状态（而非误导性"已启用"）。

- 验证：e2e 切换供应商读状态——minimax→"已启用"、doubao→"未接入"、mimo→"已启用"；189 单测通过。

## v2.9.3 — MiniMax 音色克隆（AI 工具 + 面板）

- **新增 MiniMax 语音分支**：`speak` 工具按 `voiceConfig.provider` 路由——mimo→`runMimoTts`，minimax→`runMinimaxTts`（`POST {base}/v1/t2a_v2`，`audio_setting.format:'mp3'` 固定，响应 `data.audio` 为 hex，hex→mp3 落 `<cwd>/.omni-workstation/artifacts/voice_<ts>.mp3`，`sessionCwd` 空则抛错**不回退** `process.cwd()`，镜像 `generate_video`）

- **新增** **`POST /omni/minimax/clone`** **路由**（面板 + AI 工具共用）：clone-only，支持 `ref_audio_path`（服务端路径直传）或 `base64+mime`（面板文件输入，服务端落 `<configDir>/voice-library/` 后克隆）；前置校验 `provider==='minimax'` + `isVoiceConfigValid`；返回 `{ok, voice_id, file_id, demo_audio}`

- **新增** **`minimax_clone_voice`** **AI 工具**（`buildMinimaxCloneVoiceToolDef`）：一次调用完成「上传参考音频→克隆→合成文本」，参 `text`(必填)/`voice_sample_path`(必填)/`voice_id`(可选, 缺省 `hutao_<ts>`)/`style`(可选)；minimax 下**替代** mimo `clone_voice`（后者硬编码 MiMo endpoint 在 minimax 上必坏）

- **`syncToolRegistration`** **provider-gated 注册**：`voiceSig` 加入 `provider`，minimax↔mimo 切换即重注册；`else` 分支独立清理 `minimaxCloneDisposer`（与 `voiceDisposer`/`cloneDisposer` 三 disposer 各自独立）

- **新增面板** **`MinimaxCloneSection`**（client.js）：仅 `provider==='minimax'` 时渲染——隐藏文件输入（audio/\*）→base64 + voice\_id 输入 + 克隆按钮 → POST `/omni/minimax/clone` → 成功则 `patchVoice('voiceId')` 自动选中 + toast；en/zh 6 条 i18n keys

- **helper 函数**：`minimaxBase(region)`（cn→`https://api.minimaxi.com`，global→`https://api.minimax.io`）+ `doMinimaxClone`（两步：multipart `/v1/files/upload` purpose=voice\_clone→`file_id` → `/v1/voice_clone` JSON）；**关键**：`httpJson` 只 JSON.stringify body，multipart 必须用原生 `fetch`+`FormData`+`new Blob([buf])`

- **新增单测**：`tests/voice.test.js` +3 例（`runMinimaxTts` 请求体快照 / `doMinimaxClone` 两步）；全套 **189** 例通过

- **验证**：直接路由 `POST /omni/minimax/clone`（`vo_hutao_draw_appear.wav` 19.1s，`voice_id=hutao_e2e`）→ `{ok:true, voice_id, file_id, demo_audio}` ✓；t2a\_v2 直连合成用克隆出的 voice\_id → 64500 字节 mp3 ✓；bailian-LLM agent e2e FAILED（`"本轮运行失败 Connection error"`——bailian 端点环境不可达，非代码问题）

- **关键坑**：voice key 写入走 `POST /omni/config {voiceConfig:{field:'apiKey',value:'…'}}`（applyPatch 写回），**勿用** `/omni/key {voice:true}`（该路由只读且无 voice 分支）

- **约束**：MiMo `runMimoTts`/`buildCloneVoiceToolDef` 源码未改（仅注册门控）；非 mimo/minimax 合成（doubao/indextts/voxcpm/gptsovits）留待后续；`VOICE_PROVIDERS` 端点未改；minimax key 不提交

- 详见 [docs/plan/v2.9.3-minimax-clone.md](../plan/v2.9.3-minimax-clone.md)

## v2.8.6 — dashscope-video 协议修正（百炼 wan2.7-i2v 真正跑通）

- **关键 bug 修复**：原 dashscope-video 实现有两个致命问题，导致百炼 wan2.7-i2v 始终无法调用：

  1. `dashscopeVideoBase` 把 `ws-*.maas.aliyuncs.com` workspace 域名**静默改写为** `dashscope.aliyuncs.com/api/v1`（公网域名，拒绝 workspace 级 key，表现为"非法 URL / url error"）。现已移除该改写，仅做 `/api/v1` 后缀归一，保留原 workspace 域名。
  2. 提交路径 `/services/aigc/video-generation/generation` 应为 `/video-synthesis`；请求体 `input.img_url` 应为 `input.media=[{type:"first_frame",url}]`（公网 URL 或 `data:{mime};base64,…`），并补 `parameters`（resolution / duration / prompt\_extend / watermark）。依据官方文档 `百炼wan2.7-i2v图生视频技术实现.md` 修正。

- 同步更新单测：提交路径改为 `video-synthesis`；`img_url` 断言改为 `media[0].url`；"ws 改写"测试改为断言**保留原 workspace 域名**；全套 155 例通过。

- 验证：浏览器自动化 E2E 经百炼（dashscope-video）跑通 i2v —— 参考图 `img_mt65jeyo_0.png` 成功生成火车飞向太空视频 `video_mt7brktj.mp4`（4.8MB），确认 URL 修正 + 请求体修正 + i2v Base64 修正三者共同生效，无 url error。

- 注：上一条 v2.8.5 的 dashscope-video 描述（img\_url）为误诊断下的实现，以本次修正为准。

## v2.8.5 — 视频供应商分组合并 + i2v Base64 格式修复

- **视频面板供应商分组合并**：下拉由「通用 / 内置供应商·海外 / 内置供应商·国内」三组合并为「通用 / 内置供应商」两组（新增 i18n key `videoGroupBuiltin`，保留旧 key 向后兼容）

- **i2v Base64 格式修复（dashscope-video）**：原 `input.img_url` 对本地图片发裸 Base64（DashScope 报 `InvalidParameter: url error`）；改为 `data:{mime};base64,…`（`runVideoGeneration` 读取本地文件时通过 `sniffMediaType` + `mimeFor` 携带 mime）

- **i2v 实际 mime（openai-videos / volc / minimax）**：`imageDataUrl` 由硬编码 `image/png` 改为按实际 mime 生成 `data:{mime};base64,…`

- **Kling 不变**：仍发裸 Base64（无前缀），符合其协议要求

- 新增 4 例 i2v 单测（dashscope data URL + mime / url 透传 / kling 裸 Base64 / openai-videos 实际 mime），更新 dashscope `img_url` 断言；全套 155 例通过

- 验证：浏览器自动化 E2E 经 `agnes-cn`（openai-videos）供应商跑通 i2v —— 参考图 `img_mt65jeyo_0.png` 成功生成火车飞向太空视频并落盘（注：百炼/DashScope 通道当前 Key 无 wan 视频权限，无法在此环境实测 `dashscope-video` 路径，该路径仅由单测覆盖）

## v2.8.4 — qwen-token-plan 供应商改走百炼（DashScope）通道

- **问题**：v2.8.3 新增的 `qwen-token-plan` / `qwen-token-plan-cn` 供应商（视频 + 生图）误用 Token Plan OpenAI 兼容网关（`token-plan.*.maas.aliyuncs.com/compatible-mode/v1`），而非百炼（DashScope）通道。参考官方文档 [配置 API Key](https://platform.qianwenai.com/docs/api-reference/preparation/export-api-key-env)：Qwen 平台即百炼，API Key = `DASHSCOPE_API_KEY`，Base URL = `https://dashscope.aliyuncs.com`

- **视频修复**：`VIDEO_PROVIDERS` / `VIDEO_PROVIDERS_UI` 中 `qwen-token-plan` / `qwen-token-plan-cn` 协议由 `openai-videos` 改为 `dashscope-video`（原生异步任务），端点改为 `https://dashscope.aliyuncs.com`，`fixedUrl` 改为 `false`（支持 workspace 专属域名，同 `dashscope` 供应商）；applyPatch 端点预填条件泛化为所有 `fixedUrl:false` 供应商

- **生图/VLM 修复**：`PROVIDERS` / `PROVIDERS_UI` 中 `qwen-token-plan` / `qwen-token-plan-cn` 端点由 `token-plan.*.maas.aliyuncs.com/compatible-mode/v1` 改为 `https://dashscope.aliyuncs.com/compatible-mode/v1`（DashScope OpenAI 兼容通道）

- 新增 applyPatch 端点预填单测；更新 qwen 视频请求体单测（`dashscope-video` 协议 + DashScope 端点）；全套 151 例通过

## v2.8.3 — 视频协议改名 + 生图/视频新增通义千问 (Qwen) Token Plan 供应商

- **视频协议显示名修正**：`openai-videos` 协议在设置面板的显示名由「openai-videos（Sora 兼容中转站 / Agnes）」改为「openai-videos（openai兼容）」（en: "openai-videos (OpenAI-compatible)"），更准确反映其 OpenAI 兼容本质

- **生图供应商新增 Qwen**：在 `IMGGEN_PROVIDER_IDS_UI` 过滤中加入 `qwen-token-plan` / `qwen-token-plan-cn`（复用 VLM 面板既有 Token Plan 端点，OpenAI 兼容网关；生图走 `openai-images` 协议，选中即锁定协议/端点）

- **视频供应商新增 Qwen**：`VIDEO_PROVIDERS` / `VIDEO_PROVIDERS_UI` 增加 `qwen-token-plan`（海外 `token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1`）与 `qwen-token-plan-cn`（国内 `token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`），协议锁定 `openai-videos`（Sora 风格，POST {base}/videos），端点/协议固定，仅填 API Key + 模型；下拉分组（海外 / 国内）

- 配置参考 VLM 面板 qwen-token-plan 供应商与官方文档（DASHSCOPE\_API\_KEY + DashScope base url）；新增 qwen 视频归一化/校验/请求体单测；全套 150 例通过

- 详见 [docs/plan/v2.8-video.md](../plan/v2.8-video.md)

## v2.8.2 — VLM 卡片菜单收纳修复 + 视频面板交互/筛选/布局修复

- **修复 VLM 卡片菜单触发收纳**：ApiCard 的 '...' 菜单项（置顶/沉底/删除）补 `e.stopPropagation()`——此前点击菜单项冒泡到卡片头 `toggleCollapse` 导致卡片意外收纳；现点击菜单项后卡片收纳/展开状态保持不变

- **视频面板外点关闭**：模型下拉/供应商下拉纳入主外点关闭 effect（此前漏了 `videoOpenDd/videoOpenProv`，点空白不关）；VideoPanel 补齐 reset 菜单与预设下拉的外点关闭（镜像生图面板）

- **文案**：「仅显示生视频模型」→「仅显示视频模型」，hint 说明自动排除 t2i/生图模型

- **筛选关键词修正**：内联正则抽成纯函数 `filterVideoModelIds()`（export + 单测）——先排除 `t2i|wanx|image|img|seedream|dall|flux|cogview` 生图系，再保留 `t2v|i2v|video|sora|wan|kling|hailuo|seedance|cogvideo|veo|vidu`；修复裸 `wan` 放过 wan2.2-t2i/wanx 系生图模型的坑

- **移除分辨率 UI + 参数行合并**：删除设置面板「分辨率」字段（分辨率由 AI 经 generate\_video `resolution` 参数自行决定；后端 cfg.resolution 归一化保留供 volc/minimax 协议缺省）；轮询间隔 (s)｜重试次数｜默认时长 (s)｜画幅 合并为一行 4 字段水平对齐

- **面板参数 = 初始默认，用户提示词优先**：`buildVideoToolDef(vc)` 动态注入面板初始默认（时长/画幅/重试）到工具描述并声明「用户明确要求时以用户要求为最高优先级」；新增 `resolution` 工具参数；注册处按 videoSig 变更重注册（seconds/aspectRatio/retryCount 变化时刷新描述）

- **wan2.7-i2v 排查结论（上游问题）**：关闭筛选拉全量，dashscope compatible-mode 返回 100 模型，**无 wan2.7-i2v 且无任何 i2v/t2v 视频模型**（仅 wan2.7-image-pro/wan2.7-image 生图系）——该模型未在上游 /v1/models 上架，非插件 bug

- 新增 3 例单测（filterVideoModelIds / args 覆盖 / 工具描述注入）；全套 149 例通过；截图 `截图/v2_8x_*.jpg`

- 详见 [docs/plan/v2.8-video.md](../plan/v2.8-video.md) 与 [docs/decisions.md](../../../docs/decisions.md)

## v2.8.1 — 模型下拉交互统一 + 视频面板 UI 对齐生图 + 视频预设

- **模型选择下拉统一（VLM / 生图 / 视频）**：模型输入框右侧新增/常驻「▾」指示图标按钮（点击开合下拉；列表未拉取时自动触发「获取可用模型」）；点击「获取可用模型」拉取成功即自动弹出下拉列表（三面板同款交互）

- **视频面板 UI 重排对齐生图（规范）**：删除长说明段落；新增预设管理行（预设名输入 + ▾ 菜单 + ＋新增 + 垃圾桶删除）+ 分隔线；布局统一为「供应商｜超时 → 内置端点 → API Key 整行（眼睛内嵌）→ 模型整行（输入框 + ▾ + 获取按钮同行）→ 过滤开关独占行 → 轮询间隔｜重试次数 → 默认时长｜（留空）→ 画幅｜分辨率」；async-task 字段改双列；底部状态行改多段「·」分隔（生视频有效配置 · 工具已启用/隐藏 · 可用模型 N 个）

- **视频真预设功能**：host 半 `videoPresets` + `activeVideoPreset`（normalize/mask/applyPatch：videoPresetSwitch/Add/Delete/Rename，videoConfig patch 同步到 active preset）；client 预设行 + handlers，与生图 imggenPresets 对齐

- **生图下拉健壮性**：模型下拉列表内容由 `modelOpts`（comfy 分支）回退到 `modelList`，避免残留 unet mapping 导致下拉无法渲染

- 新增视频预设单测 3 例（默认预设/同步/patch 管理）；全套 146 例通过

- 详见 [docs/plan/v2.8-video.md](../plan/v2.8-video.md)

## v2.8.0 — 视频生成面板 + generate\_video 工具（全模态扩展）

- **新增设置页「视频」tab**（替换占位）：供应商下拉分组（通用-自定义 / 海外-Agnes AI、Agnes AI CN / 国内-阿里云百炼、可灵、火山引擎、MiniMax 海螺）、协议下拉（内置供应商锁定）、endpoint（fixed 只读 / dashscope 可编辑）、API Key（password+眼睛）、模型（自由输入+获取可用模型）、超时/轮询间隔/重试、默认时长/画幅/分辨率、视频模型过滤开关、async-task 专属字段组、重置、状态行（zh/en i18n 全量）

- **新增** **`generate_video`** **工具**（t2v + i2v 双能力）：`prompt` 必填 + `image`（首帧图，本地路径或公网 URL）+ `seconds`/`aspect_ratio`/`output_dir`；异步任务 submit → poll → 下载 mp4 → 写入工作区 `video_<ts>.mp4`（复用 sessionCwd，不回退 process.cwd()）

- **6 协议适配**：`openai-videos`（Sora 兼容中转站 / Agnes V2.0，Agnes 完成时经 `/agnesapi?video_id=` 解析 cos 下载地址，实测）、`dashscope-video`（百炼 wan，workspace host 重写为标准域名）、`kling-video`（AccessKey|SecretKey JWT HS256，Node crypto 零依赖）、`volc-video`（方舟 content tasks，图片 base64 data URL）、`minimax-video`（两步取片 /v1/files/retrieve）、`async-task`（自配提交/轮询路径与字段，{id} 占位）

- **门控**：`videoEnabled !== true` 或配置无效时 **generate\_video 完全不注册**（tool schema 不注入 → 0 token），复用 imggen 模式；`/omni/config` 返回 `videoVisible`；`/omni/models` 支持 `{video:true}`（按 video/t2v/i2v/wan/kling 等过滤）；`/omni/key` 支持 `{video:true}`

- **配置模型**：`videoConfig{provider,protocol,endpoint,apiKey,model,timeoutMs:600000,pollIntervalMs:5000,retryCount:1,filterVideoModels,seconds:5,aspectRatio:'16:9',resolution:'720p',submitPath,pollPath,taskIdField,statusField,resultField,doneStatus}` + `videoEnabled`（默认 false）

- **单测**：新增 `tests/video-config.test.js` 33 例（normalize/mask/validity/applyPatch/门控/6 协议请求体快照/轮询 URL/状态归一化/task id 提取/JWT/num\_frames）

- **E2E 浏览器自动化**（Agnes CN agnes-video-v2.0 + bailian-LLM）：设置面板 UI/供应商分组/真实 key 保存 → 对话驱动 generate\_video → 提交/轮询//agnesapi 解析 → mp4 落盘（ftyp 头验证 1.2MB）→ 门控 OFF/ON 断言

- 详见 [docs/plan/v2.8-video.md](../plan/v2.8-video.md) 与 [docs/decisions.md](../docs/decisions.md)

## v2.7.4 — 镜像路由适配新 harness 的 prepareCall 契约

- **修复**：切换镜像模型发送消息报错 `registration.adapter.prepareCall is not a function`。新版 dsh CLI 的 agent-loop 对每个请求走 `llm.prepareCall → adapter.prepareCall`（旧版不走此路径，重装新版后暴露）

- 三个 twin 工厂（auto-vision / per-provider / mapping）全部补齐 `prepareCall(provider, model, signal)`：尽力向源 adapter 委托能力元数据查询（contextWindow 等），再按 `normalizeModelInfo` 契约重标 provider=镜像路由、id=请求模型、强制 `inputModalities:['text','image']`；返回的 `stream` 复用既有委托逻辑

- 新增 2 个回归测试（prepareCall 元数据形状 + 源 provider/id 不泄漏）

## v2.7.3 — 恢复生图验证提醒开关（toolVisible 门控）

- 恢复「生图后自动验证提醒」完整链路：设置页开关、`globalConfig.verifyReminder` 默认值/normalize/patch handler、generate\_image 输出 schema + ⚠️ render 块、zh/en i18n

- 与 v2.7.2 解耦成果兼容：提醒文本仅在 analyze\_image 实际注册时追加（execute 门控改为 `gc.verifyReminder !== false && toolVisible`，替代旧的 `cfg.vlmEnabled !== false`）——VLM 关闭**或**无有效卡片时不再产生死指令；开关标签标注「需 VLM 开启」

## v2.7.2 — 视觉工具箱与 VLM 开关解耦；移除生图验证提醒

- **视觉工具箱在 VLM 模块关闭时保持可用**（注册本就独立于 `vlmEnabled`；本次修复的是引用链）：

  - 图片 marker（用户上传 / show\_image 会话表面 sanitize）不再硬编码 analyze\_image——按 `toolVisible` 动态指向：VLM 开启时指 analyze\_image，关闭时指视觉工具箱本地工具（zoom/sample\_colors/image\_diff/ocr/detect，ocr/detect 走卡片链不依赖 VLM 开关）

  - VLM 关闭且工具箱开启时，状态行显示「analyze\_image 已停用 · 视觉工具箱仍可用」（新 i18n key `toolOffToolkit` zh/en）

- **移除「生图后自动验证提醒」**（绑定 analyze\_image，VLM 关闭即失效）：删 `globalConfig.verifyReminder` 默认值/normalize/mask、generate\_image 输出 schema 字段 + render ⚠️ 块 + execute 返回字段、patch handler 分支、设置页开关行、zh/en i18n；工具描述去掉「必须立即调用 analyze\_image 验证」；删除过时 smoke\_verify\_reminder.mjs

## v2.7.1 — 设置菜单更名 全模态 + 视觉工具箱默认开启

- 设置导航 zh `多模态` → `全模态`、en `Multimodal` → `Omni Workstation`（含 fallback label）；intro/helpVlmContent 文案对齐全模态工作台

- `visionToolsEnabled` 默认开启（运行时 config 显式置 true；代码默认 `!== false` 不变）

- E2E 脚本路由随更名 `/vlm/*` → `/omni/*`、`text=多模态` 点击 → `text=全模态`

- `.credentials.yaml` 扁平化修复（`{version, refs}` 嵌套 → 顶层 `KEY: value`，匹配加载器契约）

## v2.7 — 插件更名 dsh-her-eyes → dsh-omni-workstation（全模态工作台）

- 包名/目录 `dsh-her-eyes` → `dsh-omni-workstation`；entry id `her-eyes` → `omni-workstation`；locale ns `settings.her-eyes` → `settings.omni-workstation`

- 功能前缀全量统一：路由 `/vlm/*` → `/omni/*`；CSS `vlm-*` → `omni-*`；settings slot `vlm-vision` → `omni-vision`；toolview 插槽 `vlm-view-*` → `omni-view-*`；twin 路由 `*-her-eyes`/`her-eyes-m-*` → `*-omni-workstation`/`omni-workstation-m-*`

- 环境变量：`DSH_HER_EYES_CONFIG_DIR` → `DSH_OMNI_WORKSTATION_CONFIG_DIR`；`HER_EYES_TESSERACT` → `OMNI_WORKSTATION_TESSERACT`

- 工件目录 `.her-eyes/artifacts/` → `.omni-workstation/artifacts/`；配置 `vlm-vision.json` → `omni-vision.json`（git 忽略；真实 API key 不提交）

- **保留不变**（功能语义，非品牌）：配置 schema 键 `vlmEnabled`/`imggenEnabled`/`visionToolsEnabled`；OCR engine 枚举 `vlm`；工具名 `analyze_image` 等 7 个

- 同步脚本更名 `sync-her-eyes-*.ps1` → `sync-omni-workstation-*.ps1`（目标路径随插件名更新）

- 安装副本 `.dsh/profiles/web/*/dsh-her-eyes` → `dsh-omni-workstation`

## v2.6.1 — 会话工作目录解析修复（generate\_image 首调即成功）

- harness **不填充** **`exec.agent.meta.cwd`**（web 会话实测为空）→ 新增 `sessionCwd(exec)` 回退链 `agent.meta.cwd → agent.session.header.cwd → agent.session.cwd`

- `generate_image` / `resolveImage` / dashscope refImage / vision-tools `saveArtifact` / `show_image` 全部改用；不回退 process.cwd()（输出必须落已打开工作区）

- 修复后云端 E2E（bailian-LLM）首次调用无需 output\_dir 即成功，`output-dir-errors=0`

- 详见 [docs/decisions.md](../docs/decisions.md) v2.6.1 条目

## v2.0 (历史) — 视觉工具箱（Vision Toolkit）

- 新增 6 个 AI 可调用视觉工具（`lib/vision-tools.js`，`buildVisionToolDefs(deps)` 工厂，与 analyze\_image 共享 resolveImage/askVlm 回退链）：

  - `zoom_image`：局部裁剪放大落盘 `zoom_*.png`（region 分数/像素两语义）— 纯本地 0 token

  - `sample_colors`：主色调采样（64×64 + 32-bin 量化，可选 region）— 纯本地 0 token

  - `image_diff`：8×8 网格像素对比 + worstRegions(≤5) + 热力图落盘 — 纯本地 0 token

  - `ocr_image`：engine=auto 本地 Tesseract（chi\_sim+eng, psm6, 20s）优先，失败/为空降级 VLM 转写（8000 字符软上限）；engine=local/vlm 显式

  - `detect_elements`：VLM 严格 JSON 编号元素 \[{number,label,box}] 原图像素坐标，>4MP 降采样，解析失败重试一次，box clamp + 2px 循环调色板标注图

  - `show_image`：markdown 内联 + attachment 块 + 客户端 toolview 卡片（首挂载即显示图片；含 sanitize marker 附件 id 提取兜底 + 就绪重试 + 状态复位）

- 配置新增 `visionToolsEnabled`（默认 true，normalize/mask/applyPatch 支持，Settings Module Switches 第三行开关）

- token 优化：工具只返回紧凑 JSON + 工件路径；`agent/pre-step` 处理器两层 tool-result 图片 sanitize —— ① `session.append('tool/result',…,{surfaceOp:{op:'replace'}})` 影子替换会话表面含 image 的 tool/result 事件（拦 `deriveMessages()` 与 compaction）；② 改写当步 claimed 消息里的工具图片块为短文本标记。**注意**：`agent/request` 只返回 provider/model 配置（messages 在其后才注入），第一版放那里的剥离器经 E2E 证明无效（show\_image 后 compaction 报 UNSUPPORTED\_CONTENT）

- client.js 注册 `tool.call.toolview` 卡片（show\_image 预览 + zoom/diff/detect 元数据卡，插槽缺失静默降级）

- `lib/vendor/png.js` 新增 `decodePng`（8-bit 非隔行 color type 0/2/3/4/6，PNG\_UNSUPPORTED 错误码）

- `package.json` files 增加 `lib/vision-tools.js`

- 新增 5 个测试文件（png-decode / vision-helpers / vision-local-tools / vision-ocr / vision-tool-gate），全量 101 测试通过

- 浏览器 E2E（模型 魔搭/deepseek-v4-flash-0731）：5 工具全部调用成功且协同闭环，最终中文总结正常生成，无 UNSUPPORTED\_CONTENT 类错误

- 详见 [docs/plan/v2.0-vision-tools.md](./plan/v2.0-vision-tools.md)

## v1.9 (历史) — Mirror Model Card

- 新增「镜像模型」卡片（兜底模型下方，默认收纳）

- 三个独立模式控制 `/model` 镜像条目：

  - 开关1 `autoVisionEnabled`：auto-vision 单例（v1.8 行为，默认 ON 向后兼容）

  - 开关2 `mirrorAllEnabled`：每 provider 注册 `*-omni-workstation` twin（v1.7 行为，掩盖下方列表）

  - 列表 `mappings`：自定义模型映射（原模型 → 镜像名，默认 `<model>-vision`）

- 新增 `/omni/all-models` 路由：按 provider 分组返回全部模型（供下拉选择）

- 下拉选择框按 provider 分组显示（小字体类别标题）

- 所有配置热更新：UI 改 → syncTwins → 下一轮对话生效

- 22 单元测试覆盖 normalize/mask/patch/syncTwins 三模式

- 详见 [docs/plan/v1.9-mirror-card.md](./plan/v1.9-mirror-card.md)

### v1.8 → v1.9 Breaking

- `autoSelectTwin` 字段移除（已死代码），替换为 `mirrorConfig.autoVisionEnabled`

- syncTwins 从「always register auto-vision」改为「gated on autoVisionEnabled」

- agent/request 自递归 guard 新增 `omni-workstation-m-` 前缀过滤

## v1.8

- `auto-vision` twin 固定化：不再 per-provider mirror，只注册一条 + Auto Vision

- lastSourceProvider/Model 追踪通过 agent/request event；stream 委派给最近使用的源

- Help modal 支持分组折叠导航 + search popup float-out dropdown + clear button

- light-dark 浅色主题适配：搜索浮窗、结果项、空状态、group titles 等完整覆盖

- i18n: zh/en 双语言覆盖所有文档节点

### v1.7 → v1.8 Breaking

- twin 路由名从 `<provider>-omni-workstation` → `auto-vision`

- listModels 返回 1 项不再是全量镜像

- syncTwins 不再每 provider 注册一个 twin，改为 auto-vision 单例 no-op

## v1.5–v1.6 (历史)

- tabbed settings + imggen module + batch card actions + fixed provider presets

- generate\_image tool (`prompt/size/n`) and openai-images / openai-completions protocols

- mergePatch collision fix：多字段联动必须走 commitStructure({apis: full})

(详见 [docs/plan/v1.4-1.6.md](./plan/v1.4-1.6.md))

## v1.3 (历史)

- apis: Card\[] 替代 api: {primary, backup} — 数组优先级从上到下

- 首次实现 single-request failover + JPG→PNG re-encode fallback

