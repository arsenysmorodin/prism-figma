import { randomUUID, createHmac, sign } from 'node:crypto'

// No credentials, file contents, document IDs or marketplace identifiers are needed here.
export default function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('Cache-Control', 'private, no-store')
  if (req.method === 'OPTIONS') return res.status(204).end()
  if (req.method !== 'POST') return res.status(405).end()
  const size = req.body?.size
  if (!Number.isInteger(size) || size < 256 || size > 32000000 ||
      Object.keys(req.body).length !== 1) return res.status(400).end()
  const ip = req.headers['x-vercel-forwarded-for'] || req.headers['x-real-ip']
  const secret = process.env.PRISM_SIGNING_KEY
  if (!ip || !secret) return res.status(503).end()
  const key = Buffer.from(secret, 'base64')
  const now = Date.now()
  const tag = createHmac('sha256', key).update(Math.floor(now / 86400000) + '/' + ip).digest('hex')
  const payload = Buffer.from(JSON.stringify({size, id:randomUUID(), tag, exp:now + 300000})).toString('base64url')
  const signature = sign(null, Buffer.from(payload), {key, format:'der', type:'pkcs8'}).toString('base64url')
  return res.status(200).json({ticket:payload + '.' + signature})
}
