import { check, explain, Problem } from './errors.mjs'
import { placement } from './marketplaces.mjs'

const ticketUrl = 'https://prism-figma.vercel.app/api/ticket'
const photosUrl = 'https://ecymyxemqbzyyryhtupl.supabase.co/functions/v1/photos'

export async function share(files, progress, fetcher = fetch) {
  const links=[]
  for(const file of files) {
    progress('Временные ссылки · '+(links.length+1)+' из '+files.length)
    const post = async (url,headers,body) => {
      const stage=url===ticketUrl ? "Получение разрешения" : "Загрузка JPG"
      const endpoint=new URL(url).hostname
      try {
        const r=await fetcher(url,{method:'POST',headers,body,redirect:'error',referrerPolicy:'no-referrer',
          credentials:'omit',signal:AbortSignal.timeout(120000)})
        check(r.status!==429,'Достигнут лимит временных фото. Повторите позже.')
        check(r.ok,stage+' · '+endpoint+' вернул HTTP '+r.status+'. Карточки остались без изменений.')
        try { return await r.json() } catch { throw new Problem(stage+' · '+endpoint+' вернул неожиданный ответ вместо JSON. Карточки остались без изменений.') }
      } catch(e) {
        if(e instanceof Problem) throw e
        throw new Problem(stage+' · нет ответа от '+endpoint+'. Проверьте доступ к этому адресу из сети компьютера. Карточки остались без изменений.')
      }
    }
    const {ticket}=await post(ticketUrl,{'Content-Type':'application/json'},JSON.stringify({size:file.size}))
    check(typeof ticket==='string','Не получено разрешение на загрузку.')
    const {id}=await post(photosUrl+'/upload',{'Content-Type':'image/jpeg','x-prism-ticket':ticket},file)
    check(/^[a-f0-9-]{36}$/.test(id),'Не получена ссылка на фото.')
    links.push(photosUrl+'/'+id+'.jpg')
  }
  return links
}

export function validate({mode,targets},files,dimensions) {
  check(['append','replace'].includes(mode),'Выберите способ загрузки.')
  check(targets.length>=1 && targets.length<=2 && new Set(targets.map(t=>t.provider)).size===targets.length,'Выберите площадки.')
  for(const {provider,kind,value} of targets) {
    check(value && value.length<=256,'Укажите артикул товара.')
    check((provider==='wb' && ['vendorCode','nmID'].includes(kind)) || (provider==='ozon' && ['sku','offer'].includes(kind)),'Неверный тип артикула.')
    if(kind==='nmID' || kind==='sku') check(/^[1-9]\d{0,14}$/.test(value),'Для SKU Ozon и nmID WB нужны цифры.')
  }
  check(files.length && files.length<=30 && files.length===dimensions.length,'Выберите от 1 до 30 фото.')
  check(files.reduce((n,f)=>n+f.size,0)<=96000000,'Пакет больше 96 МБ. Уменьшите ширину.')
  files.forEach((file,i)=>{
    const {width,height}=dimensions[i], prefix='Фото '+(i+1)+' · '
    check(file.type==='image/jpeg' && file.size>0,prefix+'нужен JPG.')
    if(targets.some(t=>t.provider==='ozon')) {
      check(file.size<=10000000,prefix+'максимум 10 МБ для Ozon.')
      check(width>=200 && height>=200 && width<=4320 && height<=7680,prefix+'для Ozon нужен размер от 200 × 200 до 4320 × 7680.')
    }
    if(targets.some(t=>t.provider==='wb')) {
      check(file.size<=32000000,prefix+'максимум 32 МБ для WB.')
      check(width>=700 && height>=900,prefix+'для WB нужно минимум 700 × 900. Увеличьте ширину.')
    }
  })
}

export async function prepareBatch(api,options,files,dimensions) {
  validate(options,files,dimensions)
  const snapshots=await Promise.all(options.targets.map(api.preview))
  const cards=snapshots.map(snapshot=>snapshot.card)
  const plans=cards.map(card=>placement(card,options.mode,files.length,api.wbType))
  const wbReadAt=snapshots.find(snapshot=>snapshot.card.provider==='wb')?.readAt
  return {api,cards,plans,options,files,dimensions,relay:plans.some(p=>p.links),wbReadAt,created:Date.now(),used:false}
}

export async function publish(batch,confirmed,allowed,progress,host=share) {
  const {api,cards,options,files,plans,relay}=batch
  check(!batch.used && Date.now()-batch.created<300000,'Проверка устарела. Проверьте карточки заново.')
  check(options.mode==='append'||confirmed===true,'Подтвердите замену.')
  check(!relay||allowed===true,'Подтвердите создание ссылок.')
  batch.used=true
  const basic = api.wbType!=='personal' && plans.some(p=>p.provider==='wb')
  check(!basic || Date.now()-batch.wbReadAt<120000,'Проверка WB устарела. Проверьте карточку ещё раз.')
  const links=relay ? await host(files,progress) : []
  if(!basic || plans.length>1) progress('Повторно проверяем '+(basic?'Ozon':'галереи')+'…')
  // Basic WB tokens can be throttled on a second read. Use the reviewed snapshot for at most two minutes.
  const latest=await Promise.all(options.targets.map((t,i)=>basic && t.provider==='wb' ? cards[i] : api.read(t)))
  check(!basic || Date.now()-batch.wbReadAt<120000,
    'Проверке WB больше двух минут. Сверьте галерею заново, когда площадка разрешит следующий запрос.')
  check(JSON.stringify(cards)===JSON.stringify(latest),'Карточка изменилась. Проверьте фото повторно.')
  progress('Отправляем фото. Дождитесь ответа площадок.')
  const results=await Promise.all(plans.map(async(plan,i)=>{
    const card=cards[i]
    try {
      if(card.provider==='wb') return plan.links ? await api.replaceWb(card,links,options.mode) : await api.sendWb(card,plan.first,files,progress)
      return {provider:'ozon',task:await api.sendOzon(card,options.mode,links)}
    } catch(e) { return {provider:card.provider,error:explain(e)} }
  }))
  batch.files=[]
  return results
}

export async function verifyResult({api,options,plans},results) {
  return Promise.all(results.map(async(r,i)=>{
    const plan=plans[i]
    try {
      const service=r.task ? await api.task(r.task,plan.code) : ''
      const now=await api.read(options.targets[i])
      check(now.id===plan.id,'Карточка изменилась.')
      return {provider:plan.provider,service,count:now.photos.length,expected:plan.after,missingVideo:plan.video&&!now.video}
    } catch(e) {return {provider:plan.provider,error:explain(e)}}
  }))
}
