# Docker Compose 部署

使用 Linux 服务器、Docker Engine 和 Docker Compose v2 或更高版本。应用用一个端口提供网页、HTTP API 和 WebSocket。只启动一个游戏实例，房间状态在进程内。

## Ubuntu 已安装 Docker

先运行 `docker compose version`。如果已有 Compose v2 或更新版本，可以跳过安装。需要安装时先检查 Docker 来自哪个软件包，再选对应的插件。无需卸载 Docker。

```bash
dpkg -l | grep -E '^ii[[:space:]]+(docker\.io|docker-ce-cli|docker-ce)[[:space:]]'
```

**Ubuntu 仓库的 docker.io** 使用 [Ubuntu 的 Compose v2 包](https://packages.ubuntu.com/jammy-updates/docker-compose-v2) 和 [Buildx 包](https://packages.ubuntu.com/noble/amd64/docker-buildx)。Ubuntu 22.04 和 24.04 请确保已启用 universe 和发行版更新源。

```bash
sudo apt update
sudo apt install -y docker-compose-v2 docker-buildx
```

**Docker CE 的 docker-ce-cli** 使用 [Docker APT 仓库的插件](https://docs.docker.com/compose/install/linux/)。如果 Docker 官方仓库访问受限，可参考[清华镜像站的 Docker CE 配置](https://mirrors.tuna.tsinghua.edu.cn/help/docker-ce/)，将原有 Docker CE 软件源地址改为 `https://mirrors.tuna.tsinghua.edu.cn/docker-ce/linux/ubuntu`，保留原有签名验证设置。

```bash
sudo apt update
sudo apt install -y docker-compose-plugin docker-buildx-plugin
```

两组命令只选一组。若未查到上述软件包，先用 `command -v docker` 和 `snap list docker` 确认是否使用 Snap 等其他方式安装，避免混装。安装后用 `docker compose version` 和 `docker buildx version` 验证。

## 国内镜像源

源码构建默认从 [DaoCloud 镜像站](https://docs.daocloud.io/tf/community/mirror/) 拉取 Node 24，构建阶段和运行阶段锁定同一个官方多架构摘要。npm 与 pnpm 使用 `https://registry.npmmirror.com`，仍按锁文件安装。旧版 `.env` 也能直接使用这些默认值。无需修改 Docker 守护进程配置。

可以在服务器的 `.env` 中单独覆盖构建源。`NODE_REGISTRY` 只填仓库域名或路径前缀，不带协议、末尾斜杠或 `/library/node`。镜像站需要支持按摘要拉取。以下示例临时使用上游源排查镜像站故障，不改动文件。

```bash
NODE_REGISTRY=docker.io NPM_REGISTRY=https://registry.npmjs.org docker compose up -d --build --wait
```

## 从 Git 拉取并在服务器构建

服务器需要 Git、Docker 和 Docker Compose，并且能访问代码仓库、Docker 镜像仓库和 npm。Node、pnpm 和编译工具都在构建容器里。下面以包含部署文件的 `codex/docker-qwen` 分支为例。若已合并到主分支，改用 `main`。

```bash
git clone --branch codex/docker-qwen git@github.com:Nondirectional/poker-game.git poker-game
cd poker-game
cp -n docker.qwen.env.example .env
chmod 600 .env
docker compose up -d --build --wait
docker compose ps
```

该模板直连内网 Qwen。只使用规则机器人时，首次启动改用 `docker.env.example`。已有 `.env` 时，`cp -n` 不会覆盖原配置，按下文修改相应字段。如果目录里已经有解压的部署包，请新建目录克隆源码，沿用原 Compose 项目名和数据卷。

后续只需在服务器的仓库目录执行以下命令。Git 会跟踪首次克隆的分支，拉取失败时不会继续部署。更新后需要重建容器时，牌局会中断。

```bash
git pull --ff-only && docker compose up -d --build --wait
```

### 无法写入 GitHub 时使用自己的服务器作为 Git 远端

如果能通过 SSH 登录部署服务器，也可以直接将源码推到该服务器的 Git 裸仓库。首次在开发电脑的项目目录中设置独立的远端，保留原有 `origin`。将 `user@server` 替换为自己的 SSH 登录地址。

```bash
ssh user@server 'git init --bare ~/poker-game.git'
git remote add deploy user@server:poker-game.git
git push deploy codex/docker-qwen
```

在服务器上用 `git clone --branch codex/docker-qwen ~/poker-game.git ~/poker-game` 代替前面从 GitHub 克隆的命令。进入 `~/poker-game` 后执行相同的初始化和部署命令。后续在开发电脑提交更新并执行 `git push deploy codex/docker-qwen`，服务器仍使用同一条拉取和构建命令。

## 已有源码或精简部署包

在含有 `compose.yaml` 的目录执行。源码版在构建阶段安装依赖并编译，精简部署包已含编译结果。两者使用相同命令。

```bash
cp -n docker.env.example .env
chmod 600 .env
docker compose up -d --build --wait
docker compose ps
curl -fsS http://127.0.0.1:8787/api/health
```

默认仅发布到服务器的 `127.0.0.1:8787`。服务器本机可访问 http://127.0.0.1:8787 。如需从自己的电脑试用，在电脑上另开终端，保持以下连接，浏览器打开 http://127.0.0.1:18787 。

```bash
ssh -NT -L 18787:127.0.0.1:8787 用户名@服务器地址
```

- 在可信局域网直连时，修改服务器 `.env` 中的 `POKER_BIND` 为服务器实际内网 IP，执行 `docker compose up -d`。访问和检查时也要把 127.0.0.1 换成该 IP。
- 供朋友远程访问时，建议通过 VPN，或在服务器上配置带访问控制和 HTTPS 的反向代理，转发到 `127.0.0.1:8787` 并允许 `/ws` 的 WebSocket 升级。项目按朋友局域网游戏设计。不要将原始 HTTP 端口或免鉴权的模型网关直接公开到互联网。
- 自定义外部端口可修改 `.env` 中的 `PORT`。容器内部仍使用 8787。

### 首页彩蛋

首页显示《定风波》。在 `.env` 中设置 `EASTER_EGG_PASSWORD`（默认 `tingchao`）和 `EASTER_EGG_TIMEOUT_MS`（默认 `8000`，即 8 秒）。修改后执行 `docker compose up -d --wait`。电脑直接键入，手机先点「东坡」红印再输入。首次输入开始计时，验证通过后才连接游戏。房间邀请仍需先解锁。健康检查 `/api/health` 保持可用。

## 直连内网 Qwen4

游戏容器需要能访问 `10.100.10.21:40002`。直连时使用服务自身的模型 ID，地址以 `/v1` 结尾，游戏会添加 `/chat/completions`。如果从 Magpie 切换，修改服务器 `.env` 中以下四项，保留其他设置。

```dotenv
LLM_BASE_URL=http://10.100.10.21:40002/v1
LLM_MODEL=qwen4-35b-a3b
LLM_API_KEY=
LLM_NO_AUTH=1
```

当前内网服务允许免鉴权。如果日后开启鉴权，请填写密钥并将 `LLM_NO_AUTH` 改为 `0`。密钥只放在服务器的 `.env`。修改后运行 `docker compose up -d --wait` 让 Compose 应用配置。

## 可选的 Magpie 网关

模板默认使用规则机器人。要启用大模型，编辑服务器的 `.env`。容器里的 `127.0.0.1` 指向容器自己。若 Magpie 在服务器本机，且其监听地址和访问策略允许从 Docker 网桥连接，可用模板中的 `http://host.docker.internal:3425/v1`。它通过 [Docker 的 host-gateway](https://docs.docker.com/reference/cli/docker/container/run/#add-host) 解析到 Docker 宿主机。只监听服务器回环地址的服务无法通过这个地址访问。

若网关在其他设备，请使用容器可达的受信任内网或 VPN 地址。不要直接照搬开发电脑的本机地址。配置 `LLM_MODEL=qwen/qwen4-35b-a3b`。有鉴权时填 `LLM_API_KEY`，保持 `LLM_NO_AUTH=0`。仅当网关在受信任网络内且明确免鉴权时才将密钥留空并设 `LLM_NO_AUTH=1`。

```bash
docker compose up -d --force-recreate --wait
docker compose logs --tail=80 poker
```

## 验证模型连接

健康接口的 `llm` 只表示配置开关。以下命令从容器内验证直连服务或网关的模型列表，不输出密钥。

```bash
docker compose exec -T poker node --input-type=module <<'JS'
const { LLM_BASE_URL, LLM_API_KEY, LLM_MODEL } = process.env
const headers = LLM_API_KEY ? {authorization: 'Bearer ' + LLM_API_KEY} : {}
const r = await fetch(LLM_BASE_URL.replace(/\/$/, '') + '/models', {headers, redirect: 'error', signal: AbortSignal.timeout(8000)})
if (!r.ok) throw Error('HTTP ' + r.status)
if (!(await r.json()).data?.some(m => m.id === LLM_MODEL)) throw Error('模型列表中没有配置的模型')
console.log('网关可达，模型已列出', LLM_MODEL)
JS
```

可临时设 `BOT_LOG=1` 并重建容器，打一手牌后看 `docker compose logs -f poker`。出现 `llm` 表示已实际采用模型动作，`rule` 表示常规动作或回退。

## 更新和数据

更新时在原目录覆盖部署文件，保留 `.env`、项目名和数据卷，再执行 `docker compose up -d --build --wait`。重建容器会清空进行中的牌局并使登录令牌失效，请在一手结束后更新。

账号、战绩和牌谱保存在命名卷 `poker-data` 的 `/data/poker.db`，初次部署为空库。不要使用 `docker compose down -v`，它会删除数据卷。可在维护时停止写入后备份整个目录。

```bash
docker compose stop poker
docker compose cp poker:/data ./backup-$(date +%Y%m%d-%H%M%S)
docker compose start poker
```
