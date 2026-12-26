const MODEL = process.env.GEMINI_MODEL || 'gemini-helium'
const FALLBACK = 'gemini-3.5-flash-lite'

class UserError extends Error { constructor(status, message) { super(message); this.status = status } }

// 본 모델이 붐비거나 답이 늦으면 한 번 더 부르고, 그래도 안 되면 예비 모델을 쓴다
const TRIES = [{ model: MODEL, wait: 0 }, { model: MODEL, wait: 1500 }, { model: FALLBACK, wait: 0 }]
async function gemini({ system, input, thinking, maxTokens, timeout }) {
  let res
  for (const { model, wait } of TRIES) {
    if (wait) await new Promise(r => setTimeout(r, wait))
    try {
      res = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY.trim(), 'Api-Revision': '2026-05-20' },
        body: JSON.stringify({
          model, store: false, system_instruction: system, input,
          generation_config: { thinking_level: thinking, max_output_tokens: maxTokens }
        }),
        signal: AbortSignal.timeout(timeout)
      })
    } catch (e) {
      console.error('gemini', model, e.name)
      res = null
    }
    if (res && res.status < 500) break
    if (res) console.error('gemini', model, res.status)
  }
  if (!res) throw new UserError(504, 'Gemini 답변이 너무 오래 걸립니다. 잠시 뒤 다시 눌러주세요.')
  const body = await res.json().catch(() => null)
  if (!res.ok) {
    console.error('gemini', res.status, body?.error?.status, body?.error?.message)
    if (res.status === 429) throw new UserError(429, 'Gemini 사용 한도를 넘었습니다. 잠시 뒤 다시 눌러주세요.')
    if ([400, 401, 403].includes(res.status)) throw new UserError(502, 'Gemini가 요청을 거절했습니다. API 키가 올바른지 확인하세요. (' + res.status + ')')
    throw new UserError(502, 'Gemini가 응답하지 않습니다. 잠시 뒤 다시 눌러주세요. (' + res.status + ')')
  }
  const text = (body?.steps || []).filter(s => s.type === 'model_output').at(-1)?.content?.filter(c => c.type === 'text').map(c => c.text).join('')
  if (body?.status !== 'completed' || !text) {
    console.error('gemini status', body?.status)
    throw new UserError(502, 'Gemini가 답변을 끝내지 못했습니다. 다시 눌러주세요.')
  }
  return text
}

// 공개 기능의 과다 사용을 줄인다. 서버 인스턴스마다 따로 세므로 완전한 상한은 아니다.
const PER_USER = 10, PER_SERVER = 100, HOUR = 3600e3
let since = 0, total = 0, users = new Map()
function limit(req) {
  if (Date.now() - since > HOUR) { since = Date.now(); total = 0; users = new Map() }
  const ip = String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim()
  const n = (users.get(ip) || 0) + 1
  if (n > PER_USER || total >= PER_SERVER) throw new UserError(429, '해설을 많이 사용했습니다. 1시간쯤 뒤에 다시 눌러주세요.')
  users.set(ip, n); total++
}
function sameSite(req) {
  let host = ''
  try { host = new URL(req.headers.origin).host } catch {}
  if (!host || host !== (req.headers['x-forwarded-host'] || req.headers.host)) throw new UserError(403, '이 사이트의 화면에서만 쓸 수 있습니다.')
}

const handler = (run, maxInput) => async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  try {
    if (req.method !== 'POST') throw new UserError(405, '화면의 버튼으로 사용하세요.')
    if (!process.env.GEMINI_API_KEY?.trim()) throw new UserError(503, 'Vercel에 GEMINI_API_KEY가 없습니다.')
    sameSite(req)
    let body
    try { body = req.body } catch { throw new UserError(400, '요청 형식이 맞지 않습니다.') }
    const input = JSON.stringify(body?.data ?? null)
    if (input.length < 3 || input.length > maxInput) throw new UserError(400, '보낸 자료의 크기가 맞지 않습니다.')
    limit(req)
    res.status(200).json(await run(input))
  } catch (e) {
    if (e instanceof UserError) return res.status(e.status).json({ error: e.message })
    console.error(e)
    res.status(e.name === 'TimeoutError' ? 504 : 500).json({ error: e.name === 'TimeoutError' ? 'Gemini 답변이 너무 오래 걸립니다. 다시 눌러주세요.' : '처리 중 문제가 생겼습니다. 다시 눌러주세요.' })
  }
}
module.exports = { gemini, handler }
