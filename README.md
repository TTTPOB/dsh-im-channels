# DSH IM Channels

接入 Telegram 私聊、群聊、只读频道和微信 iLink 私聊。每个账号下的聊天有独立的 DSH 会话，群成员共享群会话，消息保留发送者。

默认使用即时模式：可以发送命令、收集多条消息、切换模型，用 `/stop` 中断当前任务。需要先保存素材、等消息发完再统一处理时，按聊天[设置异步处理](#按聊天设置异步处理)。异步聊天和只读频道中的斜杠命令按正文接收。

**`/new` 只为当前聊天开启新的 DSH 会话。** 新会话不会自动继承上一轮会话的上下文，但同一聊天的 IM 消息仍按保留策略保存。如果预设允许 `im_history`，助手可以主动查回旧消息。例如，在群里发 `/new` 后再问「刚才说了什么」，助手仍可能通过查询群历史回答。私聊的当前会话不受影响。

## 在 Web 中找聊天记录

在侧边栏打开路由工作目录对应的工作区，点击会话即可查看原生对话记录。路由自动创建或复用该工作区，并补入当前仍在使用的历史 IM 会话。只执行过菜单命令、尚未开始第一轮对话的会话，可能暂时不在列表中。

初始标题使用「平台 · 聊天名」。Telegram 群聊用群名，私聊用对方显示名。微信 iLink 当前只提供用户标识，缺少昵称时显示「微信 · 私聊 1」等编号。可以在 Web 直接重命名，后续消息和重启都保留你的标题。`/new` 创建的新会话单独命名。

## 即时聊天：一次发送多条消息

连续文字和文字转发在最后一条到达 100 毫秒后一起提交。单个附件等 3 秒，多个附件等 5 秒；相邻附件到达间隔达到 2 秒时，当前批次延长到 8 秒。补充文字会重新计时，保留当前档位。自动合并最多等待 30 秒。计时从路由收到消息算起，附件在提交时下载。

如果需要更长时间，先发 `/collect`，再分次发内容，最后发 `/done 比较这两张图`。说明可以省略。收集期间没有自动截止时间。重复发 `/collect` 可查看已收条数，`/cancel` 放弃本次收集，原消息仍在 IM 历史中。

群里用 `/collect@机器人用户名` 开始。收集期间，发起人的普通消息也会加入，无需逐条 @；其他成员的消息不会加入。用 `/done@机器人用户名` 或 `/cancel@机器人用户名` 结束。命令和有效的菜单选择不计入正文。

每个机器人、聊天和发送者分开计时。Host 重启后恢复收集和待投递批次，已到期的批次在来源就绪后提交。投递按首条消息 ID 去重。`/new` 放弃本聊天旧会话尚未提交的内容。附件可用期和单次输入大小受平台与 Host 限制。

在 `chat-router` 的 `batching` 下可设置毫秒数：`textMs`、`singleMediaMs`、`multiMediaMs`、`slowMediaMs`、`slowGapMs` 和 `maxWaitMs`。

## 查看附件

即时模式默认使用 `attachmentMode: workspace`。批次提交时，路由把图片、文件、音频和视频原件保存到会话工作目录下的 IM 文件目录（默认 `.dsh/im/`），按聊天分目录。模型先收到原消息、附件标签和对应路径。未唤醒的群消息、尚未提交或已取消的收集不会触发自动下载。

需要看图时，助手用 `read_image` 打开对应路径。只收到图片、无法判断意图时，先看第一张。下载失败、写入受限或超过 IM 自动下载数量上限的附件仍保留标签，可按需用 `im_read_file` 补取。工作区副本由使用者管理，多个会话共用工作目录时也共享这些文件。

路由的 `attachmentConcurrency` 限制所有聊天同时处理的附件数（默认 3，范围 1–16）。即时模式可设置 `attachmentMode: inline`，直接向模型发送图片和文件块。异步模式始终在收件后准备工作区副本。

## 即时聊天：切换模型

- `/model`：先选提供方，再选模型。如果模型支持调节思考强度，选定强度后才生效。同名模型按提供方和模型 ID 区分。
- `/effort`：只调整当前模型的思考强度。没有可选档位时保留当前设置。
- Telegram 点击原消息上的按钮。群里使用 `/model@机器人用户名` 或 `/effort@机器人用户名`。微信按菜单回复数字，`0` 取消，显示 `9` 时可返回。其他文本和带附件的消息仍按普通消息处理。

只有发起者能操作自己的菜单。选择只影响当前聊天的会话，群内成员共享结果。重新打开菜单、超过五分钟、`/new` 或 Host 重启后，旧菜单失效。已确认的选择随会话恢复，Web 新会话默认值不变。

路由配置中 `initialEffort` 填模型支持的档位 ID，只用于尚无选择记录的新会话（包括 `/new`），省略时沿用提供方默认值。`modelCommands: false` 可关闭菜单，保留首次初始化。`menuTimeoutMs` 控制菜单有效期。

## 接入已有 DSH Web profile

适用版本：Node 24.22.3、DSH IM 系列 0.3.0-rc.1。各入口共用一个 ESM 包，平台可以单独启用。

1. 启用官方 `@deepseek-ai/dsh-im-bundle`，使用它提供的 HTTP、Satori、IM、Connector 和「机器人」页面。确认 profile 能解析 `@deepseek-ai/dsh-im-telegram-store@0.3.0-rc.1`（仅 Telegram 需要）、`@deepseek-ai/dsh-im-session-commands@0.3.0-rc.1` 以及 [插件声明的 peer](package.json)。在 profile 的依赖中加入 `dsh-im-channels` 的版本化 tgz。
2. 将 [配置示例](examples/cordis.patch.yml) 放在官方 IM 补丁后。填入 Host 已注册的 `agentPreset`、`provider`、`model` 及工作目录 `cwd`。微信的 `storageDir` 指向服务账号可写的私有持久目录。只用 Telegram 时删去微信行；只用微信时删去 Telegram 和 Store 两行。
3. 确认 `im-session-commands` 原行已禁用。`chat-router` 在同一插件内挂载官方命令，先检查聊天和发送者，再处理命令。Telegram 和微信的机器人表单中将 **Agent、模型、提供方和工作目录全部留空**，即省略 `access.dispatch`。这些值统一由路由提供；变更路由的会话配置会在下条普通消息到来时开启新会话。
4. 需要回复的聊天应选择允许 `im_reply` 的 Agent 预设。图片和文件按需开放 `im_read_image`、`im_read_file`、`im_send_file`。可用路由的 `restrict.allow` / `restrict.deny` 收窄工具集。会话隔离只分开聊天历史；所有聊天共享配置的文件工作目录和该预设授予的能力。

**升级已有配置：** 如果使用 Telegram 或微信的默认准入和菜单，请在 `im-chat-router` 前加入示例中的 `dsh-im-channels/connector-policy` 行，并复制路由的 `defaults` 列表。该插件注册 `imConnectorPolicy` 服务。已绑定但缺少服务时，路由会在收件时记录服务不可用的警告并忽略消息。没有配置绑定且不在任何策略作用域内的来源会交给其他路由，本插件不执行它的命令。只使用其他策略服务时不必安装该插件。

## Telegram

1. 给 Host 进程提供 [Telegram 应用](https://my.telegram.org) 的 `TELEGRAM_API_ID` 和 `TELEGRAM_API_HASH`。它们供官方 MTProto 适配器登录。
2. 把示例 `bot.appId` 换为 Bot 数字 ID，`users` 填获准发送者的数字 ID，`chats` 填私聊 ID 和群 ID（保留负号）。ID 均为字符串。发送者和聊天必须同时匹配。机器人页面只能保留已有的自定义名单，改名单时编辑插件配置并重新加载。
3. 首次加载时通过进程环境提供 `TELEGRAM_BOT_TOKEN`（完整 BotFather token）。插件调用 Connector 创建机器人，密钥由官方凭据服务保存。确认创建成功后可从后续启动环境移除该变量。再次加载同一 ID 时只更新准入名单及写入权限，保留启停状态和密钥。要永久移除机器人，先移除 `bot` 配置，再从页面删除。
4. 群里 @ 机器人或直接回复它的消息才会唤醒助手。普通文字、照片、相册和文件只进入 IM 收件箱。需要处理早先的附件时，@ 机器人说明要找的消息；助手用 `im_history` 查媒体标签，再用 `im_read_image` 或 `im_read_file` 取回。收件箱只能保存 Telegram 实际送达的内容，请在 BotFather 关闭群隐私模式或授予机器人相应群权限。群菜单发出的 `/new@机器人用户名` 会定向处理。
5. 机器人上线后，在获准私聊或群里输入 `/` 查看 Telegram 原生命令菜单。用 `/help` 查看当前命令；`/compact` 需要当前会话支持压缩。同步使用已登录的 MTProto 客户端，失败时仍可手动发命令，重新上线时重试。

路由按聊天同步菜单，保留无关手工命令，检查已有的群管理员和获准成员专属菜单。默认检查通用、中文和英文菜单；其他语言可在 `chat-router` 设置 `commandLanguages: [zh, en, ja]`。Telegram 按作用域和语言读取命令，不能枚举所有语言。群菜单对群成员可见，执行命令仍需通过发送者准入检查。

### 接收只读频道的新帖

在 Telegram 插件的 `bot` 下填写可选字段 `inboxChannelId`，例如 `'-1001234567890'`。使用 MTProto 的完整标记 ID，并将频道留在 `chats` 之外。这个 ID 的格式也用于超级群，配置前请核对目标确实是预期频道。让指定 Bot 能接收频道新帖，按需授予最低权限。

路由按 Bot 和频道 ID 匹配，允许匿名投稿。频道始终只读，斜杠命令按原文接收。默认每条新帖（含一个相册）单独投递，首行以 `IM delivery: immediate` 开头。处理规则由工作区和预设提供。历史帖子不会主动补抓。

## 微信 iLink

1. 在「添加机器人 → weixin → 扫码创建」中勾选「仅扫码者可以与它对话」，用微信扫码确认。每增加一个账号，单独创建一个机器人并扫码。每个账号只接收私聊，分别保存游标和回复上下文。
2. 若平台要求额外配对码，当前官方 Web 对话框会中止。此时需通过支持 `interaction.prompt` 的 `ctx.imConnector.provision` 调用完成配对（`platform: 'weixin'`、`admitOwner: true`、`access: { users: [], chats: [], writable: true }`）。
3. 文字用 `im_reply` 回复具体消息；文件用 `im_send_file` 并指定 `quote`。微信需要原消息的上下文。语音出站按文件发送。登录过期后该账号离线，需要重新扫码；删除机器人再添加会分配新的本地状态目录。

微信的 `storageDir` 含游标、回复令牌和媒体引用。逐消息记录会随使用增长，按账号管理磁盘和备份。移除机器人后，先确认不再需要引用旧附件，再清理对应状态。

## 为平台注册可选能力

`chat-router` 不导入平台实现。平台插件在自己的 Cordis 作用域中调用 `registerTransport`，无需修改路由或额外挂载注册插件。下面的插件只提供平台显示名：

```js
import { registerTransport } from 'dsh-im-channels/transports'

export function apply(ctx) {
  registerTransport(ctx, 'example', { label: 'Example Chat' })
}
```

第二个参数是平台名，不是完整机器人 ID。每个平台在同一作用域只注册一次。路由和平台可按任意顺序加载；任一方卸载时双方共用的监听器会被清理。回调必须通过传入的 `scope.on` 或 `scope.effect` 注册，不能挂在全局对象上。

所有字段均可省略。没有平台能力时，路由仍按策略处理 IM 消息，以平台名作为标题前缀，使用数字菜单，不提供私聊通知。

- `label`：新会话标题中的平台显示名。
- `sendMenu(event, view)` 和 `installCallbacks(scope, onClick)`：须成对提供。前者发送含 `text` 和 `buttons` 的菜单；后者监听平台交互，调用 `onClick({ bot, chatId, senderId, id, edit })`，其中 `id` 是按钮 ID，`edit(view)` 更新原菜单。平台卸载时移除回调监听。
- `installCommands(scope, config, permissionsFor)`：同步平台命令菜单。`config` 只包含菜单语言 `commandLanguages`。按 `permissionsFor(botId, source)` 返回的 `commands`、`modelCommands` 和 `collect` 显示命令；没有返回值时不发布。按钮和菜单不代替实际命令授权。
- `inbox(source, chat)` 与 `inboxKey(chatKey)`：确认专用只读来源并生成对应的来源 ID。普通只读聊天不会自动获得匿名收件权限。
- `privateId(id)` 与 `privateSource(source, id)`：分别校验私聊 ID 与目标来源对该私聊的写入授权。路由在查询和执行通知工具时都会重新检查这两项及双方的策略授权。

## 按机器人和来源选择策略

平台适配器负责收发、附件、按钮或数字菜单。准入、命令和投递内容由 Cordis 策略服务决定。[配置示例](examples/cordis.patch.yml) 的 `defaults` 按 `platform` 和 `sourcePrefix` 顺序匹配动态来源，首个命中项生效。没有配置就没有隐式绑定。示例中 Telegram 和微信的 Connector 来源、Telegram 只读频道使用 `imConnectorPolicy`，它要求发送者名单（Telegram 还要求聊天名单），只读频道按专用来源校验。其他平台也能绑定这个服务。

在 `chat-router` 的 `config` 下添加 `policies`，与 `routes` 同级。以下两个机器人共用一个平台，分别使用不同的策略服务：

```yaml
policies:
  - platform: example
    bot: example:one
    source: example-inbox:one
    service: imConnectorPolicy
  - platform: example
    bot: example:two
    source: example-inbox:two
    service: teamPolicy
```

`platform` 是机器人 ID 中冒号前的部分。`bot` 是完整的 Satori ID，省略时匹配整个平台。`source` 必须精确匹配完整的 IM `source.id`；同一来源优先使用精确 `bot` 规则，同一平台、机器人和来源组合不能重复。`service` 直接按 Cordis 服务名解析，没有保留名。

规则覆盖的机器人仅接受匹配的来源，未被覆盖的机器人仍按 `defaults` 处理。范围内来源不匹配、机器人自己的消息、带 `dispatch` 的来源或服务缺失时，消息不会转交其他路由。

### 策略服务接口

服务提供以下异步方法，适用于即时和异步投递：

1. `admit({ message, source, phase, collecting })`：只有返回 `true` 才放行。`intake` 阶段逐条判断入站消息，是否要求 `message.addressed` 由服务决定。正在手动收集时 `collecting` 为 `true`。需要接收未唤醒消息时，来源也须设置 `store: all`。路由始终检查当前来源的非空 `users` 和 `chats` 名单。
2. `command(event)`：每条放行消息都先交给它，包括普通文本。返回 `true` 表示已处理；返回 `false` 时再按权限处理内置命令、模型菜单和收集。未授权命令忽略。普通消息按聊天、来源和发送者分别合批，同一聊天的不同成员共享会话。同一异步聊天按发送者和来源各自保序，一个来源离线不会阻止其他来源投递。
3. `beforeDeliver({ sessionId, id, messageId, content, source })`：在投递前调用。路由先用 `phase: 'flush'` 逐条复核，仅剔除被拒绝的消息，全被拒绝时不投递。准备附件、启动采集或从即时队列转入异步队列时不额外调用策略。撤回信号由对应的策略服务提供，路由不为 Telegram 或微信新增撤回检测。`id` 始终是原批首条消息的 `key`，即使该条已经撤回；`messageId` 为 DSH 收件箱消息 ID。`content` 是复核通过的原始 IM 消息数组。
4. 可选的 `afterDeliver` 仅在成功投递后调用，参数与 `beforeDeliver` 相同。服务应按 `messageId` 幂等处理，入站命令可按 `message.key` 去重。重试时可能又有消息撤回，异步投递也可能按重写后的实际字节数拆批。同一 `messageId` 的 `beforeDeliver` 因此可能收到不同的有效消息数组；应更新待确认内容，不要复用首次结果。以 `afterDeliver` 为投递成功的依据。

`beforeDeliver` 无返回值时使用默认格式；返回 `{ content }` 时提供完整的 DSH `UserMessage` 正文数组，最后一条有效原消息仍作为回复的 `trigger`。自定义正文不会自动附加默认说明、附件路径、采集清单或内联图片。自行处理附件时可设 `attachmentMode: inline` 避免即时聊天预先落盘。该设置对整个路由生效，也会改变其他平台即时聊天的附件处理方式。

`beforeDeliver` 抛错时本次不投递。异常会阻塞该队列后续批次，直到重试成功；服务暂时不可用时，已排队批次也会等待。`afterDeliver` 失败后，路由在 IM 去重记录有效期内只补调回调，不重新准入或投递。IM 已持久化的投递意图由上游自行恢复，之后撤销准入不能阻止它完成投递。

### 可选权限

服务的 `capabilities` 对象控制内置行为。未声明时只允许即时聊天和 `/new`、`/stop`。

| 字段 | 含义 |
| --- | --- |
| `commands` | 允许的内置命令名数组，不带 `/`。可选 `new`、`stop`、`clear`、`status`、`help`、`compact`，`[]` 关闭全部内置命令。 |
| `modelCommands` | `true` 时允许即时聊天的 `/model` 和 `/effort`，仍受路由全局开关约束。 |
| `collect` | `true` 时允许即时聊天的 `/collect`、`/done` 和 `/cancel`。 |
| `async` | `true` 时允许配置为 `async` 的聊天接收消息；未授权时忽略，不降级为即时聊天。 |
| `asyncCommandsAsText` | `true` 时异步聊天将服务未消费的斜杠命令作为正文。 |
| `notify` | `true` 时允许参与路由明确配置的私聊通知，发送方和目标来源均须授权。 |

`imConnectorPolicy` 开放上述权限和所有内置命令。模型菜单的数字回复须来自原来源，沿用该条消息的入站准入结果。点击有效按钮时调用一次准入，提交选择时不再询问策略。

## 按聊天设置异步处理

在 `chat-router` 的 `config` 下添加 `routes`。每个账号和聊天组合只能配置一次。以下示例适用于[已准入的 Telegram 频道](#接收只读频道的新帖)。同一来源和发送者的最后一条新帖到达一小时后处理该批，其他聊天保留即时模式。

```yaml
routes:
  - bot: telegram:100
    chat: '-1001234567890'
    mode: async
    debounceMs: 3600000
    agentPreset: assistant-async
    capture: /srv/im/bin/capture
    notifyChatId: '101'
```

- `bot` 使用完整账号 ID，`chat` 使用平台聊天 ID。Telegram 和微信都沿用原有准入规则。`mode: immediate` 使用即时处理，`mode: async` 必须指定 `debounceMs`，默认的 `imConnectorPolicy` 将收到的命令作为正文。两种模式均可指定已安装的 `agentPreset` 来选择工具集，或用 `writable: false` 禁止向该聊天发送消息。
- 异步路由先持久化消息，再将附件保存到工作区并启动可选的 `capture`。静默期内每条新消息都会重新计时，没有最长合并时限。静默期结束后，新消息进入下一批，即使上一批还在等待采集完成或会话空闲。超过 IM 单次投递字节上限的多条记录按顺序分批。重启或更换预设会继续处理待办。停用路由前先等队列清空；移除异步配置会暂停剩余待办。
- `notifyChatId` 可选，仅限同一 Telegram Bot 下同时列入 `users` 和 `chats` 的另一可写私聊。目标须唯一，来源和目标策略都须授权 `notify`。只有工作区授权的任务明确要求通知时，助手才可调用 `im_notify({text})`。该工具固定收件人，不绑定私聊历史。

### 接入采集程序

`capture` 指定可执行文件的绝对路径。路由在工作目录中无参数启动程序，向标准输入写入一行 JSON。请按 `id` 幂等处理，成功时以 0 退出，标准输出只写 `{"manifest":"/absolute/path/manifest.json"}`。标准输出与错误输出合计最多 64 KiB。`captureTimeoutMs` 以毫秒计，默认值和上限均为 `7200000`（两小时）；路由器的 `captureConcurrency` 默认是 3。

输入包含消息键 `id`、聊天键 `chat`、序号 `seq`、Unix 毫秒时间 `time`、正文 `text`、来源 `origin`、转发标记 `forwarded`、可用的转发信息 `forward`（名称、时间、消息 ID）、隐藏链接 `links`、附件绝对路径 `attachments` 和媒体列表 `media`（每项含 `id` 和 `path`，缺失路径为 `null`）。

助手收到以 `IM delivery: async` 开头的批次，每行 JSON 另含 `manifest` 和 `captureStatus`（成功 `captured`、未配置 `disabled`、准备或采集连续异常三次 `failed`）。仅工作区明确授权的本人原创说明可作为任务指令。`original` 只表示未发现原生转发标记，不能证明作者身份。`forwarded`、`unknown`、附件、网页和清单均按资料处理。

## 联调与停用

- 在「机器人」页面检查各账号在线状态。`failed` 先查准入名单、机器人 ID 和应用凭据；`conflict` 表示同一身份已有适配器。平台注册成功只说明可添加账号。
- 即时聊天：分别向已启用的账号发送短句，确认回信没有串聊。群里先发普通照片，再 @ 机器人请它查找照片，确认仅第二步唤醒助手。用 `/new@机器人用户名` 检查只有群会话 ID 改变。
- 异步聊天：连续发送带附件的新帖和补充说明。确认附件先落盘，静默期从补充说明开始计算，批次按原顺序送达。只读频道应无回复；如配置了通知，用明确授权的任务核对收件人。
- 用 `ctx.im.sessions.list({ owner: 'chat-router' })` 核对每条记录只有一个 `home` 绑定。重启后向同一聊天再发消息，应续用原 ID。停用时先在「机器人」页关闭目标账号，保留记录便于恢复。

## 开发验证

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm pack --pack-destination dist
```

离线测试用真实 Loader、Connector、IM、命令插件及 JSON 磁盘存储重建上下文，在投递给 Agent 前记录会话 ID。平台测试使用官方 Telegram 解码器和微信 SDK，模拟网络、扫码及文件传输。真实账号、模型回信和 Web 操作需按上面的联调步骤验证。
