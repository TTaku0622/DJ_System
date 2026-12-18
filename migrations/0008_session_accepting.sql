-- リクエストの受付（1＝受付中、0＝止めている）。止めている間も、ゲストは今の曲と次の曲を見られる
ALTER TABLE sessions ADD COLUMN accepting INTEGER NOT NULL DEFAULT 1;
