# 命令行：`cli/case` 与 `cli/anqi`

案齐有两个命令行，都走普通 `/api` 接口、都用静态令牌鉴权，分工不同：

| | `cli/case` | `cli/anqi` |
|---|---|---|
| 给谁用 | 人，在终端里看 | 外部 Agent（DS Bot、Claude、Codex 等）调用 |
| 输出 | 中文文字、带标记符号 | 每次一行 JSON |
| 写操作 | 直接生效 | **默认只预演**，加 `--yes` 才写入 |
| 出错 | 打印到 stderr，退出码 1 | JSON 错误 + 分类退出码 |
| 配置 | `ANJIAN_URL` / `ANJIAN_TOKEN` / `~/.config/anjian/config.json` | `ANQI_URL` / `ANQI_TOKEN` / `ANQI_ACTOR` / `~/.config/anqi/cli.json` |

两者互不依赖；`cli/case` 的用法保持不变。下文只讲 `cli/anqi`。

## 一、服务端准备

`cli/anqi` 用服务端的静态令牌 `ANJIAN_STATIC_TOKEN`（见 `.env.example`）。令牌以 cookie `anjian_token` 发送，**等同于一个能读写全部案件数据的账号**：

- 只发给你信任的 Agent；不要写进代码、聊天或日志。
- 令牌与登录密码、`ANJIAN_INTERNAL_KEY` 分开生成，例如 `openssl rand -hex 24`。
- 改了令牌要重启服务；所有持有旧令牌的 Agent 同时失效。
- `cli/anqi` 不用 `/internal/*`（那是受信任自动化的内部面，公网反向代理必须 404 它）。

## 二、安装与配置

需要 Node ≥ 22，零第三方依赖。在仓库根目录：

```bash
node cli/anqi help            # 或 npm run anqi -- help；npm link 后可直接用 anqi
```

配置优先级：命令行参数 > 环境变量 > 配置文件。

```bash
# 方式一：环境变量（适合 Agent 的运行环境）
export ANQI_URL=https://你的案齐地址
export ANQI_TOKEN=…                  # 服务端的 ANJIAN_STATIC_TOKEN
export ANQI_ACTOR=cli:ds-bot         # 审计署名，建议每个 Agent 一个

# 方式二：配置文件（令牌从标准输入读，不进命令历史；文件自动设为 600）
printf '%s' "$TOKEN" | node cli/anqi config set --url https://你的案齐地址 --actor cli:ds-bot --token-stdin
node cli/anqi config show            # 令牌只显示末 4 位
```

配置文件权限宽于 600 时拒绝读取（退出码 2）。`ANQI_CONFIG` 可改配置文件路径。

## 三、约定（写给 Agent）

- **输出**：stdout 只有一行 JSON。成功 `{"ok":true,"data":…}`；预演 `{"ok":true,"dry_run":true,"would":{method,path,body},"note"?}`；失败 `{"ok":false,"error":{"message":…,"status"?,"code"?,"candidates"?}}`。
- **退出码**：`0` 成功 · `1` 用法错（参数、日期不合法）· `2` 配置或鉴权错 · `3` 服务端拒绝（4xx/5xx，含案件名多义）· `4` 连不上。
- **写操作先预演**：不带 `--yes` 只返回将要发出的请求，不落库。建议 Agent 先预演、核对、再带 `--yes` 重发同一命令。写接口没有幂等键，**不要盲目重试**写命令，失败后先用读命令确认是否已写入。
- **期限只由案齐规则引擎计算**：要产生上诉期、举证期等，就用 `event add` 录入事件（送达、判决等），服务端按规则派生期限并在返回的 `data.derived.deadlines` 里给出。不要让 Agent 自己算期限再手建。
- **日期**：`YYYY-MM-DD`、`today`、`tomorrow`、`+N`、`-N`（北京时间）；不存在的日期（如 2 月 30 日）会被拒。
- **案件**：可写编号，也可写名称/案号片段；片段须唯一匹配，多义时返回 `error.candidates`，请改用编号。
- **审计**：每次请求带 `X-Anjian-Actor`（取 `ANQI_ACTOR`，缺省 `cli`），案齐的审计与变更记录里能看出是哪个 Agent 改的。
- **自描述**：`node cli/anqi schema` 输出全部命令、参数与约定的 JSON，适合放进 Agent 的工具说明。

## 四、命令

读：

| 命令 | 说明 |
|---|---|
| `status` | 连通性与计数 |
| `meta` | 词表；`event_types` 是 `event add --type` 的取值 |
| `today` | 今日摘要（与网页今日页同源） |
| `cases [--status active\|shelved\|closed] [--q 关键词]` | 案件列表 |
| `case <案件>` | 单案详情：案情、事件、期限、待办、日志、联系人 |
| `calendar [--month YYYY-MM]` | 某月期限、开庭、待办 |
| `deadlines [--case 案件] [--months N]` | 期限 |
| `tasks [--case 案件] [--status open\|done\|dropped\|all]` | 待办 |
| `inbox [--status …]` | 收件箱 |
| `fees --case 案件` | 律师费款项 |
| `contacts --case 案件` | 通讯录 |

写（默认预演，加 `--yes` 才写入）：

| 命令 | 说明 |
|---|---|
| `task add <标题> [--case] [--plan 日期] [--due 日期] [--time HH:MM] [--priority high\|normal\|low] [--note]` | 新建待办 |
| `task done\|reopen\|drop <id>` | 完成 / 重开 / 放弃（完成时服务端自动记一条工作日志） |
| `task move <id> [--plan] [--due] [--time]` | 改期 |
| `log add <内容> [--case] [--date] [--minutes]` | 工作日志 |
| `event add --case --type --date [--service 送达方式] [--time] [--location] [--instrument] [--note]` | 录事件，引擎派生期限 |
| `hearing add --case --date [--time] [--location] [--note]` | 记开庭 |
| `deadline done\|reopen <id>` | 期限完成 / 恢复 |
| `case add --name … [--procedure] [--case-no] [--cause] [--court] [--client] [--client-role] [--opponent] [--accepted] [--note]` | 新建案件 |
| `case set <案件> 字段=值 … [--confirm-rederive]` | 改字段（服务端白名单） |
| `case close <案件> [--date]` | 结案 |
| `inbox accept\|decline <id> [--reason]` | 处理收件箱建议 |
| `fee paid <款项id> --case 案件 [--date]` | 记收款；有分成/结算要求的款项会被拒（`settlement_preview_required`），须到网页走结算 |
| `contact add --case --name --role … [--phone] [--org] [--note]` | 加联系人 |

全局参数：`--url`、`--token-file`、`--actor`、`--yes`。

## 五、例子

```bash
$ node cli/anqi event add --case 张三 --type judgment_served --date today --service 直接送达
{"ok":true,"dry_run":true,"would":{"method":"POST","path":"/api/cases/1/events","body":{…}},"note":"期限将由案齐规则引擎在写入时计算…"}

$ node cli/anqi event add --case 张三 --type judgment_served --date today --service 直接送达 --yes
{"ok":true,"data":{"id":12,…,"derived":{"deadlines":[{"name":"上诉期（判决）","due_on":"…"}],"tasks":[]}}}
```

## 六、测试

`node tools/test-anqi-cli-http.js`（已接入 `tools/check.sh` 第 112 步）：用临时库起真实服务（开登录门 + 静态令牌），覆盖鉴权与退出码、预演不落库、`--yes` 写入、审计署名、案件名称解析、事件派生期限、日期校验、配置文件权限。
