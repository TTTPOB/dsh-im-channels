# DSH IM Channels

让一个 Telegram Bot 同时服务私聊和群聊，或用两个微信 iLink 账号分别接收私聊。每个「平台、机器人、聊天」组合都有一个当前 DSH 会话。群成员共享群会话，消息保留发送者。`/stop` 中断当前任务。

**`/new` 只为当前聊天开启新的 DSH 会话。** 新会话不会自动继承上一轮会话的上下文，但同一聊天的 IM 消息仍按保留策略保存。如果预设允许 `im_history`，助手可以主动查回旧消息。例如，在群里发 `/new` 后再问「刚才说了什么」，助手仍可能通过查询群历史回答。私聊的当前会话不受影响。

## 一次发送多条消息

连续文字和文字转发在最后一条到达 100 毫秒后一起提交。单个附件等 3 秒，多个附件等 5 秒；相邻附件到达间隔达到 2 秒时，当前批次延长到 8 秒。补充文字会重新计时，保留当前档位。自动合并最多等待 30 秒。计时从路由收到消息算起，附件在提交时下载。

如果需要更长时间，先发 `/collect`，再分次发内容，最后发 `/done 比较这两张图`。说明可以省略。收集期间没有自动截止时间。重复发 `/collect` 可查看已收条数，`/cancel` 放弃本次收集，原消息仍在 IM 历史中。

群里用 `/collect@机器人用户名` 开始。收集期间，发起人的普通消息也会加入，无需逐条 @；其他成员的消息不会加入。用 `/done@机器人用户名` 或 `/cancel@机器人用户名` 结束。命令和有效的菜单选择不计入正文。

每个机器人、聊天和发送者分开计时。Host 重启后恢复收集和待投递批次，已到期的批次在来源就绪后提交。投递按首条消息 ID 去重。`/new` 放弃本聊天旧会话尚未提交的内容。附件可用期和单次输入大小受平台与 Host 限制。

在 `chat-router` 的 `batching` 下可设置毫秒数：`textMs`、`singleMediaMs`、`multiMediaMs`、`slowMediaMs`、`slowGapMs` 和 `maxWaitMs`。

## 在聊天中切换模型

- `/model`：先选提供方，再选模型。如果模型支持调节思考强度，选定强度后才生效。同名模型按提供方和模型 ID 区分。
- `/effort`：只调整当前模型的思考强度。没有可选档位时保留当前设置。
- Telegram 点击原消息上的按钮。群里使用 `/model@机器人用户名` 或 `/effort@机器人用户名`。微信按菜单回复数字，`0` 取消，显示 `9` 时可返回。其他文本和带附件的消息仍按普通消息处理。

只有发起者能操作自己的菜单。选择只影响当前聊天的会话，群内成员共享结果。重新打开菜单、超过五分钟、`/new` 或 Host 重启后，旧菜单失效。已确认的选择随会话恢复，Web 新会话默认值不变。

路由配置中 `initialEffort` 填模型支持的档位 ID，只用于尚无选择记录的新会话（包括 `/new`），省略时沿用提供方默认值。`modelCommands: false` 可关闭菜单，保留首次初始化。`menuTimeoutMs` 控制菜单有效期。

## 接入已有 DSH Web profile

适用版本：Node 24.22.3、DSH IM 系列 0.3.0-rc.1。三个入口共用一个 ESM 包，平台可以单独启用。

1. 启用官方 `@deepseek-ai/dsh-im-bundle`，使用它提供的 HTTP、Satori、IM、Connector 和「机器人」页面。确认 profile 能解析 `@deepseek-ai/dsh-im-telegram-store@0.3.0-rc.1`（仅 Telegram 需要）、`@deepseek-ai/dsh-im-session-commands@0.3.0-rc.1` 以及 [插件声明的 peer](package.json)。在 profile 的依赖中加入 `dsh-im-channels` 的版本化 tgz。
2. 将 [配置示例](examples/cordis.patch.yml) 放在官方 IM 补丁后。填入 Host 已注册的 `agentPreset`、`provider`、`model` 及工作目录 `cwd`。微信的 `storageDir` 指向服务账号可写的私有持久目录。只用 Telegram 时删去微信行；只用微信时删去 Telegram 和 Store 两行。
3. 确认 `im-session-commands` 原行已禁用。`chat-router` 在同一插件内挂载官方命令，先检查聊天和发送者，再处理命令。Telegram 和微信的机器人表单中将 **Agent、模型、提供方和工作目录全部留空**，即省略 `access.dispatch`。这些值统一由路由提供；变更路由的会话配置会在下条普通消息到来时开启新会话。
4. 选择允许 `im_reply` 的 Agent 预设。图片和文件按需开放 `im_read_image`、`im_read_file`、`im_send_file`。可用路由的 `restrict.allow` / `restrict.deny` 收窄工具集。会话隔离只分开聊天历史；所有聊天共享配置的文件工作目录和该预设授予的能力。

## Telegram

1. 给 Host 进程提供 [Telegram 应用](https://my.telegram.org) 的 `TELEGRAM_API_ID` 和 `TELEGRAM_API_HASH`。它们供官方 MTProto 适配器登录。
2. 把示例 `bot.appId` 换为 Bot 数字 ID，`users` 填两位发送者的数字 ID，`chats` 填私聊 ID 和群 ID（保留负号）。ID 均为字符串。发送者和聊天必须同时匹配。机器人页面只能保留已有的自定义名单，改名单时编辑插件配置并重新加载。
3. 首次加载时通过进程环境提供 `TELEGRAM_BOT_TOKEN`（完整 BotFather token）。插件调用 Connector 创建机器人，密钥由官方凭据服务保存。确认创建成功后可从后续启动环境移除该变量。再次加载同一 ID 时只更新准入名单及写入权限，保留启停状态和密钥。要永久移除机器人，先移除 `bot` 配置，再从页面删除。
4. 群里 @ 机器人或直接回复它的消息才会唤醒助手。普通文字、照片、相册和文件只进入 IM 收件箱。需要处理早先的附件时，@ 机器人说明要找的消息；助手用 `im_history` 查媒体标签，再用 `im_read_image` 或 `im_read_file` 取回。收件箱只能保存 Telegram 实际送达的内容，请在 BotFather 关闭群隐私模式或授予机器人相应群权限。群菜单发出的 `/new@机器人用户名` 会定向处理。
5. 机器人上线后，在获准私聊或群里输入 `/` 查看 Telegram 原生命令菜单。用 `/help` 查看当前命令；`/compact` 需要当前会话支持压缩。同步使用已登录的 MTProto 客户端，失败时仍可手动发命令，重新上线时重试。

路由按聊天同步菜单，保留无关手工命令，检查已有的群管理员和获准成员专属菜单。默认检查通用、中文和英文菜单；其他语言可在 `chat-router` 设置 `commandLanguages: [zh, en, ja]`。Telegram 按作用域和语言读取命令，不能枚举所有语言。群菜单对群成员可见，执行命令仍需通过发送者准入检查。

## 微信 iLink

1. 在「添加机器人 → weixin → 扫码创建」中勾选「仅扫码者可以与它对话」，用第一个微信扫码确认。另建一个机器人，用第二个微信扫码。每个账号只接收私聊，分别保存游标和回复上下文。
2. 若平台要求额外配对码，当前官方 Web 对话框会中止。此时需通过支持 `interaction.prompt` 的 `ctx.imConnector.provision` 调用完成配对（`platform: 'weixin'`、`admitOwner: true`、`access: { users: [], chats: [], writable: true }`）。
3. 文字用 `im_reply` 回复具体消息；文件用 `im_send_file` 并指定 `quote`。微信需要原消息的上下文。语音出站按文件发送。登录过期后该账号离线，需要重新扫码；删除机器人再添加会分配新的本地状态目录。

微信的 `storageDir` 含游标、回复令牌和媒体引用。逐消息记录会随使用增长，按账号管理磁盘和备份。移除机器人后，先确认不再需要引用旧附件，再清理对应状态。

## 联调与停用

- 在「机器人」页面检查各账号在线状态。`failed` 先查准入名单、机器人 ID 和应用凭据；`conflict` 表示同一身份已有适配器。平台注册成功只说明可添加账号。
- 从 Telegram 私聊和两路微信发送不同短句，确认各自收到回信。群里先发一组普通照片，确认没有触发模型；再 @ 机器人请它查找照片，最后由另一位群成员直接回复机器人，确认能续聊。群发 `/new@机器人用户名`，核对只有群会话 ID 改变。若助手答出了旧内容，检查新会话中的 `im_history` 调用及返回值，区分主动查询和上下文继承。再测试带说明的相册、文档和微信多附件。
- 用 `ctx.im.sessions.list({ owner: 'chat-router' })` 核对每条记录只有一个 `home` 绑定。重启后向同一聊天再发消息，应续用原 ID。停用时先在「机器人」页关闭目标账号，保留记录便于恢复。

## 开发验证

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm pack
```

离线测试用真实 Loader、Connector、IM、命令插件及 JSON 磁盘存储重建上下文，在投递给 Agent 前记录会话 ID。平台测试使用官方 Telegram 解码器和微信 SDK，模拟网络、扫码及文件传输。真实账号、模型回信和 Web 操作需按上面的联调步骤验证。
