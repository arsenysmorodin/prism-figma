import { chromium } from 'playwright-core'
import { readFile, mkdir } from 'node:fs/promises'
import assert from 'node:assert/strict'
import vm from 'node:vm'
const testWb='fixture.'+Buffer.from(JSON.stringify({acc:1,s:2,t:false})).toString('base64url')+'.invalid'
const testPersonal='fixture.'+Buffer.from(JSON.stringify({acc:3,for:'self',s:2,t:false})).toString('base64url')+'.invalid'
let expectedWb=testWb
const writes=[], uploads=[], calls=[]
const lookups=[]
const launch = process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {}
const browser = await chromium.launch(launch)
try {
  await mkdir('.runtime',{recursive:true})
  const page=await browser.newPage({viewport:{width:444,height:654}})
  page.setDefaultTimeout(6000)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  const images=await page.evaluate(()=>['#334cbe','#ac593a'].map((color,i)=>{
    const canvas=document.createElement('canvas')
    canvas.width=900; canvas.height=1200
    const c=canvas.getContext('2d')
    c.fillStyle=color;c.fillRect(0,0,900,1200)
    c.fillStyle='white';c.font='bold 110px sans-serif'
    c.fillText(i?'450 мл':'Термос',75,220)
    c.fillStyle='#bed1ff';c.beginPath();c.roundRect(276,385,355,670,60);c.fill()
    c.fillStyle='#191e34';c.fillRect(261,350,385,120)
    return canvas.toDataURL('image/jpeg',0.93).split(',')[1]
  }))
  const events = {}
  const selection = images.map((data,i)=>({id:String(i),x:i*1000,y:0,visible:true,width:900,height:1200,
    name:i?'Объём':'Обложка',exportAsync:async()=>new Uint8Array(Buffer.from(data,'base64'))}))
  const storage={}
  const figma = {
    showUI(){},on(type,fn){events[type]=fn},currentPage:{selection:[]},
    base64Encode:data=>Buffer.from(data).toString('base64'),
    clientStorage:{async getAsync(k){return storage[k]},async setAsync(k,v){storage[k]=v},async deleteAsync(k){delete storage[k]}},
    ui:{postMessage(message){if(message.bytes)message.bytes=Array.from(message.bytes)
      return page.evaluate(msg=>{if(msg.bytes)msg.bytes=new Uint8Array(msg.bytes);dispatchEvent(new MessageEvent('message',{data:{pluginMessage:msg},source:null}))},message)}}
  }
  vm.runInNewContext(await readFile('figma/code.js','utf8'),{figma,__html__:''})
  await page.exposeFunction('fromPlugin',msg=>figma.ui.onmessage(msg))
  let uploadedBytes
  await page.route('https://**/*',async route=>{
    const req=route.request(), u=new URL(req.url()), head=req.headers()
    const json=body=>route.fulfill({json:body,headers:{'Access-Control-Allow-Origin':'*'}})
    const blob=req.postDataBuffer(), body=req.postData()||''
    calls.push(u.hostname)
    if(u.hostname==='api-seller.ozon.ru'){
      assert.equal(head['api-key'],'fixture-only-oz')
      assert.equal(head['client-id'],'124')
      assert(!head.authorization)
      if(u.pathname.endsWith('/product/info/list')){
        lookups.push(JSON.parse(body))
        return json({items:[{id:12,offer_id:'A-100',name:'Термокружка · 450 мл',primary_image:['https://example.com/1'],images:['https://example.com/2']}]})
      }
      if(u.pathname.endsWith('/import/info'))return json({result:{items:[{offer_id:'A-100',status:'imported'}]}})
      writes.push(body)
      return json({task_id:9})
    }
    if(u.hostname==='content-api.wildberries.ru'){
      assert.equal(head.authorization,expectedWb)
      assert(!head['api-key'])
      if(u.pathname.endsWith('/cards/list')){
        lookups.push(JSON.parse(body).settings.filter.textSearch)
        return json({cards:[{nmID:345,title:'Термокружка · 450 мл',vendorCode:'A-100',photos:[1,2,3].map(n=>({big:'https://example.com/'+n+'.webp'}))}]})
      }
      writes.push(head['x-photo-number']||body)
      return json({error:false})
    }
    assert(!JSON.stringify(head).includes('fixture') && !body.includes('fixture'))
    if(u.pathname==='/api/ticket'){
      assert.deepEqual(Object.keys(JSON.parse(body)),['size'])
      return json({ticket:'test'})
    }
    if(req.method()==='GET' && u.pathname.endsWith('.jpg')) return route.fulfill({body:uploadedBytes,contentType:'image/jpeg',headers:{'Access-Control-Allow-Origin':'*'}})
    assert(u.pathname.endsWith('/photos/upload'))
    uploadedBytes=blob
    assert.equal(head['content-type'],'image/jpeg')
    assert.equal(blob[0],255)
    uploads.push(blob.length)
    return json({id:crypto.randomUUID()})
  })
  const ui=(await readFile('figma/ui.html','utf8')).replace("parent.postMessage({ pluginMessage:message }, '*')",'window.fromPlugin(message)')
  const restart=async()=>{await page.goto('about:blank');await page.setContent(ui)}
  const shot=name=>page.screenshot({path:'.runtime/'+name+'.png'})
  await restart()
  await page.waitForSelector('#settings:visible')
  await shot('start')
  assert.equal(await page.getAttribute('#personal','aria-pressed'),'true')
  await page.fill('#client','124')
  await page.fill('#apiKey','fixture-only-oz')
  await page.fill('#token',testWb)
  await page.click('#action')
  await page.waitForSelector('#notice.warning')
  assert.match(await page.innerText('#notice'),/Базовый/)
  assert.deepEqual(storage,{})
  assert.equal(calls.length,0)
  await page.click('#basic')
  await page.click('#action')
  await page.waitForSelector('#editor:visible')
  assert.equal(Object.values(storage)[0].client,'124')
  assert.equal(Object.values(storage)[0].wbType,'basic')
  assert.equal(calls.length,0)
  await restart()
  await page.waitForSelector('#editor:visible')
  assert.equal(await page.inputValue('#apiKey'),'')
  assert.equal(await page.inputValue('#token'),'')
  await shot('empty')
  figma.currentPage.selection=selection
  await events.selectionchange()
  await page.waitForSelector('figure img[src]')
  await page.fill('#sellerArticle','A-100')
  await page.selectOption('#width','900')
  await page.locator('figure').first().press('ArrowRight')
  assert.equal(await page.locator('figcaption').first().textContent(),'Объём')
  await shot('editor')
  await page.evaluate(()=>document.documentElement.classList.add('figma-dark'))
  await shot('dark')
  await page.evaluate(()=>document.documentElement.classList.remove('figma-dark'))
  await page.click('#replace')
  await page.click('#action')
  await page.waitForSelector('#plans article')
  assert(lookups.includes('A-100'))
  assert(lookups.some(row=>row.offer_id?.[0]==='A-100'))
  assert.equal(await page.locator('#plans article').count(),2)
  await page.click('#back')
  await page.click('#action')
  await page.waitForSelector('#plans article')
  assert.equal(lookups.length,2)
  assert(!JSON.stringify(storage).includes('A-100'))
  assert.equal(writes.length,0);assert.equal(uploads.length,0)
  assert(await page.isDisabled('#action'))
  await shot('review')
  await page.check('#confirmed')
  assert(await page.isDisabled('#action'))
  await page.check('#shared')
  await page.click('#action')
  await page.waitForSelector('#outcome article')
  assert.equal(writes.length,2)
  assert.equal(JSON.parse(writes.find(x=>x.includes('nmId'))).data.length,2)
  await page.click('#action')
  await page.waitForSelector('#status-wb:not(:empty)')
  await shot('results')
  await page.click('#back')
  assert.equal(await page.getAttribute('#append','aria-pressed'),'true')
  await page.uncheck('#ozon')
  await page.click('#action')
  await page.waitForSelector('#plans article')
  assert(await page.isVisible('#relay'))
  await page.check('#shared')
  await page.click('#action')
  await page.waitForSelector('#outcome article')
  assert.equal(writes.length,3)
  assert.deepEqual(JSON.parse(writes[2]).data.slice(0,3),[1,2,3].map(n=>'https://example.com/'+n+'.webp'))
  assert.equal(JSON.parse(writes[2]).data.length,5)
  assert.equal(uploads.length,4)
  await page.click('#back')
  figma.currentPage.selection=selection.slice(0,1)
  await events.selectionchange()
  await page.click('#action')
  await page.waitForSelector('#plans article')
  assert(await page.isHidden('#relay'))
  await page.click('#action')
  await page.waitForSelector('#outcome article')
  assert.equal(writes[3],'4')
  assert.equal(uploads.length,4)
  await page.click('#back')
  await page.click('#settingsBtn')
  assert.equal(await page.getAttribute('#basic','aria-pressed'),'true')
  await page.click('#personal')
  await page.click('#action')
  await page.waitForSelector('#notice.warning')
  assert.equal(Object.values(storage)[0].wbType,'basic')
  await page.fill('#token',testPersonal)
  await page.click('#action')
  await page.waitForSelector('#editor:visible')
  expectedWb=testPersonal
  assert.equal(Object.values(storage)[0].wbType,'personal')
  assert(!JSON.stringify(storage).includes(testWb))
  figma.currentPage.selection=selection
  await restart()
  await page.waitForSelector('#editor:visible')
  await page.click('#settingsBtn')
  assert.equal(await page.getAttribute('#personal','aria-pressed'),'true')
  assert.equal(await page.inputValue('#token'),'')
  await shot('stored')
  await page.click('#back')
  await page.uncheck('#ozon')
  await page.selectOption('#searchMode','separate')
  await page.selectOption('#wbKind','nmID')
  await page.fill('#nm','345')
  const before=calls.length
  await page.click('#action')
  await page.waitForSelector('#plans article')
  assert(await page.isHidden('#relay'))
  await page.click('#action')
  await page.waitForSelector('#outcome article')
  assert.deepEqual(writes.slice(4),['4','5'])
  assert.deepEqual(calls.slice(before),Array(4).fill('content-api.wildberries.ru'))
  assert.equal(lookups.at(-1),'345')
  assert.equal(uploads.length,4)
  await page.click('#back')
  await page.click('#settingsBtn')
  await page.click('#erase')
  await page.waitForSelector('#erase',{state:'hidden'})
  assert.deepEqual(storage,{})
  await page.uncheck('#remember')
  await page.click('#basic')
  await page.fill('#token',testWb)
  await page.click('#action')
  await page.waitForSelector('#editor:visible')
  assert.deepEqual(storage,{})
  await restart()
  await page.waitForSelector('#settings:visible')
  const beforeDiagnostic=calls.length
  await page.click('#testRelay')
  await page.getByText(/Проверка пройдена/).waitFor()
  assert.deepEqual(calls.slice(beforeDiagnostic),['prism-figma.vercel.app',...Array(2).fill('ecymyxemqbzyyryhtupl.supabase.co')])
  assert.deepEqual(errors,[])
  console.log('OK · first run, storage, deletion, session only, export, reorder, review, both marketplaces, secret isolation, status, WB append, personal/basic switch, mismatch, local-only files')
} finally { await browser.close() }
