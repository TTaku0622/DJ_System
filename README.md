# DJ System

身内だけで使うリクエスト DJ。ホストが選んだデフォルト曲をホストの Spotify で流し、共有 URL を開いた人がスマホから曲を検索・リクエストできる。

- リクエスト曲は Spotify のキューに入るので、今の曲が終わるとリクエスト順で流れる（アプリの操作は不要）。デフォルト曲には入れない（デフォルト曲はホストが選んだ曲だけ）
- リクエストがないときはデフォルト曲が流れる。デフォルト曲はホスト画面で1曲ずつ検索して追加・削除するか、自分のプレイリストからまとめて入れる。一覧はアプリの D1 にだけ持ち、Spotify には曲を直接指定して流す（Spotify のプレイリストは作らない・書き換えない）。最後まで流れて止まったら自動で最初から流し直す（ホスト画面で ON/OFF）
- 追加は「＋ そのまま」「✎ ニックネーム・コメント付き」の2通り
- 今流れている曲・まだ待っている曲と同じ曲は追加せず、「今流れています」「もう入っています・あと○曲のあとに流れます」と出す。流れ終わった曲はまた追加できる
- 「次に流れる曲」には、Spotify が返す先頭20曲と、その先で待っているリクエストを全部出す（20曲より先のデフォルト曲は出ない）
- ホストは `/host` で「Spotify でログイン」する（一度ログインすれば90日間ブラウザが覚える）。ログインした人ごとに共有 URL・デフォルト曲・設定が分かれ、その人の Spotify で流れる。ログインできるのは Spotify Dashboard の User Management に登録した人だけ（所有者＋ほか5人まで。再生の操作には Premium が必要）
- ゲストはログイン不要。推測できない共有 URL を開くだけ。ホスト画面の「共有 URL を作り直す」で前の URL は無効になる
- ホスト画面に QR・リンクのコピー・共有ボタン（スマホなら LINE などに直接送れる）がある
- ホスト画面の「リクエスト受付」の「停止する」を押すと（名前の横に今の状態が「受付中」「停止中」で出る）、共有 URL を開いてもゲスト画面の代わりに「現在リクエストを受け付けていません」のページが出る（開いたままの画面も次の更新で切り替わる。追加の API も断る）。「再開する」を押すと、そのページを開いている人も次の更新でゲスト画面に戻る
- （今は止めてある。`src/index.tsx` の `MENTOR_ENABLED` を true にすると戻る）ホスト画面の「メンター用 URL」を開くと、ゲスト画面のリクエスト曲に「削除」が付く。Spotify のキューからは1曲だけ消せないので、消した曲は一覧から隠し、流れ始めたら次へ飛ばす（流れている曲ならすぐ飛ばす）。共有 URL を作り直すとメンター用 URL も変わる

技術: Cloudflare Workers / Hono / D1 / Spotify Web API

## 準備
1. Spotify Developer Dashboard でアプリを作る（所有者の Premium が必要）。Redirect URI に次を登録する
   - `http://127.0.0.1:8787/callback`（テスト用）
   - `https://dj-system.<アカウント>.workers.dev/callback`（本番用）
2. `cp .dev.vars.example .dev.vars` で作ったファイルに `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` / `SESSION_SECRET`（ログインの cookie に署名する長いランダム文字列。`openssl rand -hex 32` で作る）を書く
3. `npm install`

## テスト（Mac + TryCloudflare）
```sh
brew install cloudflared   # 初回のみ
npm run tunnel
```
- Mac のブラウザで `http://127.0.0.1:8787/host` を開き、Spotify でログイン → デフォルト曲を追加して「最初から流す」
- 出てきた QR（`https://xxxx.trycloudflare.com/s/...`）をスマホで読む
- 自分の Spotify で流すなら、ログインは 127.0.0.1 から行う（TryCloudflare の URL は毎回変わるので、登録の手間がない 127.0.0.1 が楽）

### 別の人がその人の Spotify でホストをする
1. 事前に1回: Spotify Dashboard の User Management に、その人の名前と Spotify のメールアドレスを登録する（所有者のほかに5人まで。その人も Premium が必要）
2. その人に `https://dj-system.<アカウント>.workers.dev/host`（テストなら `https://xxxx.trycloudflare.com/host`。このときは Dashboard の Redirect URIs に `https://xxxx.trycloudflare.com/callback` を足して Save。起動し直すと URL が変わるので毎回）を送る
3. その人が「Spotify でログイン」→ デフォルト曲を選んで共有。共有 URL・デフォルト曲・設定はその人の分だけで、自分の分とは混ざらない
- 同じブラウザで別の人がログインするときは、Spotify の確認画面で「別のアカウント」を選ぶ（ホスト画面の「ログアウト」でも抜けられる）

## 本番（Cloudflare Workers）
```sh
npx wrangler login
npx wrangler d1 create dj-system        # 出てきた database_id を wrangler.toml に書く
npm run db:migrate:remote
npx wrangler secret put SPOTIFY_CLIENT_ID
npx wrangler secret put SPOTIFY_CLIENT_SECRET
npx wrangler secret put SESSION_SECRET
npm run deploy
```
更新するときは、`migrations/` が増えていたら先に `npm run db:migrate:remote` をしてから `npm run deploy` する。

1人用（鍵つき URL）の版から上げるときは、イベントのない時間に次の順で続けて行う。
1. `npx wrangler secret put SESSION_SECRET`（`openssl rand -hex 32` で作る。入れないとホスト画面とログインがエラーになる）
2. `npm run db:migrate:remote`（前の版のコードは、このあとも動く）
3. `npm run deploy`
4. 前に連携していた Spotify アカウントで `/host` にログインする（新しい共有 URL が出るが、5 で前のものに戻る）
5. `sh scripts/claim-legacy.sh <SpotifyのユーザーID>`（ID はホスト画面の「Spotify のアカウント」の括弧の中）。前のデータ（共有 URL・タイトル・デフォルト曲）がそのアカウントに付け替わる。ログインしていない ID では何もしない

3〜5 の数分間は、前の共有 URL に「連携が切れています」と出る。GitHub からの自動反映（下の Builds）をつないでいると main への merge が 3 になるので、1〜2 を merge の前に済ませておく。

本番のホスト画面は `https://dj-system.<アカウント>.workers.dev/host`。
GitHub に push して自動で反映したい場合は、Cloudflare ダッシュボードの Workers → 設定 → Builds でこのリポジトリをつなぐ。

## 注意
- ゲストは50人ちょっとまでを想定。画面は15秒ごと（曲の終わりは早め）に更新するので、55人全員が開いたままでも約7.5時間は Workers の無料枠（1日10万回、毎朝9:00に戻る）に収まる。この枠はホスト全員で分け合うので、同じ日に別のホストも使うとそのぶん短くなる
- Spotify の連携は6か月で切れる。ホスト画面の「連携し直す」（ログインし直し）で更新する
- ホストの端末で Spotify が開いていないと、曲の追加と自動再開はできない
- キューに入れた曲は取り消せない
