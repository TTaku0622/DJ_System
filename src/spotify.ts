// Spotify Web API との通信。トークン（その人の Spotify を操作する鍵）はホストごとに D1 の hosts に保存する
import { Shared } from './shared'

export type Env = {
  DB: D1Database
  SPOTIFY_CLIENT_ID: string
  SPOTIFY_CLIENT_SECRET: string
  SESSION_SECRET: string // ログインの cookie に署名する長いランダム文字列
  APP_BASE_URL?: string
}

export type Track = {
  uri: string
  name: string
  artist: string
  image: string
  durationMs: number
}

// ホスト＝Spotify でログインした人。id は Spotify のユーザー ID。鍵が null なら連携が切れている
export type Host = {
  id: string
  display_name: string
  access_token: string | null
  refresh_token: string | null
  expires_at: number | null
  authorized_at: number | null
  created_at: number
}

export class SpotifyError extends Error {
  // retryAfter: 混み合い（429）のとき、Spotify が待つように言ってきた秒数
  constructor(public status: number, public reason: string, public retryAfter = 0) {
    super(`Spotify ${status} ${reason}`)
  }
}

const API = 'https://api.spotify.com/v1'
const SCOPES = [
  'playlist-read-private',
  'playlist-read-collaborative',
  'playlist-modify-private',
  'playlist-modify-public',
  'user-read-currently-playing',
  'user-read-playback-state',
  'user-modify-playback-state',
].join(' ')

export function authorizeUrl(env: Env, redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: env.SPOTIFY_CLIENT_ID,
    scope: SCOPES,
    redirect_uri: redirectUri,
    state,
    // 同じブラウザで別の人がログインできるよう、毎回 Spotify の確認画面を出す（「別のアカウント」を選べる）
    show_dialog: 'true',
  })
  return `https://accounts.spotify.com/authorize?${params}`
}

// 応答が来ないまま待ち続けないよう、8秒で見切る
async function request(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(8000) })
  } catch (e) {
    throw new SpotifyError(504, e instanceof Error ? e.name : 'UNREACHABLE')
  }
}

async function tokenRequest(env: Env, body: Record<string, string>): Promise<Response> {
  return request('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`)}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(body),
  })
}

// 1人用だったころのデータの引き継ぎ: claimed 引き継いだ / skip 引き継ぐものが無い・別の人 / failed 確かめられなかった
export type LegacyClaim = 'claimed' | 'skip' | 'failed'

// ログイン（＝連携）。その人の Spotify を操作する鍵を保存し、ホストの ID（Spotify のユーザー ID）を返す
export async function login(env: Env, code: string, redirectUri: string): Promise<{ id: string; legacy: LegacyClaim }> {
  const res = await tokenRequest(env, { grant_type: 'authorization_code', code, redirect_uri: redirectUri })
  if (!res.ok) throw new SpotifyError(res.status, await res.text())
  const json = await res.json<{ access_token: string; refresh_token: string; expires_in: number }>()
  // User Management に登録されていない人も、ログインと許可まではできてしまう（API を呼んだ時点で 403）。
  // 保存する前に実際に使えるか確かめる
  const me = await request(`${API}/me`, { headers: { Authorization: `Bearer ${json.access_token}` } })
  if (!me.ok) throw new SpotifyError(me.status, 'NOT_USABLE')
  const { id, display_name } = await me.json<{ id: string; display_name: string | null }>()
  const now = Date.now()
  await env.DB.prepare(
    `INSERT INTO hosts (id, display_name, access_token, refresh_token, expires_at, authorized_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET display_name = excluded.display_name, access_token = excluded.access_token,
       refresh_token = excluded.refresh_token, expires_at = excluded.expires_at, authorized_at = excluded.authorized_at`,
  ).bind(id, display_name ?? '', json.access_token, json.refresh_token, now + json.expires_in * 1000, now, now).run()
  const legacy = await claimLegacy(env, id).catch((e): LegacyClaim => {
    console.error('legacy claim failed', e)
    return 'failed'
  })
  return { id, legacy }
}

// 1人用だったころのデータ（host_id が ''）を、そのとき連携していた Spotify アカウントでログインした人に引き継ぐ。
// 確かめられなかったとき（failed）は host_token を残すので、次にログインしたときにもう一度試す
async function claimLegacy(env: Env, hostId: string): Promise<LegacyClaim> {
  const old = await env.DB.prepare('SELECT access_token, refresh_token, expires_at FROM host_token WHERE id = 1')
    .first<{ access_token: string; refresh_token: string; expires_at: number }>()
  if (!old) return 'skip'
  let token = old.access_token
  if (old.expires_at < Date.now() + 60_000) {
    const res = await tokenRequest(env, { grant_type: 'refresh_token', refresh_token: old.refresh_token })
    // 400（invalid_grant）は前の連携が失効していて、もう誰のものか確かめられない
    // shortcut: そのときは前のデータを引き継がずに残す。要るなら D1 で host_id を手で書き換える
    if (res.status === 400) return 'skip'
    if (!res.ok) return 'failed'
    const json = await res.json<{ access_token: string; refresh_token?: string; expires_in: number }>()
    token = json.access_token
    // Spotify が鍵を入れ替えると古い鍵は使えなくなる。保存し直さないと、次に試せなくなる
    await env.DB.prepare('UPDATE host_token SET access_token = ?, refresh_token = ?, expires_at = ? WHERE id = 1')
      .bind(token, json.refresh_token ?? old.refresh_token, Date.now() + json.expires_in * 1000).run()
  }
  const res = await request(`${API}/me`, { headers: { Authorization: `Bearer ${token}` } })
  // 混み合い（429）と Spotify 側の不調（5xx）だけ、あとで試し直せる。403（User Management から外れた）などは何度試しても同じ
  if (!res.ok) return res.status === 429 || res.status >= 500 ? 'failed' : 'skip'
  if ((await res.json<{ id: string }>()).id !== hostId) return 'skip'
  const now = Date.now()
  await env.DB.batch([
    // 引き継ぐ前に自分のセッションができていたら（前の引き継ぎに失敗して、新しい URL を配ったあと）、
    // 画面に出ているそちらを残して前の URL を閉じる。共有中の URL は1つにする（自動再開が2回動かないように）
    env.DB.prepare(
      `UPDATE sessions SET ended_at = ? WHERE host_id = '' AND ended_at IS NULL
       AND EXISTS (SELECT 1 FROM sessions WHERE host_id = ? AND ended_at IS NULL)`,
    ).bind(now, hostId),
    env.DB.prepare(`UPDATE sessions SET host_id = ? WHERE host_id = ''`).bind(hostId),
    // 自分ですでに入れていた曲と重なる分は、引き継がずに残す
    env.DB.prepare(`UPDATE OR IGNORE default_tracks SET host_id = ? WHERE host_id = ''`).bind(hostId),
    env.DB.prepare('DELETE FROM host_token WHERE id = 1'),
  ])
  console.log('legacy data claimed')
  return 'claimed'
}

type Tokens = Pick<Host, 'access_token' | 'refresh_token' | 'expires_at'>

const readToken = (env: Env, hostId: string) =>
  env.DB.prepare('SELECT access_token, refresh_token, expires_at FROM hosts WHERE id = ?').bind(hostId).first<Tokens>()

// 期限切れのときに何人も同時に開いていても、更新はホストごとに1回にまとめる
const refreshing = new Map<string, Shared<string>>()

async function accessToken(env: Env, hostId: string): Promise<string> {
  const row = await readToken(env, hostId)
  const refresh = row?.refresh_token
  if (!row || !refresh) throw new SpotifyError(401, 'NOT_CONNECTED')
  if (row.access_token && (row.expires_at ?? 0) > Date.now() + 60_000) return row.access_token
  let shared = refreshing.get(hostId)
  if (!shared) refreshing.set(hostId, (shared = new Shared<string>()))
  return shared.run(() => refreshToken(env, hostId, refresh))
}

async function refreshToken(env: Env, hostId: string, refresh: string): Promise<string> {
  const res = await tokenRequest(env, { grant_type: 'refresh_token', refresh_token: refresh })
  if (!res.ok) {
    const err = await res.json<{ error?: string }>().catch(() => ({ error: undefined }))
    if (err.error === 'invalid_grant') {
      // Cron など別の処理が先に更新して鍵が入れ替わっただけなら、連携は切らずに新しい鍵を使う
      const latest = await readToken(env, hostId)
      if (latest?.refresh_token && latest.refresh_token !== refresh && latest.access_token && (latest.expires_at ?? 0) > Date.now() + 60_000) {
        return latest.access_token
      }
      // 本当に失効した（初回認可から6か月）→ ログインし直してもらう。データは残し、鍵だけ消す。
      // その間にログインし直されていたら消さない
      await env.DB.prepare('UPDATE hosts SET access_token = NULL, refresh_token = NULL, expires_at = NULL WHERE id = ? AND refresh_token = ?')
        .bind(hostId, refresh).run()
      throw new SpotifyError(401, 'NOT_CONNECTED')
    }
    throw new SpotifyError(res.status, err.error ?? 'token refresh failed')
  }
  const json = await res.json<{ access_token: string; refresh_token?: string; expires_in: number }>()
  console.log('spotify token refreshed', { rotated: Boolean(json.refresh_token && json.refresh_token !== refresh) })
  // 更新中にログインし直されていたら、新しい鍵を古い鍵で上書きしない
  await env.DB.prepare('UPDATE hosts SET access_token = ?, refresh_token = ?, expires_at = ? WHERE id = ? AND refresh_token = ?')
    .bind(json.access_token, json.refresh_token ?? refresh, Date.now() + json.expires_in * 1000, hostId, refresh)
    .run()
  return json.access_token
}

export async function api<T = any>(env: Env, hostId: string, method: string, path: string, body?: unknown): Promise<T | null> {
  const token = await accessToken(env, hostId)
  const res = await request(API + path, {
    method,
    // ja を付けると曲名・アーティスト名が日本語表記で返る（付けないと「Kenshi Yonezu」など）
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Accept-Language': 'ja' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) {
    let reason = ''
    try {
      const json = await res.json<{ error?: { reason?: string; message?: string } }>()
      reason = json.error?.reason ?? json.error?.message ?? ''
    } catch {}
    throw new SpotifyError(res.status, reason, Number(res.headers.get('retry-after')) || 0)
  }
  // 再生操作系は本文が空か、JSON でない文字列のことがある（キュー追加は ID のような文字列が返る）
  const text = await res.text()
  try {
    return text ? (JSON.parse(text) as T) : null
  } catch {
    return null
  }
}

export function toTrack(item: any): Track | null {
  if (!item || item.type !== 'track') return null
  const images: { url: string }[] = item.album?.images ?? []
  return {
    uri: item.uri,
    name: item.name,
    artist: (item.artists ?? []).map((a: { name: string }) => a.name).join(', '),
    image: (images[1] ?? images[0])?.url ?? '',
    durationMs: item.duration_ms ?? 0,
  }
}

export async function searchTracks(env: Env, hostId: string, q: string): Promise<Track[]> {
  // 2026-02 の変更で limit の上限は10。market=from_token は user-read-private の許可が要る（無いと 403）ので日本に固定する
  const params = new URLSearchParams({ q, type: 'track', limit: '10', market: 'JP' })
  const json = await api(env, hostId, 'GET', `/search?${params}`)
  return (json?.tracks?.items ?? []).map(toTrack).filter((t: Track | null): t is Track => t !== null)
}

export type Playlist = { id: string; name: string; image: string; total: number }

// 中身を読めるのは自分が所有者か共同編集者のプレイリストだけなので、それ以外は除く
export async function myPlaylists(env: Env, hostId: string): Promise<Playlist[]> {
  const json = await api(env, hostId, 'GET', '/me/playlists?limit=50')
  return (json?.items ?? [])
    .filter((p: any) => p && (p.owner?.id === hostId || p.collaborative))
    .map((p: any) => ({
      id: p.id,
      name: p.name,
      image: p.images?.at(-1)?.url ?? '',
      total: p.items?.total ?? p.tracks?.total ?? 0,
    }))
}

// プレイリストの中身。2026-02 の変更で1回50件まで、各要素の曲は item（旧 track）に入る
export async function playlistTracks(env: Env, hostId: string, playlistId: string, max = 200): Promise<Track[]> {
  const tracks: Track[] = []
  for (let offset = 0; offset < max; offset += 50) {
    const json = await api(env, hostId, 'GET', `/playlists/${playlistId}/items?limit=50&offset=${offset}&market=JP`)
    for (const it of json?.items ?? []) {
      const t = toTrack(it?.item ?? it?.track)
      if (t) tracks.push(t)
    }
    if (!json?.next) break
  }
  return tracks
}
