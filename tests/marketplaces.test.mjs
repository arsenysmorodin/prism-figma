import test from 'node:test'
import assert from 'node:assert/strict'
import { marketplace, ozonCard, ozonPayload, placement, wbCard } from '../src/marketplaces.mjs'

const urls = ['https://cdn.test/main.jpg','https://cdn.test/side.jpg','https://cdn.test/back.jpg']
const newPhotos = ['https://test/one.jpg','https://test/two.jpg']
const oz = {provider:'ozon',kind:'offer',value:'AB/12'}
const wb = {provider:'wb',kind:'nmID',value:'123'}
const testWb='fixture.'+Buffer.from(JSON.stringify({acc:1,s:2,t:false})).toString('base64url')+'.invalid'
const keys = {token:testWb,client:'123',apiKey:'TEST_OZON'}
const item = { id:31, sku:1001, offer_id:'AB/12', name:'Чайник',primary_image:[urls[0]],images:urls.slice(1),color_image:['https://cdn.test/blue.jpg'] }
const fromOz = obj=>ozonCard({items:[obj]},oz)
const oc = fromOz(item)
const wc = wbCard({cards:[{nmID:123,vendorCode:'AB/12',title:'Чайник',photos:urls.map(big=>({big}))}]},wb)
// Minimal JPEG metadata. The browser test separately uses actual encoded JPGs.
const jpeg=Buffer.from('ffd8ffc000110804b0038403011100021100031100ffd9','hex')

test('Ozon preserves cover, other photos, order and color on append, even when main is duplicated by the API',()=>{
  const card=fromOz({...item,images:urls})
  assert.deepEqual(card,oc)
  assert.deepEqual(ozonPayload(card,'append',newPhotos),{items:[{
    offer_id:'AB/12',primary_image:urls[0],images:[...urls.slice(1),...newPhotos],color_image:item.color_image[0]
  }]})
})

test('Ozon replacement drops every old photo, even for a single new frame',()=>{
  const next=ozonPayload(oc,'replace',newPhotos.slice(0,1)).items[0]
  assert.equal(next.primary_image,newPhotos[0])
  assert.deepEqual(next.images,[])
  assert.equal(next.color_image,oc.color)
  assert.equal(placement(oc,'replace',1).after,1)
  assert.equal(placement(oc,'append',1).after,4)
  assert.deepEqual(ozonPayload({...oc,photos:[]},'append',newPhotos),ozonPayload(oc,'replace',newPhotos))
})

test('Fail closed on missing gallery, wrong product, archived or ambiguous match',()=>{
  for(const update of [{images:undefined},{is_archived:true},{offer_id:'AB12'},{primary_image:['wrong']}])
    assert.throws(()=>fromOz({...item,...update}))
  assert.throws(()=>wbCard({cards:[{nmID:12,photos:[]}]},wb))
  assert.throws(()=>wbCard({cards:[{nmID:123},{nmID:123}]},wb))
  assert.throws(()=>wbCard({cards:[{nmID:123}]},wb))
  assert.throws(()=>placement(oc,'append',28))
  assert.equal(placement(oc,'replace',30).after,30)
})

test('WB sends a single appended file directly into the next slot',async()=>{
  const sent=[]
  const api=marketplace(keys,async(url,init)=>{
    assert.equal(url,'https://content-api.wildberries.ru/content/v3/media/file')
    assert.equal(init.headers.Authorization,keys.token)
    assert.equal(init.headers['X-Nm-Id'],'123')
    assert.equal(init.body.get('uploadfile').type,'image/jpeg')
    sent.push(init.headers['X-Photo-Number'])
    return Response.json({error:false,errorText:''})
  },async()=>{})
  const p=placement(wc,'append',1)
  assert.equal(p.links,false)
  assert.equal((await api.sendWb(wc,p.first,[jpeg])).accepted,1)
  assert.deepEqual(sent,['4'])
  await assert.rejects(()=>api.sendWb(wc,p.first,[jpeg,jpeg]))
})

test('WB batch append keeps originals, order and video with one media request',async()=>{
  const card={...wc,video:'https://example.com/file.mp4'}
  assert.equal(placement(card,'append',2).links,true)
  let writes=0
  const api=marketplace(keys,async(url,init)=>{
    writes++
    assert.equal(url,'https://content-api.wildberries.ru/content/v3/media/save')
    assert.deepEqual(JSON.parse(init.body).data,[...urls,...newPhotos,card.video])
    return Response.json({error:false})
  })
  assert.equal((await api.replaceWb(card,newPhotos,'append')).accepted,2)
  assert.equal(writes,1)
})

test('WB shorter replacement uses one full media/save, keeps direct video URL, blocks stream-only videos',async()=>{
  const video = 'https://cdn.test/clip.mp4'
  const api=marketplace(keys,async(url,init)=>{
    assert.equal(url,'https://content-api.wildberries.ru/content/v3/media/save')
    assert.deepEqual(JSON.parse(init.body),{nmId:123,data:[...newPhotos,video]})
    return Response.json({error:false})
  })
  assert.equal(placement(wc,'replace',2).links,true)
  assert.equal((await api.replaceWb({...wc,video},newPhotos,'replace')).accepted,2)
  assert.throws(()=>placement({...wc,video:'https://test/video.m3u8'},'replace',1),/видео/)
})

test('WB stops at first unconfirmed write, reports the unconfirmed slot and never leaks upstream payload',async()=>{
  let calls=0
  const api=marketplace(keys,async()=>Response.json(++calls===1?{error:true,errorText:'TEST_WB'}:{error:false}),async()=>{})
  const result=await api.sendWb(wc,4,[jpeg])
  assert.equal(calls,1)
  assert.equal(result.accepted,0)
  assert.equal(result.uncertain,4)
  assert.doesNotMatch(JSON.stringify(result),/TEST_WB/)
})

test('Ozon exact SKU read, import and async status have separate contracts',async()=>{
  const calls=[]
  const api=marketplace(keys,async(url,init)=>{
    calls.push([new URL(url).pathname, JSON.parse(init.body)])
    assert.equal(init.headers['Api-Key'],keys.apiKey)
    assert.equal(init.headers['Client-Id'],keys.client)
    return Response.json([{items:[item]},{task_id:42},{result:{items:[{offer_id:'AB/12',status:'imported'}]}}][calls.length-1])
  })
  assert.deepEqual(await api.read({...oz,kind:'sku',value:'1001'}),oc)
  const id=await api.sendOzon(oc,'replace',newPhotos)
  assert.equal(await api.task(id,'AB/12'),'Импорт обработан')
  assert.deepEqual(calls,[['/v3/product/info/list',{sku:['1001']}],['/v2/product/pictures/import',ozonPayload(oc,'replace',newPhotos)],['/v1/product/import/info',{task_id:'42'}]])
})

import { validate, prepareBatch, publish } from '../src/workflow.mjs'
import { validateWbToken } from '../src/marketplaces.mjs'
import ticket from '../api/ticket.mjs'
import { generateKeyPairSync, verify } from 'node:crypto'

const options={mode:'replace',targets:[oz,wb]}
const dimensions=[{width:900,height:1200}]
const files=[new Blob([jpeg],{type:'image/jpeg'})]
function withPreview(api) {
  return {...api, preview:async target=>({card:await api.read(target),readAt:Date.now()})}
}
test('Reject invalid sizes, formats, target IDs and duplicate destinations',()=>{
  validate(options,files,dimensions)
  assert.throws(()=>validate(options,[],[]))
  assert.throws(()=>validate(options,files,[{width:600,height:890}]))
  assert.throws(()=>validate({...options,targets:[oz,oz]},files,dimensions))
  assert.throws(()=>validate({...options,targets:[{...wb,value:'01'}]},files,dimensions))
  assert.throws(()=>validate(options,[{type:'image/png',size:500}],dimensions))
  assert.throws(()=>validate(options,[{type:'image/jpeg',size:10000001}],dimensions))
})
test('Reject expired, sandbox, read-only and non-content WB credentials',()=>{
  const claims=c=>'header.'+Buffer.from(JSON.stringify({acc:1,...c})).toString('base64url')+'.test'
  for(const c of [{exp:1,s:2},{t:true,s:2},{s:2+2**30},{s:4},{acc:3,s:2},{acc:4,s:2}]) assert.throws(()=>validateWbToken(claims(c)))
  validateWbToken(claims({s:2,t:false}))
})
test('Explicit replacement and link consent, no uploads during preview, no replay',async()=>{
  let writes=0,shares=0
  const api={read:t=>t===oz?oc:wc,sendOzon(){writes++;return '42'},replaceWb(){writes++;return {provider:'wb',accepted:1}}}
  const host=()=>{shares++;return newPhotos.slice(0,1)}
  const batch=await prepareBatch(withPreview(api),options,files,dimensions)
  await assert.rejects(()=>publish(batch,false,true,()=>{},host))
  await assert.rejects(()=>publish(batch,true,false,()=>{},host))
  assert.deepEqual([writes,shares],[0,0])
  const result=await publish(batch,true,true,()=>{},host)
  await assert.rejects(()=>publish(batch,true,true,()=>{},host))
  assert.equal(result[0].task,'42')
  assert.deepEqual([writes,shares],[2,1])
})
test('Block both writes when a gallery changes after review',async()=>{
  let stale=false,writes=0
  const api={read:t=>t===wb?wc:stale?{...oc,photos:[]}:oc,sendOzon(){writes++},replaceWb(){writes++}}
  const batch=await prepareBatch(withPreview(api),options,files,dimensions)
  stale=true
  await assert.rejects(()=>publish(batch,true,true,()=>{},()=>newPhotos.slice(0,1)),/изменилась/)
  assert.equal(writes,0)
})
test('Ticket is signed, limited to the file size and carries no IP or seller identifiers',()=>{
  const {privateKey,publicKey}=generateKeyPairSync('ed25519')
  process.env.PRISM_SIGNING_KEY=privateKey.export({format:'der',type:'pkcs8'}).toString('base64')
  const response={setHeader(){},status(n){this.code=n;return this},end(){},json(obj){this.data=obj}}
  const request=body=>ticket({method:'POST',headers:{'x-vercel-forwarded-for':'192.0.2.15'},body},response)
  for(const body of [{},{size:32000001},{size:4.2},{size:789,secret:'reject'}]){
    request(body)
    assert.equal(response.code,400)
  }
  request({size:12345})
  assert.equal(response.code,200)
  const [p,s]=response.data.ticket.split('.')
  assert(verify(null,Buffer.from(p),publicKey,Buffer.from(s,'base64url')))
  const data=JSON.parse(Buffer.from(p,'base64url'))
  assert.deepEqual(Object.keys(data).sort(),['exp','id','size','tag'])
  assert.equal(data.size,12345)
  assert.match(data.tag,/^[0-9a-f]{64}$/)
  assert(data.exp>Date.now() && data.exp<=Date.now()+300000)
  delete process.env.PRISM_SIGNING_KEY
})

test('Stale WB snapshot blocks publishing before links are created',async()=>{
  const batch=await prepareBatch(withPreview({read:()=>wc}),{mode:'replace',targets:[wb]},files,dimensions)
  batch.wbReadAt-=121000
  await assert.rejects(()=>publish(batch,true,true,()=>{},()=>assert.fail()),/устарела/)
})

const personal='fixture.'+Buffer.from(JSON.stringify({acc:3,for:'self',s:2,t:false})).toString('base64url')+'.invalid'
test('Validate both WB types and reject mismatches before any request',async()=>{
  assert.equal(validateWbToken(personal,'personal'),'personal')
  assert.equal(validateWbToken(testWb,'basic'),'basic')
  assert.throws(()=>validateWbToken(personal,'basic'),/Персональный/)
  assert.throws(()=>validateWbToken(testWb,'personal'),/Базовый/)
  const api=marketplace({token:personal,wbType:'basic'},()=>assert.fail())
  await assert.rejects(()=>api.read(wb),/Персональный/)
})
test('Personal WB token uses direct slots with pacing and stops after a partial failure',async()=>{
  const slots=[],delays=[]
  const api=marketplace({token:personal,wbType:'personal'},async(url,init)=>{
    assert.equal(init.headers.Authorization,personal)
    slots.push(init.headers['X-Photo-Number'])
    return Response.json({error:slots.length===2})
  },async ms=>delays.push(ms))
  const p=placement(wc,'append',3,api.wbType)
  assert(!p.links)
  assert(!placement(wc,'replace',3,api.wbType).links)
  assert(placement(wc,'replace',2,api.wbType).links)
  const result=await api.sendWb(wc,p.first,[jpeg,jpeg,jpeg])
  assert.deepEqual(slots,['4','5'])
  assert.deepEqual(delays,[700])
  assert.equal(result.accepted,1)
  assert.equal(result.uncertain,5)
})
test('Recheck WB gallery with a personal token, block a changed destination',async()=>{
  let reads=0
  const api={wbType:'personal',read:()=>++reads===1?wc:{...wc,version:'modified'},sendWb:()=>assert.fail()}
  const batch=await prepareBatch(withPreview(api),{mode:'append',targets:[wb]},files,dimensions)
  await assert.rejects(()=>publish(batch,false,false,()=>{}),/изменилась/)
  assert.equal(reads,2)
})

test('WB seller article uses exact text including leading zeros, slash and case across pages',async()=>{
  const target={provider:'wb',kind:'vendorCode',value:'001/Аb'}
  validate({mode:'append',targets:[target]},files,dimensions)
  const row={nmID:123,vendorCode:target.value,photos:[]}
  let first=true
  const api=marketplace(keys,async(url,init)=>{
    const {settings}=JSON.parse(init.body)
    assert.equal(settings.filter.textSearch,target.value)
    if(first) {
      first=false
      assert.deepEqual(settings.cursor,{limit:100})
      return Response.json({cards:[{...row,vendorCode:'001/АB'},{...row,vendorCode:'001/Аb-2'}],cursor:{total:100,nmID:98,updatedAt:'date'}})
    }
    assert.deepEqual(settings.cursor,{limit:100,nmID:98,updatedAt:'date'})
    return Response.json({cards:[row],cursor:{total:1}})
  })
  assert.equal((await api.read(target)).id,'123')
  assert.throws(()=>wbCard({cards:[row]},{...target,value:'123'}),/не найдена/)
})

test('Ambiguous WB seller articles on different pages stop the preview',async()=>{
  const target={...wb,kind:'vendorCode',value:'00123'}
  let calls=0
  const api=marketplace(keys,async()=>{
    calls++
    return Response.json({cards:[{nmID:calls,vendorCode:'00123',photos:[]}],
      cursor:{total:calls===1?100:1,updatedAt:'next',nmID:calls}})
  })
  await assert.rejects(api.preview(target),/несколько карточек/)
  assert.equal(calls,2)
})

test('Previews share in-flight reads only in the current account; fresh reads, writes and expiry evict old snapshots',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000})
  let requests=0
  const fetcher=async(url)=>{
    if(url.endsWith('/pictures/import')) return Response.json({task_id:42})
    requests++
    return Response.json({items:[item]})
  }
  const api=marketplace(keys,fetcher)
  const [a,b]=await Promise.all([api.preview(oz),api.preview(oz)])
  assert.equal(a,b)
  assert.equal(requests,1)
  t.mock.timers.tick(59000)
  assert.equal((await api.preview(oz)).readAt,a.readAt)
  t.mock.timers.tick(1001)
  assert.notEqual((await api.preview(oz)).readAt,a.readAt)
  assert.equal(requests,2)
  await marketplace({...keys,client:'456'},fetcher).preview(oz)
  assert.equal(requests,3)
  await api.read(oz)
  await api.preview(oz)
  assert.equal(requests,5)
  await api.sendOzon(a.card,'replace',newPhotos)
  await api.preview(oz)
  assert.equal(requests,6)
})

test('Failed WB lookups are retried and an uncertain WB write invalidates its preview',async()=>{
  const target={...wb,kind:'vendorCode',value:'AB/12'}
  let reads=0
  const api=marketplace(keys,async url=>{
    if(!url.includes('/cards/list')) return Response.json({error:true})
    reads++
    return Response.json({cards:reads===1?[]:[{nmID:123,vendorCode:'AB/12',photos:[]}]})
  })
  await assert.rejects(api.preview(target),/не найдена/)
  const {card}=await api.preview(target)
  assert.equal((await api.sendWb(card,1,[jpeg])).accepted,0)
  await api.preview(target)
  assert.equal(reads,3)
})
