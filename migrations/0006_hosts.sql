-- ホストは Spotify でログインした人ごとに分ける。id は Spotify のユーザー ID
-- 鍵（トークン）が NULL の行は、連携が切れた（6か月たった）ホスト。データは残す
CREATE TABLE hosts (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL DEFAULT '',
  access_token TEXT,
  refresh_token TEXT,
  expires_at INTEGER,
  authorized_at INTEGER,
  created_at INTEGER NOT NULL
);

-- host_id が '' の行は、1人用だったころのデータ。scripts/claim-legacy.sh で、そのとき連携していた Spotify アカウントのものにする
ALTER TABLE sessions ADD COLUMN host_id TEXT NOT NULL DEFAULT '';
CREATE INDEX sessions_host ON sessions (host_id, created_at);

-- 共有中のセッションはホストごとに1つだけ（同時に2つできると、自動再開が2回動く）。
-- 重なっていたら、いちばん新しいもの以外を閉じてから決まりを付ける
UPDATE sessions SET ended_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
  WHERE ended_at IS NULL AND id NOT IN (
    SELECT s2.id FROM sessions s2 WHERE s2.host_id = sessions.host_id AND s2.ended_at IS NULL ORDER BY s2.created_at DESC LIMIT 1
  );
CREATE UNIQUE INDEX sessions_one_active ON sessions (host_id) WHERE ended_at IS NULL;

-- デフォルト曲もホストごとにする。同じ曲を別のホストも入れられるよう、重複の判定をホストごとに作り直す
CREATE TABLE default_tracks_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id TEXT NOT NULL DEFAULT '',
  track_uri TEXT NOT NULL,
  track_name TEXT NOT NULL,
  artist TEXT NOT NULL,
  image_url TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  added_at INTEGER NOT NULL,
  UNIQUE (host_id, track_uri)
);
INSERT INTO default_tracks_new (id, host_id, track_uri, track_name, artist, image_url, duration_ms, added_at)
  SELECT id, '', track_uri, track_name, artist, image_url, duration_ms, added_at FROM default_tracks;
DROP TABLE default_tracks;
ALTER TABLE default_tracks_new RENAME TO default_tracks;
