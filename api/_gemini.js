const crypto = require('node:crypto')
const MODEL = process.env.GEMINI_MODEL || 'gemini-helium'
const hash = s => crypto.createHash('sha256').update(String(s)).digest()

class UserError extends Error { constructor(status, message) { super(message); this.status = status } }

async function gemini({ system, input, schema, thinking, maxTokens, timeout }) {
  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY.trim(), 'Api-Revision': '2026-05-20' },
    body: JSON.stringify({
      model: MODEL, store: false, system_instruction: system, input,
      generation_config: { thinking_level: thinking, max_output_tokens: maxTokens },
      ...(schema && { response_format: { type: 'text', mime_type: 'application/json', schema } })
    }),
    signal: AbortSignal.timeout(timeout)
  })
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

const handler = (run, { open = false, maxInput = 60000 } = {}) => async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  try {
    if (req.method !== 'POST') throw new UserError(405, '화면의 버튼으로 사용하세요.')
    if (!process.env.GEMINI_API_KEY?.trim()) throw new UserError(503, 'Vercel에 GEMINI_API_KEY가 없습니다.')
    sameSite(req)
    if (!open && !process.env.GEMINI_PASSWORD?.trim()) throw new UserError(503, 'Vercel에 GEMINI_PASSWORD를 넣고 다시 배포해야 쓸 수 있습니다.')
    let body
    try { body = req.body } catch { throw new UserError(400, '요청 형식이 맞지 않습니다.') }
    if (!open && !crypto.timingSafeEqual(hash(body?.password ?? ''), hash(process.env.GEMINI_PASSWORD.trim()))) {
      await new Promise(r => setTimeout(r, 1000))
      throw new UserError(401, '비밀번호가 맞지 않습니다.')
    }
    const input = JSON.stringify(body.data ?? null)
    if (input.length < 3 || input.length > maxInput) throw new UserError(400, '보낸 자료의 크기가 맞지 않습니다.')
    if (open) limit(req)
    res.status(200).json(await run(input))
  } catch (e) {
    if (e instanceof UserError) return res.status(e.status).json({ error: e.message })
    console.error(e)
    res.status(e.name === 'TimeoutError' ? 504 : 500).json({ error: e.name === 'TimeoutError' ? 'Gemini 답변이 너무 오래 걸립니다. 다시 눌러주세요.' : '처리 중 문제가 생겼습니다. 다시 눌러주세요.' })
  }
}
module.exports = { gemini, handler, UserError, MODEL }
