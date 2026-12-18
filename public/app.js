// ゲスト画面: 再生状態の取得・検索・リクエスト追加
const root = document.querySelector('[data-session]')
const API = `/api/s/${root.dataset.session}`
const $ = (id) => document.getElementById(id)
const NICK_KEY = 'dj.nickname'

const store = {
  get(key) { try { return localStorage.getItem(key) ?? '' } catch { return '' } },
  set(key, value) { try { localStorage.setItem(key, value) } catch {} },
}

// サーバーが返した文だけを画面に出す（通信エラーの英語の文や、JSON でないエラー画面の中身は出さない）
class ServerError extends Error {}
async function call(path, options) {
  const res = await fetch(API + path, options)
  const json = await res.json().catch(() => null)
  if (!res.ok || !json) throw Object.assign(new ServerError(json?.error ?? ''), { duplicate: json?.duplicate })
  return json
}
const shown = (err, fallback) => (err instanceof ServerError && err.message) || fallback

// 文字列はすべて textContent で入れる（曲名やコメントに HTML が入っていても安全）
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v
    else if (k === 'text') node.textContent = v
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v)
    else node.setAttribute(k, v)
  }
  node.append(...children.filter(Boolean))
  return node
}

// loading は src より先に付ける（Safari は src を付けた時点で読み始めるので、後だと全部の画像を一度に読んでしまう）
function art(src) {
  return src ? el('img', { loading: 'lazy', alt: '', src }) : el('span', { class: 'noart' })
}

function requestLabel(req) {
  if (!req) return ''
  const who = req.nickname || '匿名'
  return req.comment ? `${who}「${req.comment}」` : `${who} のリクエスト`
}

let toastTimer
function toast(message, isError = false) {
  const t = $('toast')
  t.textContent = message
  t.classList.toggle('error', isError)
  t.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => t.classList.remove('show'), 3200)
}

// ---- ジャケットの色をアクセントにする ----
const accentCache = new Map()
function applyAccent(src) {
  if (!src) return
  if (accentCache.has(src)) return setAccent(accentCache.get(src))
  const img = new Image()
  img.crossOrigin = 'anonymous'
  img.onload = () => {
    try {
      const c = document.createElement('canvas')
      c.width = c.height = 16
      const ctx = c.getContext('2d')
      ctx.drawImage(img, 0, 0, 16, 16)
      const d = ctx.getImageData(0, 0, 16, 16).data
      // 彩度の高い画素を重めに平均して、くすんだ色になりにくくする
      let r = 0, g = 0, b = 0, w = 0
      for (let i = 0; i < d.length; i += 4) {
        const max = Math.max(d[i], d[i + 1], d[i + 2]), min = Math.min(d[i], d[i + 1], d[i + 2])
        const weight = 1 + (max - min) / 32
        r += d[i] * weight; g += d[i + 1] * weight; b += d[i + 2] * weight; w += weight
      }
      const color = vivid(r / w, g / w, b / w)
      accentCache.set(src, color)
      setAccent(color)
    } catch {}
  }
  img.src = src
}

function vivid(r, g, b) {
  r /= 255; g /= 255; b /= 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  let h = 0
  const l = (max + min) / 2
  const s = max === min ? 0 : (max - min) / (1 - Math.abs(2 * l - 1))
  if (max !== min) {
    if (max === r) h = ((g - b) / (max - min)) % 6
    else if (max === g) h = (b - r) / (max - min) + 2
    else h = (r - g) / (max - min) + 4
  }
  h = Math.round(h * 60 + 360) % 360
  // 暗い背景で読めるように、明るさと彩度に下限を付ける
  return `hsl(${h} ${Math.round(Math.max(s, 0.45) * 100)}% ${Math.round(Math.min(Math.max(l, 0.5), 0.65) * 100)}%)`
}

function setAccent(color) {
  document.documentElement.style.setProperty('--accent', color)
}

// ---- 再生状態 ----
let currentUri // まだ一度も描いていないときは undefined（null は「再生していない」）

// メンター用 URL で開いたときだけ、リクエストを消せる（流れている曲なら飛ばす）
const MENTOR = root.dataset.mentor
let nowTrack = null
async function removeRequest(t, button) {
  button.disabled = true
  try {
    await call('/remove', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mentor-key': MENTOR },
      body: JSON.stringify({ id: t.request.id }),
    })
    toast(`「${t.name}」を削除しました`)
    setTimeout(poll, 800)
  } catch (err) {
    button.disabled = false
    toast(shown(err, '削除できませんでした'), true)
  }
}
$('now-remove')?.addEventListener('click', (ev) => nowTrack?.request && removeRequest(nowTrack, ev.currentTarget))
const removeButton = (t) =>
  el('button', { type: 'button', class: 'ghost', 'aria-label': `${t.name} を削除`, text: '削除', onclick: (ev) => removeRequest(t, ev.currentTarget) })

function trackRow(t, extra) {
  return el('li', { class: 'track' },
    art(t.image),
    el('div', { class: 't' },
      el('div', { class: 'name', text: t.name }),
      el('div', { class: 'sub', text: t.request ? `${t.artist} · ${requestLabel(t.request)}` : t.artist }),
    ),
    extra ?? el('span'),
  )
}

function render(state) {
  $('live-dot').classList.toggle('on', state.isPlaying)
  // ホストがタイトルを変えたら、開いたままの画面にも反映する
  $('session-title').textContent = state.title
  const notice = $('notice')
  notice.hidden = !state.notice
  notice.textContent = state.notice ?? ''
  // ホストがリクエストの受付を止めたら、検索欄を隠して案内を出す
  const closed = state.accepting === false
  if (closed && !$('search-form').hidden) closeResults()
  $('search-form').hidden = closed
  $('closed').hidden = !closed

  const c = state.current
  if ((c?.uri ?? null) !== currentUri) {
    currentUri = c?.uri ?? null
    const now = $('now')
    now.classList.remove('switching')
    void now.offsetWidth // アニメーションをやり直すため
    now.classList.add('switching')
    $('now-art').src = c?.image ?? ''
    $('now-title').textContent = c ? c.name : '再生していません'
    $('now-artist').textContent = c?.artist ?? ''
    applyAccent(c?.image)
    if (MENTOR) $('now-remove').disabled = false
  }
  nowTrack = c
  $('now').classList.toggle('playing', state.isPlaying)
  $('now-label').textContent = state.isPlaying ? 'NOW PLAYING' : 'PAUSED'
  $('now-req').hidden = !c?.request
  $('now-req-text').textContent = c?.request ? requestLabel(c.request) : ''

  renderNext(state)
}

// 曲が100曲を超えても画像の読み直しやがたつきが起きないよう、変わった行だけを足し引きする
let rows = new Map()
function renderNext(state) {
  const made = new Map()
  for (const t of state.next) {
    let key = JSON.stringify(t)
    while (made.has(key)) key += '+' // 同じ曲が2回並ぶとき
    made.set(key, rows.get(key) ?? trackRow(t, MENTOR && t.request ? removeButton(t) : undefined))
  }
  if (made.size === 0) {
    const text = state.repeat === 'track' ? 'この曲をくり返し再生中です' : 'まだありません。上の検索から曲を追加できます'
    made.set(text, el('li', { class: 'empty', text }))
  }
  const list = $('next')
  for (const [key, row] of rows) if (made.get(key) !== row) row.remove()
  let i = 0
  for (const row of made.values()) {
    if (list.children[i] !== row) list.insertBefore(row, list.children[i] ?? null)
    i++
  }
  rows = made
}

function showProblem(message) {
  const notice = $('notice')
  notice.hidden = false
  notice.textContent = message
  if (currentUri === undefined) {
    $('now-title').textContent = '再生状態が取れません'
    $('now-label').textContent = ''
  }
}

// 50人が開いたままでも Cloudflare の無料枠（1日10万回）に収まるよう、ふだんは15秒ごとに見て、
// 曲の終わりと、自分が追加した直後だけ早めに見る
const POLL_MS = 15000
let pollTimer
let polls = 0
let failures = 0
let turns = 0 // 曲の終わりを続けて見に行った回数
let hurry = false // 自分が追加した直後
let version = '' // 今出している内容の印

function nextDelay(endsInMs) {
  const spread = Math.random() * 2000 // 全員が同じ瞬間に聞かないようにずらす
  if (failures) return (failures < 2 ? 5000 : POLL_MS) + spread
  if (hurry) {
    hurry = false
    return 4500
  }
  if (endsInMs == null || endsInMs > POLL_MS) turns = 0
  else if (turns++ < 3) return Math.max(3000, endsInMs + 1000 + spread)
  return POLL_MS + spread
}

async function poll() {
  clearTimeout(pollTimer)
  const mine = ++polls
  let problem = '通信できていません。電波を確かめてください'
  let json = null
  try {
    const res = await fetch(`${API}/state?v=${version}`, { cache: 'no-store' })
    if (res.status === 404) return location.reload() // セッション終了
    json = await res.json().catch(() => null)
    problem = res.ok && json ? null : json?.error ?? '今の状態を取れません。少し待ってください'
  } catch {}
  if (mine !== polls) return // あとから聞いたほうが新しい
  if (!problem) {
    if (json.next) render(json) // 前と同じ内容なら、中身は来ない
    version = json.v ?? ''
  }
  failures = problem ? failures + 1 : 0
  // 1回だけの失敗ではちらつかせない。まだ何も出せていないときはすぐ知らせる
  if (problem && (failures >= 2 || currentUri === undefined)) {
    showProblem(problem)
    version = '' // 直ったときに描き直す
  }
  if (!document.hidden) pollTimer = setTimeout(poll, nextDelay(json?.endsInMs))
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) poll() })

// ---- 検索 ----
const resultsBox = $('results-box')
function openResults() { resultsBox.hidden = false }
let searches = 0
function closeResults() {
  searches++ // 検索中に閉じたら、あとから届いた結果は使わない
  resultsBox.hidden = true
  $('results').replaceChildren()
  $('q').value = ''
}
$('results-close').addEventListener('click', closeResults)

$('search-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const input = $('q')
  const q = input.value.trim()
  if (!q) return
  input.blur() // キーボードを閉じて結果を見やすく
  const mine = ++searches
  const results = $('results')
  $('results-title').textContent = `「${q}」の検索結果`
  results.replaceChildren(el('li', { class: 'empty', text: '検索中…' }))
  openResults()
  try {
    const { tracks } = await call(`/search?q=${encodeURIComponent(q)}`)
    if (mine !== searches) return // 次の検索を始めていたら、前の結果で上書きしない
    results.replaceChildren(...tracks.map((t) => trackRow(t, el('div', { class: 'btns' },
      el('button', { type: 'button', class: 'icon-btn primary', 'aria-label': `${t.name} をそのまま追加`, text: '＋', onclick: (ev) => add(t, null, null, ev.currentTarget) }),
      el('button', { type: 'button', class: 'icon-btn', 'aria-label': `${t.name} を名前・コメント付きで追加`, text: '✎', onclick: () => openMessage(t) }),
    ))))
    if (tracks.length === 0) results.append(el('li', { class: 'empty', text: '見つかりませんでした' }))
  } catch (err) {
    if (mine !== searches) return
    results.replaceChildren(el('li', { class: 'empty', text: shown(err, '検索できませんでした') }))
  }
})

// ---- 追加 ----
async function add(t, nickname, comment, button) {
  if (button) button.disabled = true
  try {
    const json = await call('/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uri: t.uri, name: t.name, artist: t.artist, image: t.image, nickname, comment }),
    })
    toast(json.ahead === 0 ? `「${t.name}」を追加しました・次に流れます` : `「${t.name}」を追加しました・あと${json.ahead}曲のあとに流れます`)
    closeResults()
    hurry = true
    setTimeout(poll, 800)
  } catch (err) {
    // 同じ曲がもう入っているのは失敗ではないので、赤くしない
    toast(shown(err, '追加できませんでした'), !err.duplicate)
    if (button) button.disabled = false
  }
}

const dialog = $('msg-dialog')
const form = $('msg-form')
let pending = null
function openMessage(t) {
  pending = t
  $('msg-track').replaceChildren(art(t.image), el('div', { class: 't' },
    el('div', { class: 'name', text: t.name }), el('div', { class: 'sub muted', text: t.artist })))
  form.nickname.value = store.get(NICK_KEY)
  form.comment.value = ''
  dialog.returnValue = '' // 前回の「追加する」が残っていると、Esc で閉じても追加されるブラウザがある
  dialog.showModal()
}
$('msg-cancel')?.addEventListener('click', () => dialog.close())
dialog.addEventListener('close', () => {
  if (dialog.returnValue !== 'ok' || !pending) return
  const nickname = form.nickname.value.trim()
  store.set(NICK_KEY, nickname) // 次回も同じ名前を自動で入れる
  add(pending, nickname || null, form.comment.value.trim() || null)
  pending = null
})

poll()
