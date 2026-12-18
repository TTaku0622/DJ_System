import { Hono, type Context } from 'hono'
import { deleteCookie, getCookie, getSignedCookie, setCookie, setSignedCookie } from 'hono/cookie'
import qrcode from 'qrcode-generator'
import { activeSession, addDefaultTracks, addRequest, defaultTracks, hostSession, invalidatePlayback, playback, removeRequest, Session, startDefaults, stateView, syncSession } from './player'
import { api, authorizeUrl, Env, Host, login, myPlaylists, playlistTracks, searchTracks, SpotifyError, toTrack } from './spotify'
import { GuestPage } from './views/Guest'
import { HostPage } from './views/Host'
import { MessagePage } from './views/Layout'

type AppEnv = { Bindings: Env; Variables: { session: Session; host: Host | null } }
const app = new Hono<AppEnv>()

const base64url = (buf: Uint8Array) => btoa(String.fromCharCode(...buf)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const randomId = (bytes: number) => base64url(crypto.getRandomValues(new Uint8Array(bytes)))

// メンター用 URL（リクエスト曲の削除）は止めてある。true にすると、ホスト画面の URL・削除ページ・削除 API がそろって戻る
const MENTOR_ENABLED = false

// メンター用 URL の鍵。共有 URL ごとに決まり（作り直すと変わる）、SESSION_SECRET を知らないと作れない
const mentorKey = async (env: Env, sessionId: string) => {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`mentor:${sessionId}`))).slice(0, 16))
}
const isMentor = async (env: Env, sessionId: string, given: string | undefined) => {
  if (!MENTOR_ENABLED || !given || !env.SESSION_SECRET) return false
  const [a, b] = [given, await mentorKey(env, sessionId)].map((s) => new TextEncoder().encode(s))
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b)
}

// TryCloudflare 経由でも共有 URL が正しくなるよう、転送元のホスト名を優先する
const baseUrl = (c: Context<AppEnv>) => {
  if (c.env.APP_BASE_URL) return c.env.APP_BASE_URL.replace(/\/$/, '')
  const url = new URL(c.req.url)
  const host = c.req.header('x-forwarded-host') ?? c.req.header('host') ?? url.host
  const proto = c.req.header('x-forwarded-proto') ?? url.protocol.replace(':', '')
  return `${proto}://${host}`
}

const isHttps = (c: Context) => new URL(c.req.url).protocol === 'https:'

const isTrackUri = (v: unknown): v is string => typeof v === 'string' && /^spotify:track:[A-Za-z0-9]{22}$/.test(v)

// ---- ホスト（Spotify でログインした人） ----

// ログインした人の Spotify のユーザー ID を、署名つきの cookie で覚えている
const currentHost = async (c: Context<AppEnv>): Promise<Host | null> => {
  const id = await getSignedCookie(c, c.env.SESSION_SECRET, 'host')
  return id ? c.env.DB.prepare('SELECT * FROM hosts WHERE id = ?').bind(id).first<Host>() : null
}

// ホスト画面でしか使わない（下のミドルウェアでログイン済みを確かめてある）
const hostOf = (c: Context<AppEnv>) => c.get('host')!

app.get('/', (c) => c.html(<MessagePage title="DJ" message="共有された URL から開いてください。" />))

// cookie に署名する鍵が無いと、ログインした瞬間に落ちて何度やっても入れない。入れ忘れに気づけるよう先に止める
const NO_SECRET = 'SESSION_SECRET が入っていません。README の「本番」の手順で npx wrangler secret put SESSION_SECRET をしてください'

// ログインしていなくても開けるのは、ホスト画面（ログインの案内が出る）とログインだけ
app.use('/host/*', async (c, next) => {
  if (!c.env.SESSION_SECRET) return c.text(NO_SECRET, 500)
  const host = await currentHost(c)
  c.set('host', host)
  const isApi = c.req.path.startsWith('/host/api/')
  if (!host && c.req.path !== '/host' && c.req.path !== '/host/login') {
    return isApi ? c.json({ error: 'ログインし直してください' }, 401) : c.redirect('/host')
  }
  // 同じブラウザで別の人がログインし直したあと、開いたままの前の画面から、今ログインしている人のデータを変えさせない。
  // ログアウトも照合する（よそのサイトのフォームから勝手にログアウトさせられないように）
  if (host && c.req.method === 'POST') {
    const from = isApi ? c.req.header('x-host') : (await c.req.formData().catch(() => null))?.get('host')
    if (from !== host.id) {
      const msg = '別のアカウントでログインし直されていたので、画面を開き直しました。もう一度操作してください'
      return isApi ? c.json({ error: msg }, 409) : c.redirect('/host?msg=' + encodeURIComponent(msg))
    }
  }
  return next()
})

// 共有中のセッションがなければ作る。設定（シャッフル・自動再開・タイトル・リクエスト受付）は前回（直前に閉じたもの）から引き継ぐ。
// 作った順で選ぶと、claim-legacy.sh が閉じたログイン時の使い捨ての URL（前の URL より後に作られた）を選んでしまう。
// 最後に再生を見た時刻と端末も引き継ぐ（URL を作り直した直後、ゲストが誰も開いていなくても Cron が見張れるように）
async function ensureSession(env: Env, hostId: string): Promise<Session> {
  const active = await hostSession(env, hostId)
  if (active) return active
  const last = await env.DB.prepare(
    'SELECT shuffle, auto_resume, accepting, title, last_seen_playing_at, last_device_id FROM sessions WHERE host_id = ? ORDER BY ended_at DESC LIMIT 1',
  ).bind(hostId).first<Pick<Session, 'shuffle' | 'auto_resume' | 'accepting' | 'title' | 'last_seen_playing_at' | 'last_device_id'>>()
  // playlist_id / playlist_name は以前プレイリストを使っていたころの列。今は使わない。
  // 同時に開かれて先に作られていたら（共有中は1人1つの決まりで）入らないので、そちらを使う
  await env.DB.prepare(
    `INSERT OR IGNORE INTO sessions (id, host_id, playlist_id, playlist_name, shuffle, auto_resume, accepting, title, last_seen_playing_at, last_device_id, created_at)
     VALUES (?, ?, '', '', ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(randomId(16), hostId, last?.shuffle ?? 0, last?.auto_resume ?? 1, last?.accepting ?? 1, last?.title ?? '', last?.last_seen_playing_at ?? null,
    last?.last_device_id ?? null, Date.now()).run()
  return (await hostSession(env, hostId))!
}

app.get('/host', async (c) => {
  const host = c.get('host')
  const connected = Boolean(host?.refresh_token)
  let message = c.req.query('msg') ?? (host && !connected ? 'Spotify の連携が切れました。ログインし直してください' : null)
  let session: Session | null = null
  if (host && connected) {
    session = await ensureSession(c.env, host.id).catch((e) => {
      message = `準備できませんでした（${e.message}）`
      return null
    })
  }
  let shareUrl: string | null = null
  let mentorUrl: string | null = null
  let qrSvg: string | null = null
  let qrImage: string | null = null
  if (session) {
    shareUrl = `${baseUrl(c)}/s/${session.id}`
    if (MENTOR_ENABLED) mentorUrl = `${shareUrl}/m/${await mentorKey(c.env, session.id)}`
    const qr = qrcode(0, 'M')
    qr.addData(shareUrl)
    qr.make()
    qrSvg = qr.createSvgTag({ cellSize: 8, margin: 2, scalable: true })
    qrImage = qr.createDataURL(16, 4) // 保存用（GIF）。余白は QR の決まりどおり4マス
  }
  return c.html(
    <HostPage
      host={host}
      connected={connected}
      session={session}
      shareUrl={shareUrl}
      mentorUrl={mentorUrl}
      qrSvg={qrSvg}
      qrImage={qrImage}
      message={message}
    />,
  )
})

app.get('/host/login', (c) => {
  const state = randomId(16)
  // Spotify からの戻りはサイトをまたぐ遷移なので Lax にする
  setCookie(c, 'oauth_state', state, { httpOnly: true, sameSite: 'Lax', secure: isHttps(c), path: '/', maxAge: 600 })
  return c.redirect(authorizeUrl(c.env, `${baseUrl(c)}/callback`, state))
})

// Spotify から戻ってきたところ。state の cookie で、自分で始めたログインだけを受け付ける
// （よそのサイトから別の人のアカウントでログインさせられないように）
app.get('/callback', async (c) => {
  if (!c.env.SESSION_SECRET) return c.text(NO_SECRET, 500)
  const state = getCookie(c, 'oauth_state')
  deleteCookie(c, 'oauth_state', { path: '/' })
  const code = c.req.query('code')
  if (!state || state !== c.req.query('state') || !code) {
    return c.html(<MessagePage title="ログインできませんでした" message="もう一度ホスト画面からやり直してください。" />, 400)
  }
  let hostId: string
  try {
    // ログインを始めたときと同じ戻り先を渡す（TryCloudflare 経由なら https://…trycloudflare.com/callback）
    hostId = await login(c.env, code, `${baseUrl(c)}/callback`)
  } catch (e) {
    if (!(e instanceof SpotifyError)) throw e
    console.error('spotify login failed', e)
    const reason = e.status === 403
      ? 'このアカウントは Spotify に断られました。User Management に登録されているか確かめてください'
      : `Spotify でエラーが起きました（${e.status}）。少し待ってもう一度試してください`
    return c.redirect('/host?msg=' + encodeURIComponent(`ログインできませんでした。${reason}`))
  }
  // Lax: Spotify から戻ったときも送られる。よそのサイトからの POST には付かないのでホスト操作は送らせられない
  await setSignedCookie(c, 'host', hostId, c.env.SESSION_SECRET, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isHttps(c),
    path: '/',
    maxAge: 60 * 60 * 24 * 90,
  })
  invalidatePlayback(hostId)
  return c.redirect('/host?msg=' + encodeURIComponent('ログインしました'))
})

app.post('/host/logout', (c) => {
  deleteCookie(c, 'host', { path: '/' })
  return c.redirect('/host')
})

app.post('/host/session/play', async (c) => {
  const host = hostOf(c)
  const session = await hostSession(c.env, host.id)
  if (!session) return c.redirect('/host')
  let msg = 'デフォルト曲を流しました'
  try {
    invalidatePlayback(host.id)
    const pb = await playback(c.env, host.id)
    await startDefaults(c.env, session, pb.deviceId ?? session.last_device_id)
    // 手で流したときだけ Cron が見張る対象に入れる（ゲストが誰も画面を開いていなくても、流し終えたら流し直せるように）。
    // 自動再開のたびに書くと、鳴らないまま「10分以上止まっていたら触らない」が効かず、一晩じゅう流し直し続ける
    await c.env.DB.prepare('UPDATE sessions SET last_seen_playing_at = ? WHERE id = ?').bind(Date.now(), session.id).run()
  } catch (e) {
    if (e instanceof Error && e.message === 'NO_DEFAULTS') msg = 'デフォルト曲がまだありません。曲を追加してから押してください'
    else if (e instanceof SpotifyError && e.reason === 'NOT_CONNECTED') msg = 'Spotify の連携が切れています。連携し直してください'
    else if (e instanceof SpotifyError && e.status === 429) msg = '混み合っています。少し待ってから、もう一度押してください'
    else msg = '再生できませんでした。Spotify アプリを開いてどれか1曲流してから、もう一度押してください'
  }
  return c.redirect('/host?msg=' + encodeURIComponent(msg))
})

app.post('/host/session/auto-resume', async (c) => {
  const form = await c.req.formData()
  await c.env.DB.prepare('UPDATE sessions SET auto_resume = ? WHERE host_id = ? AND ended_at IS NULL')
    .bind(form.get('value') === '1' ? 1 : 0, hostOf(c).id).run()
  return c.redirect('/host')
})

app.post('/host/session/accepting', async (c) => {
  const form = await c.req.formData()
  await c.env.DB.prepare('UPDATE sessions SET accepting = ? WHERE host_id = ? AND ended_at IS NULL')
    .bind(form.get('value') === '1' ? 1 : 0, hostOf(c).id).run()
  return c.redirect('/host')
})

app.post('/host/session/shuffle', async (c) => {
  const form = await c.req.formData()
  const on = form.get('value') === '1'
  const host = hostOf(c)
  await c.env.DB.prepare('UPDATE sessions SET shuffle = ? WHERE host_id = ? AND ended_at IS NULL').bind(on ? 1 : 0, host.id).run()
  // 再生中ならすぐ反映する。端末がなければ次に流すときに反映される
  await api(c.env, host.id, 'PUT', `/me/player/shuffle?state=${on}`).catch(() => {})
  invalidatePlayback(host.id)
  return c.redirect('/host')
})

app.post('/host/session/title', async (c) => {
  const form = await c.req.formData()
  const title = String(form.get('title') ?? '').trim().slice(0, 30)
  await c.env.DB.prepare('UPDATE sessions SET title = ? WHERE host_id = ? AND ended_at IS NULL').bind(title, hostOf(c).id).run()
  return c.redirect('/host?msg=' + encodeURIComponent(title ? `タイトルを「${title}」にしました` : 'タイトルを消しました'))
})

// 今の URL を無効にして新しい URL にする（デフォルト曲はそのまま）
app.post('/host/session/renew', async (c) => {
  await c.env.DB.prepare('UPDATE sessions SET ended_at = ? WHERE host_id = ? AND ended_at IS NULL').bind(Date.now(), hostOf(c).id).run()
  return c.redirect('/host?msg=' + encodeURIComponent('新しい URL にしました。前の URL は使えません'))
})

// ---- ホスト: デフォルト曲（紐付けプレイリストの中身）の編集 ----

app.use('/host/api/*', async (c, next) => {
  // JSON 以外は受け付けない（よそのサイトのフォームから勝手に書き換えさせないため）
  if (c.req.method === 'POST' && !c.req.header('content-type')?.startsWith('application/json')) {
    return c.json({ error: 'bad request' }, 400)
  }
  const session = await hostSession(c.env, hostOf(c).id)
  if (!session) return c.json({ error: 'セッションがありません' }, 404)
  c.set('session', session)
  return next()
})

app.get('/host/api/default', async (c) => c.json({ tracks: await defaultTracks(c.env, hostOf(c).id) }))

app.get('/host/api/search', async (c) => {
  const q = (c.req.query('q') ?? '').trim().slice(0, 100)
  if (!q) return c.json({ tracks: [] })
  return c.json({ tracks: await searchTracks(c.env, hostOf(c).id, q) })
})

app.post('/host/api/default', async (c) => {
  const body = await c.req.json<{ uri?: unknown }>().catch(() => ({}) as { uri?: unknown })
  if (!isTrackUri(body.uri)) return c.json({ error: 'bad track' }, 400)
  // 曲名などは Spotify から取り直す（1曲ずつの取得は 2026-02 以降も使える）
  const host = hostOf(c)
  const track = toTrack(await api(c.env, host.id, 'GET', `/tracks/${body.uri.split(':')[2]}?market=JP`))
  if (!track) return c.json({ error: 'bad track' }, 400)
  const added = await addDefaultTracks(c.env, host.id, [track])
  return c.json({ added })
})

// まとめて入れる元のプレイリスト（読むだけで、Spotify 側は書き換えない）
app.get('/host/api/playlists', async (c) => c.json({ playlists: await myPlaylists(c.env, hostOf(c).id) }))

// 選んだプレイリストの曲を、デフォルト曲の末尾にまとめて入れる。すでに入っている曲は飛ばす
app.post('/host/api/default/import', async (c) => {
  const body = await c.req.json<{ playlistId?: unknown }>().catch(() => ({}) as { playlistId?: unknown })
  const from = body.playlistId
  if (typeof from !== 'string' || !/^[A-Za-z0-9]{22}$/.test(from)) return c.json({ error: 'bad playlist' }, 400)
  // ローカルファイルの曲（spotify:local:...）は Spotify から流せないので除く
  const host = hostOf(c)
  const source = (await playlistTracks(c.env, host.id, from, 500)).filter((t) => isTrackUri(t.uri))
  const unique = [...new Map(source.map((t) => [t.uri, t])).values()]
  const added = await addDefaultTracks(c.env, host.id, unique)
  return c.json({ added, skipped: unique.length - added })
})

app.post('/host/api/default/remove', async (c) => {
  const body = await c.req.json<{ id?: unknown }>().catch(() => ({}) as { id?: unknown })
  if (typeof body.id !== 'number') return c.json({ error: 'bad track' }, 400)
  // 自分の曲だけ消せる（ほかのホストの曲の番号を送られても消さない）
  await c.env.DB.prepare('DELETE FROM default_tracks WHERE id = ? AND host_id = ?').bind(body.id, hostOf(c).id).run()
  return c.json({ ok: true })
})

// ---- ゲスト ----

const ended = (c: Context) =>
  c.html(<MessagePage title="このセッションは終了しました" message="ホストから新しい URL をもらってください。" />, 404)

app.get('/s/:id', async (c) => {
  const session = await activeSession(c.env, c.req.param('id'))
  if (!session) return ended(c)
  // 受付を止めている間は、ゲスト画面の代わりにこのページを出す（URL はそのまま。ON に戻ると closed.js が開き直す）
  if (!session.accepting) return c.html(<MessagePage title="現在リクエストを受け付けていません" script="/closed.js" />)
  return c.html(<GuestPage session={session} />)
})

// メンター用: ゲスト画面に、リクエストを消すボタンが付く
app.get('/s/:id/m/:key', async (c) => {
  const session = await activeSession(c.env, c.req.param('id'))
  const key = c.req.param('key')
  if (!session || !(await isMentor(c.env, session.id, key))) return ended(c)
  return c.html(<GuestPage session={session} mentorKey={key} />)
})

app.use('/api/s/:id/*', async (c, next) => {
  const session = await activeSession(c.env, c.req.param('id'))
  if (!session) return c.json({ error: 'ended' }, 404)
  c.set('session', session)
  return next()
})

app.get('/api/s/:id/state', async (c) => {
  try {
    const { v, endsInMs, view } = await stateView(c.env, c.get('session'))
    // 画面が持っている内容と同じなら、中身は送らない
    return c.json(c.req.query('v') === v ? { v, endsInMs } : { v, endsInMs, ...view })
  } catch (e) {
    // 混み合い（429）は onError に任せる
    if (!(e instanceof SpotifyError) || e.status === 429) throw e
    console.error(e)
    return c.json({ error: 'ホストの Spotify につながりません' }, 502)
  }
})

app.get('/api/s/:id/search', async (c) => {
  const q = (c.req.query('q') ?? '').trim().slice(0, 100)
  if (!q) return c.json({ tracks: [] })
  return c.json({ tracks: await searchTracks(c.env, c.get('session').host_id, q) })
})

// 絵文字の途中で切れないよう、1文字ずつ数えて切る
const clean = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? [...v.trim()].slice(0, max).join('') : null)

// 全員の画面に出るので、Spotify の画像だけを受け付ける
const cleanImage = (v: unknown) => (typeof v === 'string' && /^https:\/\/[\w.-]+\.(scdn\.co|spotifycdn\.com)\/[\w./-]+$/.test(v) ? v : '')

app.post('/api/s/:id/requests', async (c) => {
  // JSON 以外は受け付けない（よそのサイトのフォームから勝手に追加させないため）
  if (!c.req.header('content-type')?.startsWith('application/json')) return c.json({ error: 'bad request' }, 400)
  if (!c.get('session').accepting) return c.json({ error: '現在リクエストを受け付けていません' }, 403)
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>)
  const uri = body.uri
  if (!isTrackUri(uri)) return c.json({ error: 'bad track' }, 400)
  const name = clean(body.name, 200) ?? ''
  try {
    const result = await addRequest(c.env, c.get('session'), {
      uri,
      name,
      artist: clean(body.artist, 200) ?? '',
      image: cleanImage(body.image),
      nickname: clean(body.nickname, 20),
      comment: clean(body.comment, 60),
    })
    if (result.duplicate) {
      const when = result.ahead === 0 ? '次に流れます' : `あと${result.ahead}曲のあとに流れます`
      const message = result.duplicate === 'playing' ? 'は今流れています' : `はもう入っています・${when}`
      return c.json({ error: `「${name}」${message}`, duplicate: result.duplicate }, 409)
    }
    return c.json(result)
  } catch (e) {
    if (e instanceof SpotifyError && (e.status === 404 || e.reason === 'NO_ACTIVE_DEVICE')) {
      return c.json({ error: '今は追加できません（ホストの Spotify が再生中ではありません）' }, 409)
    }
    throw e
  }
})

app.post('/api/s/:id/remove', async (c) => {
  if (!c.req.header('content-type')?.startsWith('application/json')) return c.json({ error: 'bad request' }, 400)
  const session = c.get('session')
  if (!(await isMentor(c.env, session.id, c.req.header('x-mentor-key')))) {
    return c.json({ error: 'メンター用の URL から開き直してください' }, 403)
  }
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>)
  if (!Number.isSafeInteger(body.id)) return c.json({ error: 'bad request' }, 400)
  await removeRequest(c.env, session, body.id as number)
  return c.json({ ok: true })
})

app.onError((e, c) => {
  console.error(e)
  if (e instanceof SpotifyError && e.status === 429) return c.json({ error: '混み合っています。少し待ってください' }, 429)
  if (c.req.path.startsWith('/api/') && e instanceof SpotifyError) {
    const error = e.reason === 'NOT_CONNECTED' ? 'ホストの Spotify 連携が切れています' : 'ホストの Spotify につながりません'
    return c.json({ error }, 502)
  }
  // ホスト画面には原因が分かるよう Spotify の理由も出す
  if (c.req.path.startsWith('/host/api/') && e instanceof SpotifyError) {
    return c.json({ error: `Spotify でエラーが起きました（${e.status} ${e.reason}）` }, 500)
  }
  if (c.req.path.startsWith('/api/') || c.req.path.startsWith('/host/api/')) return c.json({ error: 'エラーが起きました' }, 500)
  return c.html(<MessagePage title="エラー" message={e.message} />, 500)
})

export default {
  fetch: app.fetch,
  // ゲストが誰も画面を開いていなくても、止まったデフォルト曲を流し直せるように
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        // 連携が生きているホストの共有中のセッションを、毎分ぜんぶ見る（1ホスト1つ）。Spotify アプリ側で流し始めて
        // ゲストが誰も開いていなくても見張れるように。ホストは多くても6人（Spotify の開発モードの上限）なので1分に6回まで
        const { results } = await env.DB.prepare(
          `SELECT s.* FROM sessions s JOIN hosts h ON h.id = s.host_id WHERE s.ended_at IS NULL AND h.refresh_token IS NOT NULL`,
        ).all<Session>()
        await Promise.all(
          // 1人の失敗でほかのホストの自動再開が止まらないよう、ホストごとに失敗を受け止める
          results.map((s) => playback(env, s.host_id).then((pb) => syncSession(env, s, pb)).catch((e) => console.error('cron failed', e))),
        )
      })().catch((e) => console.error('cron failed', e)),
    )
  },
} satisfies ExportedHandler<Env>
