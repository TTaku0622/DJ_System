import { raw } from 'hono/html'
import type { Session } from '../player'
import type { Host } from '../spotify'
import { Layout } from './Layout'

type HostProps = {
  host: Host | null // ログインしていなければ null
  connected: boolean // ログインしていて、Spotify の鍵が生きている
  session: Session | null
  shareUrl: string | null
  mentorUrl: string | null
  qrSvg: string | null
  qrImage: string | null
  message: string | null
}

const fmtDate = (ms: number) =>
  new Date(ms).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric' })

// どのホストの画面から送ったか。同じブラウザで別の人がログインし直したあと、開いたままの前の画面から
// その人のデータを変えないよう、サーバーが今ログインしている人と比べる
const HostField = (p: { id: string | undefined }) => <input type="hidden" name="host" value={p.id ?? ''} />

// ON/OFF を切り替えるだけのフォーム（JS なしでも動く）
const Toggle = (p: { action: string; on: boolean; label: string; note: string; host: string | undefined }) => (
  <form method="post" action={p.action} class="toggle-row">
    <HostField id={p.host} />
    <span>
      {p.label}
      <small class="muted">{p.note}</small>
    </span>
    <input type="hidden" name="value" value={p.on ? '0' : '1'} />
    <button class={p.on ? 'switch on' : 'switch'} aria-label={`${p.label}の切り替え`}>
      {p.on ? 'ON' : 'OFF'}
    </button>
  </form>
)

// リクエスト受付。今の状態は名前の横に出し、ボタンには押すとどうなるかを書く（ボタンの言葉が「今の状態」か「押した後」か迷わないように）
const AcceptingRow = (p: { on: boolean; host: string | undefined }) => (
  <form method="post" action="/host/session/accepting" class="toggle-row">
    <HostField id={p.host} />
    <span>
      <span class="state-line">
        リクエスト受付
        <span class="state">
          <span class={p.on ? 'dot on' : 'dot'}></span>
          {p.on ? '受付中' : '停止中'}
        </span>
      </span>
      <small class="muted">停止中は、共有 URL を開いても「受け付けていません」のページが出る</small>
    </span>
    <input type="hidden" name="value" value={p.on ? '0' : '1'} />
    <button class="switch">{p.on ? '停止する' : '再開する'}</button>
  </form>
)

export const HostPage = (p: HostProps) => (
  <Layout title="DJ Host" bodyClass="host">
    <main class="app">
      <header class="topbar">
        <span class="brand">
          <span class="dot on"></span>DJ Host
        </span>
      </header>

      {p.message && <p class="notice">{p.message}</p>}

      {!p.host || !p.connected ? (
        <section class="card stack">
          <h2>Spotify でログイン</h2>
          <p class="muted">再生と曲の追加は、ログインした Spotify アカウント（Premium）で行います。</p>
          <a class="button primary" href="/host/login">
            {/* Spotify 公式のアイコン（白の単色。形と色は変えない決まり） */}
            <img class="spotify-icon" src="/spotify-icon.svg" alt="" />
            Spotify でログイン
          </a>
        </section>
      ) : (
        p.session && (
          <div class="host-layout">
            <section class="card stack title-card">
              <h2>
                <label for="title">タイトル</label>
              </h2>
              <p class="muted">ゲスト画面の「DJ System」の横に出る名前です。空にすると何も出ません。</p>
              <form method="post" action="/host/session/title" class="copy-row">
                <HostField id={p.host?.id} />
                <input id="title" name="title" maxlength={30} value={p.session.title} placeholder="例: 学祭準備・ドライブ" />
                <button class="primary">保存</button>
              </form>
            </section>

            <section class="card stack share">
              <h2>共有</h2>
              <div class="qr">{raw(p.qrSvg ?? '')}</div>
              {p.qrImage && (
                <a class="button" href={p.qrImage} download="dj-system-qr.gif">
                  QR を画像で保存
                </a>
              )}
              <div class="copy-row">
                <input readonly value={p.shareUrl ?? ''} id="share-url" />
                <button type="button" class="ghost" data-copy="share-url">
                  コピー
                </button>
              </div>
              <button type="button" class="primary wide" data-share="share-url" hidden>
                LINE などで共有
              </button>
              <a class="button" href={`/s/${p.session.id}`} target="_blank">
                ゲスト画面を開く
              </a>
              {p.mentorUrl && (
                <>
                  <p class="muted">メンター用 URL（リクエスト曲を削除できます）</p>
                  <div class="copy-row">
                    <input readonly value={p.mentorUrl} id="mentor-url" />
                    <button type="button" class="ghost" data-copy="mentor-url">
                      コピー
                    </button>
                  </div>
                </>
              )}
            </section>

            <section class="card stack defaults" id="defaults">
              <div class="card-head">
                <h2>デフォルト曲</h2>
                <span class="muted" id="default-count"></span>
              </div>
              <p class="muted">リクエストがないときに流れる曲です。検索して追加し、準備ができたら流してください。流している途中で足した曲は、次に「最初から流す」を押したとき（または自動再開のとき）から入ります。</p>
              <form class="searchbar" id="default-search" role="search">
                <input type="search" id="dq" placeholder="追加する曲を検索" enterkeyhint="search" autocomplete="off" />
                <button type="submit" class="primary">検索</button>
              </form>
              <div class="results" id="default-results-box" hidden>
                <div class="results-head">
                  <h2 id="default-results-title">検索結果</h2>
                  <button type="button" class="ghost" id="default-results-close">
                    閉じる
                  </button>
                </div>
                <ul id="default-results" class="tracks"></ul>
              </div>
              <details class="import" id="import">
                <summary>
                  プレイリストからまとめて入れる
                  {/* Lucide の chevron-down（線アイコン） */}
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </summary>
                <p class="muted">選んだプレイリストの曲をデフォルト曲の最後に入れます。すでに入っている曲は飛ばします。プレイリストのほうは書き換えません。</p>
                <ul id="import-list" class="tracks">
                  <li class="empty">読み込み中…</li>
                </ul>
              </details>
              <p class="muted" id="default-status" role="status" aria-live="polite"></p>
              <ol id="default-list" class="tracks default-list">
                <li class="empty">読み込み中…</li>
              </ol>
              <form
                method="post"
                action="/host/session/play"
                data-confirm="デフォルト曲を最初から流しますか？"
                data-note="今流れている曲は、途中で切り替わります。"
                data-ok="流す"
              >
                <HostField id={p.host?.id} />
                <button class="primary wide">デフォルト曲を最初から流す</button>
              </form>
            </section>

            <section class="card stack settings">
              <h2>設定</h2>
              <AcceptingRow on={Boolean(p.session.accepting)} host={p.host?.id} />
              <Toggle
                action="/host/session/shuffle"
                on={Boolean(p.session.shuffle)}
                label="シャッフル"
                host={p.host?.id}
                note="デフォルト曲をばらばらの順で流す"
              />
              <Toggle
                action="/host/session/auto-resume"
                on={Boolean(p.session.auto_resume)}
                label="自動再開"
                host={p.host?.id}
                note="デフォルト曲を流し終えて止まったら最初から流し直す"
              />
              <form
                method="post"
                action="/host/session/renew"
                class="stack"
                data-confirm="共有 URL を作り直しますか？"
                data-note="今の URL と QR は使えなくなり、開いている人も入れなくなります。まだ流れていないリクエストの名前も出なくなります。"
                data-ok="作り直す"
              >
                <HostField id={p.host?.id} />
                <button class="danger wide">共有 URL を作り直す</button>
                <small class="muted">前の URL と QR は使えなくなります。デフォルト曲はそのまま残ります</small>
              </form>
              <p class="muted">
                Spotify のアカウント:{' '}
                {p.host.display_name && p.host.display_name !== p.host.id ? `${p.host.display_name}（${p.host.id}）` : p.host.id}
              </p>
              <p class="muted">
                Spotify の連携日: {p.host.authorized_at ? fmtDate(p.host.authorized_at) : '—'}（6か月で切れるので、その前に連携し直す）
              </p>
              <a class="button" href="/host/login">
                <img class="spotify-icon" src="/spotify-icon.svg" alt="" />
                Spotify と連携し直す
              </a>
              <form method="post" action="/host/logout">
                <HostField id={p.host?.id} />
                <button class="ghost wide">ログアウト</button>
              </form>
            </section>
          </div>
        )
      )}
    </main>

    <dialog id="confirm-dialog" class="msg-dialog">
      <form method="dialog">
        <h2 id="confirm-title"></h2>
        <p class="muted" id="confirm-note"></p>
        <div class="actions">
          <button type="button" id="confirm-cancel" class="ghost">やめる</button>
          <button value="ok" id="confirm-ok" class="primary"></button>
        </div>
      </form>
    </dialog>
    <script src="/host.js" data-host={p.host?.id} defer></script>
  </Layout>
)
