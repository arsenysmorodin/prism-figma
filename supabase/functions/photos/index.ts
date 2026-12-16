const url = Deno.env.get('SUPABASE_URL')!
const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const publicKey = 'MCowBQYDK2VwAyEAAGUxqhaxDyUvtkfIu73ip9yvxTM8i+etP1VQ9/Y0qk0='
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const cors = {
  'Access-Control-Allow-Origin':'*',
  'Access-Control-Allow-Methods':'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers':'content-type, x-prism-ticket',
  'X-Content-Type-Options':'nosniff', 'Cache-Control':'private, no-store',
  'Content-Security-Policy':"default-src 'none'; sandbox"
}
function reply(status:number) { return new Response(null, {status, headers:cors}) }

const decode = (value:string) => Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/')), x=>x.charCodeAt(0))
const verifyKey = crypto.subtle.importKey('spki', decode(publicKey), 'Ed25519', false, ['verify'])
async function verify(ticket:string) {
  try {
    if (!/^[\w-]{1,600}\.[\w-]{86}$/.test(ticket)) return null
    const [payload,signature] = ticket.split('.')
    if (!await crypto.subtle.verify('Ed25519',await verifyKey,decode(signature),new TextEncoder().encode(payload))) return null
    const t = JSON.parse(new TextDecoder().decode(decode(payload)))
    if (!uuid.test(t.id) || !/^[a-f0-9]{64}$/.test(t.tag) || t.exp < Date.now() ||
        !Number.isInteger(t.size) || t.size < 256 || t.size > 32000000) return null
    return t
  } catch { return null }
}

async function admin(path:string, method='GET', body?:unknown) {
  const binary = body instanceof ArrayBuffer
  const r = await fetch(url + path, {
    method, redirect:'error', headers:{'apikey':role, Authorization:'Bearer '+role,
      'Content-Type':binary ? 'image/jpeg' : 'application/json'},
    body:binary ? body : JSON.stringify(body)
  })
  if (!r.ok) { await r.body?.cancel(); throw Error('backend') }
  return r
}
const storage = '/storage/v1/object/prism-jpg'
const rows = '/rest/v1/prism_uploads'
async function cleanup(req:Request) {
  const key = req.headers.get('x-prism-job') || ''
  if (!uuid.test(key)) return reply(403)
  const job = await (await admin('/rest/v1/prism_job?select=key&limit=1')).json()
  if (job.length !== 1 || job[0].key !== key) return reply(403)
  const cutoff = new Date(Date.now()-3600000).toISOString()
  const expired = await (await admin(rows+'?select=id&removed=is.false&created_at=lt.'+cutoff+'&limit=100')).json()
  const ids = expired.map((row:{id:string})=>row.id)
  if (ids.length) {
    await (await admin(storage,'DELETE',{prefixes:ids.map((id:string)=>id+'.jpg')})).json()
    await admin(rows+'?id=in.('+ids.join(',')+')','PATCH',{removed:true})
  }
  return reply(204)
}

// Check JPEG structure and dimensions before making a file available by link.
function validJPEG(data:Uint8Array) {
  if (data[0]!==255 || data[1]!==216 || data.at(-2)!==255 || data.at(-1)!==217) return false
  const u16 = (i:number) => data[i]*256+data[i+1]
  let frame=false
  for (let i=2; i+10<data.length && i<1048576;) {
    if (data[i++]!==255) return false
    while (data[i]===255) i++
    const code=data[i++], length=u16(i)
    if (!(length>=2 && i+length<data.length)) return false
    if (code===192 || code===194) {
      const h=u16(i+3), w=u16(i+5)
      frame = length>=8 && w>=200 && h>=200 && w<=7680 && h<=7680 && w*h<=32000000
    }
    if (code===218) return frame
    i+=length
  }
  return false
}

async function upload(req:Request) {
  const t=await verify(req.headers.get('x-prism-ticket') || '')
  if (!t) return reply(403)
  if (req.headers.get('content-type')!=='image/jpeg' || Number(req.headers.get('content-length'))!==t.size) return reply(400)
  const ok=await (await admin('/rest/v1/rpc/prism_reserve','POST',{p_id:t.id,p_tag:t.tag,p_size:t.size})).json()
  if (!ok) return reply(429)
  const file=await req.arrayBuffer()
  if (file.byteLength!==t.size || !validJPEG(new Uint8Array(file))) return reply(422)
  await (await admin(storage+'/'+t.id+'.jpg','POST',file)).json()
  return Response.json({id:t.id},{headers:cors})
}

Deno.serve(async req=>{
  try {
    const path=new URL(req.url).pathname.split('/').pop() || ''
    if (req.method==='OPTIONS') return reply(204)
    if (req.method==='POST' && path==='cleanup') return await cleanup(req)
    if (req.method==='POST' && path==='upload') return await upload(req)
    if (!['HEAD','GET'].includes(req.method) || !path.endsWith('.jpg') || !uuid.test(path.slice(0,-4))) return reply(404)
    const head=req.method==='HEAD'
    const size=await (await admin('/rest/v1/rpc/prism_read','POST',{p_id:path.slice(0,-4),p_head:head})).json()
    if (!size) return reply(404)
    const body=head ? null : (await admin(storage+'/'+path)).body
    return new Response(body, {headers:{...cors,'Content-Type':'image/jpeg','Content-Length':String(size)}})
  } catch { return reply(503) }
})
