# リモートMCPとして自宅サーバーで動かす

このフォーク（nanaios-home-server/yahoo-transit-mcp）は、上流の stdio 版に **Streamable HTTP** の待ち受けを足し、自宅サーバーで Docker + Cloudflare Tunnel + Cloudflare Access 越しに claude.ai と Claude Code から使えるようにしています。構成は [tailscale-mcp](https://github.com/nanaios-home-server/tailscale-mcp) と同じ型です。

## 構成

```
claude.ai / Claude Code
  │ OAuth（Cloudflare Access Managed OAuth）
  ▼
Cloudflare Access ── 相棒のメールアドレスだけ許可
  │
  ▼ Cloudflare Tunnel
cloudflared ── Access の JWT がないリクエストは通さない（originRequest.access.required）
  │ 127.0.0.1:8770（ネットワーク名前空間を共有、ホストにはポートを出さない）
  ▼
yahoo-transit-mcp ── 認証情報なし。公開ページだけを読む（直列 + 1.5秒間隔 + 15分キャッシュ）
  │
  ▼
transit.yahoo.co.jp
```

- **認証は前段**：Cloudflare Access が OAuth の認可サーバーになり、cloudflared が Access の JWT を検証します。サーバー自体はループバックでだけ待ち受け、トークンを持ちません。
- **守るもの**：このサーバーに秘密はありませんが、公開すると誰でも自宅の回線から Yahoo!乗換案内を叩けてしまいます。自宅の IP が弾かれないよう、Access で本人だけに絞ります。

## HTTP モード

| 起動 | 意味 |
| --- | --- |
| `node dist/index.js` | stdio（上流と同じ） |
| `node dist/index.js --http 127.0.0.1:8770` | Streamable HTTP。環境変数 `MCP_HTTP_ADDR` でも可 |
| `--http-allow-host <host>` | 受け付ける Host ヘッダー（複数可）。環境変数 `MCP_ALLOWED_HOSTS`（カンマ区切り）でも可。ループバックは常に許可 |

| パス | 内容 |
| --- | --- |
| `POST /mcp` | MCP（ステートレス、レスポンスは JSON）。`GET`/`DELETE` は 405 |
| `GET /health` | ヘルスチェック（`{"status":"ok",...}`） |

ステートレスなので、コンテナを再起動してもクライアント側のセッションは壊れません。レート制限とキャッシュはプロセス全体で共有されます。
ログにはメソッド・パス・ステータス・所要時間だけを出し、検索内容（駅名など）は残しません。

## セットアップ

### 1. Cloudflare

Cloudflare 側は2026-12-15に作成済みです。手順は tailscale-mcp の [docs/cloudflare.md](https://github.com/nanaios-home-server/tailscale-mcp/blob/main/docs/cloudflare.md) と同じで、値だけが違います。

| 項目 | 値 |
| --- | --- |
| ホスト名 | `yahoo-transit-mcp.nanaryo.cc` |
| トンネル | `yahoo-transit-mcp`（ダッシュボード管理） |
| Access アプリ | `yahoo-transit-mcp`、ポリシー `owner only`、Managed OAuth + DCR |
| ingress | `http://127.0.0.1:8770`、`access.required: true` |

### 2. サーバー

```sh
cd /home/nanaios131
git clone git@github.com:nanaios-home-server/yahoo-transit-mcp.git
cd yahoo-transit-mcp
cp .env.example .env && chmod 600 .env
# .env に MCP_PUBLIC_HOST と CLOUDFLARE_TUNNEL_TOKEN を書く（トークンはチャットに貼らない）
sudo docker compose build
sudo docker compose up -d
sudo docker compose ps          # yahoo-transit-mcp が healthy、cloudflared が Up
sudo docker compose logs cloudflared | grep -i "registered tunnel connection"
```

トンネルトークンは Cloudflare ダッシュボードの Zero Trust > Networks > Tunnels > `yahoo-transit-mcp` からコピーします。

### 3. クライアント

- **claude.ai**：設定 > コネクタ > カスタムコネクタを追加で、URL に `https://yahoo-transit-mcp.nanaryo.cc/mcp` を入れます。認証は Cloudflare Access のログイン画面で行います。
- **Claude Code**：`claude mcp add --transport http transit https://yahoo-transit-mcp.nanaryo.cc/mcp`

## 動作確認

```sh
# 外から：Access が前に立っていること（401 と WWW-Authenticate）
curl -i https://yahoo-transit-mcp.nanaryo.cc/mcp

# サーバー内：コンテナの中から MCP を直接叩く
sudo docker exec yahoo-transit-mcp node -e "fetch('http://127.0.0.1:8770/health').then(r=>r.text()).then(console.log)"
```

## 運用

### 更新

- 上流の変更を取り込むときは、GitHub のフォーク画面の「Sync fork」か PR で main に入れます。`src/index.ts` はこのフォークで書き換えているので、衝突したら `src/server.ts` 側にツール定義を移します。
- ベースイメージは `Dockerfile` の `NODE_IMAGE` でタグと digest を固定しています。
- サーバーで `git pull && sudo docker compose up -d --build` を実行します。

### 緊急停止

- `sudo docker compose --project-directory /home/nanaios131/yahoo-transit-mcp down`
- Cloudflare 側だけ止めるなら、Access アプリのポリシーを拒否にするか `sudo docker compose stop cloudflared`。
