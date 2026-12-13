#!/bin/sh
# 1人用（鍵つき URL）の版のデータ（共有 URL・タイトル・デフォルト曲）を、そのとき連携していた Spotify アカウントの
# ホストに付け替える。0006 を当てて deploy し、その Spotify アカウントで /host にログインしたあとに1回だけ流す（README の「本番」）。
# 打ち間違いで別の ID に付かないよう、ログイン済みのホストの ID でなければ何もしない
# 使い方: sh scripts/claim-legacy.sh <SpotifyのユーザーID> [wrangler d1 execute に渡す引数。既定は --remote]
set -eu
id="${1:?SpotifyのユーザーIDを渡してください（ログイン後のホスト画面の「Spotify のアカウント」の括弧の中）}"
shift
# SQL に埋め込むので、ユーザー ID に使われる文字（英数字と . _ -）だけを受け付ける
case "$id" in *[!A-Za-z0-9._-]*) echo "ユーザーIDに使えない文字が入っています: $id" >&2; exit 1 ;; esac
[ $# -gt 0 ] || set -- --remote
db="${DB:-dj-system}"
n=$(npx wrangler d1 execute "$db" "$@" --json --command "SELECT count(*) AS n FROM hosts WHERE id = '$id'" |
  node -e "let s='';process.stdin.on('data',(d)=>s+=d).on('end',()=>console.log(JSON.parse(s)[0].results[0].n))")
if [ "$n" != 1 ]; then
  echo "ID が $id のホストがいません。先にその Spotify アカウントで /host にログインしてください（ID の打ち間違いも確かめる）" >&2
  exit 1
fi
# ログインしたときにできた新しい共有 URL は閉じて、前の共有 URL（印刷した QR など）を残す。共有中の URL は1人1つ。
# どの文も、もう一度流しても同じ結果になる（途中で失敗しても、流し直せば続きから終わる）
npx wrangler d1 execute "$db" "$@" --command "
UPDATE sessions SET ended_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
  WHERE host_id = '$id' AND ended_at IS NULL AND EXISTS (SELECT 1 FROM sessions WHERE host_id = '' AND ended_at IS NULL);
UPDATE sessions SET host_id = '$id' WHERE host_id = '';
UPDATE OR IGNORE default_tracks SET host_id = '$id' WHERE host_id = '';
DELETE FROM host_token;
"
echo "付け替えました。ホスト画面を開き直すと、前の共有 URL・タイトル・デフォルト曲が出ます"
