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
  const token='prism_'+'a'.repeat(43)
  let files=0, publishes=0
  const origin='https://prism-figma-arsenysmorodin.msk1.amvera.tech'
  await page.route('https://**/*',async route=>{
    const req=route.request(), url=new URL(req.url())
    assert.equal(url.origin,origin)
    assert.equal(req.headers().authorization,'Bearer '+token)
    const json=body=>route.fulfill({json:body})
    switch(url.pathname) {
      case '/api/account': return json({ozon:true,wb:true,wbType:'basic'})
      case '/api/jobs': {
        const data=req.postDataJSON()
        assert.equal(data.mode,'replace')
        assert.equal(data.images.length,2)
        assert.deepEqual(data.targets.map(t=>t.value),['A-100','A-100'])
        return json({id:'review',wbType:'basic',plans:data.targets.map(t=>({...t,first:1,before:3,after:2,links:true}))})
      }
      case '/api/photos':
        assert.equal(req.postDataBuffer()[0],255)
        return json({receipt:'photo-'+(++files)})
      case '/api/jobs/review/publish':
        assert.deepEqual(req.postDataJSON(),{receipts:['photo-1','photo-2'],confirmed:true})
        publishes++
        return json({state:'sending'})
      case '/api/jobs/review': return json({state:'done',results:[{provider:'ozon',task:'42'},{provider:'wb',accepted:2}]})
      case '/api/jobs/review/verify': return json([{provider:'ozon',count:2,expected:2}])
      default: throw Error('Unexpected path '+url.pathname)
    }
  })
  const ui=(await readFile('figma/ui.html','utf8')).replace("parent.postMessage({pluginMessage:message}, '*')",'window.fromPlugin(message)')
  await page.setContent(ui)
  await page.fill('#companyToken',token)
  await page.click('#action')
  await page.waitForSelector('#editor:visible')
  figma.currentPage.selection=selection
  await events.selectionchange()
  await page.fill('#sellerArticle','A-100')
  await page.locator('figure').first().press('ArrowRight')
  assert.equal(await page.locator('figcaption').first().textContent(),'Объём')
  await page.click('#replace')
  await page.click('#action')
  await page.waitForSelector('#plans article')
  assert.equal(files,0)
  assert(await page.isDisabled('#action'))
  await page.check('#confirmed')
  await page.check('#shared')
  await page.click('#action')
  await page.waitForSelector('#outcome article')
  await page.click('#action')
  await page.waitForSelector('#status-ozon:not(:empty)')
  assert.equal(publishes,1)
  assert.deepEqual(errors,[])
  console.log('Verified export, ordering, preview, confirmation, JPEG upload and job status through Amvera')
} finally { await browser.close() }
