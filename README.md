# QQ 群 ↔ Minecraft Realm 聊天桥

> 把 QQ 群和 Minecraft **基岩版 Realm** 打通：群里说话游戏里能看到，游戏里说话群里能看到。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](#license)
![Node](https://img.shields.io/badge/Node-18%2B-3c873a)
![Platform](https://img.shields.io/badge/Platform-Linux-2b2b2b)

```
QQ群 ←OneBot v11 WS→ NapCat ←WS→ bridge(index.js) ←Bedrock 协议→ Realm
```

Realms 的自定义脚本没有网络能力（`@minecraft/server-net` 只在 BDS 存在），
所以「游戏 → QQ」只能派一个假的客户端进 Realm，从协议层收发聊天包。
代价是它占 Realm 10 人名额里的 1 个；自建 BDS + 插件可以省掉这个名额。

## 功能

| 功能 | 说明 |
| --- | --- |
| 群 → 游戏 | 群里发的话以 `昵称: 内容` 注入游戏聊天栏 |
| 游戏 → 群 | 游戏聊天以 `[服务器名] <玩家> 内容` 发到群里 |
| 上下线提醒 | 玩家进出服时群里提示 `🟢 某某 上线了（在线 3 人）` |
| 在线玩家 | 群里发「在线」直接回在线名单 |
| 指令菜单 | 群里发「菜单」/「帮助」回全部指令 |
| 成员权限管理 | 管理员 QQ 可在群里改成员权限、封禁、设默认进服身份 |
| 回声抑制 | 自己注入的话被读回来 8 秒内丢弃，不会死循环 |
| 限流 | 游戏侧 1.5 秒 1 条，防止刷爆聊天栏 |
| 自动重连 | QQ 侧 5s→30s 退避，MC 侧 3s→60s 退避 |

## QQ 指令

**所有人可用**

```
在线 / 在线玩家 / 谁在线 / 人数 / list       回在线名单（# ! / 前缀也行）
菜单 / 帮助 / help                          回全部指令
查 <游戏ID>                                  查 XUID
```

**管理员可用**（`qq.admins` 白名单里的 QQ 号）

| 指令 | 作用 |
| --- | --- |
| `成员` | 成员名单（游戏ID + 权限 + 在线） |
| `设访客 <游戏ID>` / `设成员 <游戏ID>` | 改成访客 / 成员 |
| `设管理员 <游戏ID>` / `取消管理员 <游戏ID>` | 管理员角色 |
| `移除 <游戏ID>` | 移出 Realm |
| `封禁 <游戏ID>` / `解封 <游戏ID>` | 封禁 / 解封 |
| `默认访客` / `默认成员` | Realm 默认进服身份 |

- 游戏ID 就是 Gamertag，也可直接写纯数字 XUID；XUID ↔ Gamertag 对照缓存在 `bridge/known-xuid.json`。
- Admin（管理员）角色的成员不能直接改成访客/成员（Realms 返回 403 6026，平台强制 Admin 保留操作员权限），要让 Realm 主人在游戏里先去掉他的 Admin 角色。

## 快速开始

前提：Linux 或 Windows、node 18+、docker。

**下载发行版**：[Releases](https://github.com/HapiYang/qq-realm-bridge/releases) 里有
`qq-realm-bridge-vX.Y.Z-linux.tar.gz` 和 `qq-realm-bridge-vX.Y.Z-windows.zip`（同一份源码，脚本不同）；也可以直接 clone 仓库。

**Windows**：装好 node 18+ 和 Docker Desktop 后，双击仓库根目录的三个 bat 即可：
`1-装依赖.bat` → `2-填配置.bat` → `3-启动.bat`。NapCat 还是用 `docker compose up -d`，
OneBot 配置放 `napcat\config\onebot11_<QQ号>.json`（见第 3 步）。常驻可把 `3-启动.bat`
做成任务计划程序开机启动。

下面以 Linux 为例：

**1. 装依赖、填配置**

```bash
cd bridge && npm install --ignore-scripts && cd ..
cp bridge/config.example.json bridge/config.json
$EDITOR bridge/config.json      # 至少填 qq.group / realm.invite / qq.admins
```

- `realm.invite`：Realm 设置里的邀请链接 `https://realms.gg/xxxxxxxx`；多个 Realm 时用 `realm.pickRealm` 按名字挑。
- `bot.gamertag`：Realms 里显示的是微软账号的 **Xbox 名**，不是 `bot.username`。不填机器人会把自己算进在线名单。

**2. 起 NapCat 并扫码登录**

```bash
docker compose up -d
docker logs -f napcat           # 终端打出二维码，手机 QQ 扫
```

**3. 接通 OneBot（必须是反向 WS）**

```bash
cp napcat-config/onebot11.example.json napcat/config/onebot11_<你的QQ号>.json
docker restart napcat
```

**4. 起桥接**

```bash
./1-启动.sh
```

首次启动打印微软设备码登录（用**已加入 Realm 的微软账号**登录，token 缓存在 `bridge/auth/`）：

```
================ 需要登录微软账号 ================
 打开 https://www.microsoft.com/link  输入代码: XXXXXXXX
```

看到这三行就是通了：

```
[QQ] OneBot 已连接
[MC] 已进入 Realm
[MC] 在线名单已同步: 3 人
```

**5. 常驻（可选）**

```bash
./3-装成服务.sh                          # systemd，开机自启 + 崩溃重拉
sudo docker update --restart=always napcat
journalctl -u qq-realm-bridge -f
```

## 常见问题

**进游戏发第一条消息就掉线 / 被静默断开**
Bedrock 1.26 的 `text` 包必须有 `category` 和 `has_filtered_message` 字段，缺一个就掉线，代码里的包结构别动。

**QQ 和游戏两边都在等对方连接**
OneBot 必须是反向 WebSocket：bridge 是 WS 客户端，NapCat 配在 `websocketServers`（容器内 3001 → 宿主机 3002），配成 `websocketClients` 就连不上。

**进服被踢 `outdated_client`（游戏更新后）**
升级依赖并填数据里有的版本号（hotfix 常和上一版同协议）：

```bash
cd bridge && npm i bedrock-protocol@latest minecraft-data@latest --ignore-scripts
node -e "console.log(require('bedrock-protocol/package.json').version)"
```

再改 `config.json` 的 `bot.version`（看 `bedrock-protocol/src/options.js` 的 `CURRENT_VERSION`）。
例：1.26.71 与 1.26.70 协议号同为 2259，bedrock-protocol 3.62.0 填 `1.26.70` 即可。
`--ignore-scripts` 别漏，否则会去编译 raknet-native（机器人用 jsp-raknet，不需要）。

**中文在游戏里显示成 `####`**
Realm 会对 `chat` 类型消息做文本过滤，协议层无解。要解决只能关掉世界的「文本过滤」，或确认机器人微软账号不是未成年账号。

## 目录

```
bridge/index.js              桥接主程序
bridge/realm-admin.js        Realm 成员权限管理（Realms REST + QQ 管理员指令）
bridge/config.example.json   配置模板，复制成 config.json 再填
docker-compose.yml           NapCat 容器，端口 3002(WS) / 3010(HTTP) / 6099(WebUI)
napcat-config/               NapCat OneBot 反向 WS 模板
1-启动.sh / 2-填配置.sh / 3-装成服务.sh   Linux 脚本
1-装依赖.bat / 2-填配置.bat / 3-启动.bat  Windows 脚本
```

运行时生成、已在 `.gitignore` 里（**不要提交**）：

```
bridge/config.json           邀请链接、群号、机器人 QQ 号
bridge/auth/                 微软 token，等于账号凭据
bridge/known-xuid.json       玩家名字 ↔ XUID 缓存
napcat/                      QQ 登录数据
```

## 限制

- 假人占 1 个 Realm 名额
- 一次只能桥接一个群 + 一个 Realm
- 只转发文字（图片/表情/@ 会变成 `[图片]` 等纯文本）
- 协议跟版本强绑定，大版本更新要等依赖适配

## License

MIT
