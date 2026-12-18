import type { Session } from '../player'
import { Layout } from './Layout'

// ゲスト画面。中身は public/app.js がポーリングで埋める。mentorKey があればメンター用（リクエストを消せる）
export const GuestPage = (props: { session: Session; mentorKey?: string }) => (
  <Layout title={props.session.title ? `DJ System · ${props.session.title}` : 'DJ System'} bodyClass="guest">
    <main class="app" data-session={props.session.id} data-mentor={props.mentorKey}>
      <header class="topbar">
        <span class="brand">
          <span class="dot" id="live-dot"></span>DJ System
        </span>
        <span class="playlist" id="session-title">
          {props.session.title}
        </span>
      </header>

      {/* PC では左に今の曲、右に検索と次の曲。スマホでは上から順に並ぶだけ */}
      <div class="guest-layout">
      <section class="now" id="now">
        <div class="art">
          <div class="disc">
            <img id="now-art" alt="" />
          </div>
        </div>
        <div class="now-meta">
          <p class="label" id="now-label">NOW PLAYING</p>
          <h1 id="now-title">読み込み中…</h1>
          <p class="artist" id="now-artist"></p>
        </div>
        <p class="req" id="now-req" hidden>
          {/* Lucide の headphones（線アイコン） */}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3" />
          </svg>
          <span id="now-req-text"></span>
          {props.mentorKey && (
            <button type="button" class="ghost" id="now-remove">
              削除
            </button>
          )}
        </p>
      </section>

      <div class="guest-main">
      <p class="notice" id="notice" hidden></p>

      {/* ホストがリクエストの受付を止めている間は、検索欄の代わりにこれを出す（開いたあとの切り替えは app.js） */}
      <p class="notice" id="closed" hidden={Boolean(props.session.accepting)}>
        今はリクエストを受け付けていません
      </p>

      <form class="searchbar" id="search-form" role="search" hidden={!props.session.accepting}>
        <input type="search" id="q" placeholder="曲名・アーティストで検索" enterkeyhint="search" autocomplete="off" />
        <button type="submit" class="primary">検索</button>
      </form>

      <section class="results" id="results-box" hidden>
        <div class="results-head">
          <h2 id="results-title">検索結果</h2>
          <button type="button" class="ghost" id="results-close">閉じる</button>
        </div>
        <p class="hint">
          <span class="key">＋</span>そのまま追加　<span class="key">✎</span>名前・コメント付きで追加
        </p>
        <ul id="results" class="tracks"></ul>
      </section>

      <section class="upnext">
        <h2 id="next-title">次に流れる曲</h2>
        <ol id="next" class="tracks"></ol>
      </section>
      </div>
      </div>
    </main>

    <dialog id="msg-dialog" class="msg-dialog">
      <form method="dialog" id="msg-form">
        <div class="msg-track" id="msg-track"></div>
        <label>
          <span>
            ニックネーム<span class="opt">任意</span>
          </span>
          <input name="nickname" maxlength={20} autocomplete="nickname" />
        </label>
        <label>
          <span>
            コメント<span class="opt">任意</span>
          </span>
          <input name="comment" maxlength={60} placeholder="ひとこと" />
        </label>
        <div class="actions">
          {/* 入力欄で Enter を押すと最初の送信ボタンが押されるので、「やめる」は送信ボタンにしない */}
          <button type="button" id="msg-cancel" class="ghost">やめる</button>
          <button value="ok" class="primary">追加する</button>
        </div>
      </form>
    </dialog>

    <div class="toast" id="toast" role="status" aria-live="polite"></div>
    <script src="/app.js" defer></script>
  </Layout>
)
