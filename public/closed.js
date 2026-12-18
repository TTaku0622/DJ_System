// 受付を止めている間のページ。ゲスト画面（app.js）と同じく、表に出ている間だけ15秒ごとに様子を見て
// （再生の記録・自動再開もこれで進む）、ホストが受付を ON に戻したか、URL が終わったら開き直す
const id = location.pathname.split('/')[2]
let timer
let checks = 0
async function check() {
  clearTimeout(timer)
  const mine = ++checks
  const res = await fetch(`/api/s/${id}/state`, { cache: 'no-store' }).catch(() => null)
  if (res?.status === 404 || (res?.ok && (await res.json().catch(() => ({}))).accepting)) return location.reload()
  // あとから聞いたほうに任せる（表に戻った瞬間と重なっても、見に行く流れを2本にしない）
  if (mine === checks && !document.hidden) timer = setTimeout(check, 15000 + Math.random() * 2000)
}
timer = setTimeout(check, 15000)
document.addEventListener('visibilitychange', () => { if (!document.hidden) check() })
