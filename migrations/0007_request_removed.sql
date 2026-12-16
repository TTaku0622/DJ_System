-- メンターが消したリクエスト。Spotify のキューからは1曲だけ消せないので、一覧から隠し、流れ始めたら飛ばす
ALTER TABLE requests ADD COLUMN removed_at INTEGER;
