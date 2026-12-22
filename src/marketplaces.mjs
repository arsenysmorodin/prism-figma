import { check, explain, Problem } from './errors.mjs'

const ozon = 'https://api-seller.ozon.ru'
const wb = 'https://content-api.wildberries.ru'
const label = { ozon: 'Ozon', wb: 'WB' }

export function wbTokenKind(token) {
  check(token, 'Подключите Wildberries в настройках.')
  let claims
  try {
    const parts = token.split('.')
    if (parts.length === 3 && parts.every(Boolean)) {
      claims = JSON.parse(atob(parts[1].replace(/-/g,'+').replace(/_/g,'/')))
    }
  } catch {}
  check(claims && Number.isSafeInteger(claims.s), 'Вставьте токен WB целиком из раздела «Интеграции».')
  check(!claims.t && claims.acc !== 2, 'Тестовый токен WB работает только в песочнице.')
  const type = claims.acc === 3 && claims.for === 'self' ? 'personal' :
    claims.acc === 1 && !claims.for ? 'basic' : null
  check(type, 'Используйте персональный или базовый токен WB. Сервисные токены не поддерживаются.')
  return {type, claims}
}

export function validateWbToken(token, selected = 'basic') {
  const {type,claims} = wbTokenKind(token)
  check(type === selected, type === 'personal' ?
    'Это персональный токен WB. Выберите «Персональный» для собственной локальной интеграции.' :
    'Это базовый токен WB. Выберите «Базовый».')
  check(!claims.exp || claims.exp * 1000 > Date.now(), 'Истёк срок токена WB.')
  check(claims.s & 2, 'У токена WB нет прав на «Контент».')
  check(!(claims.s & (1 << 30)), 'Токен WB позволяет только чтение. Нужна запись контента.')
  return type
}

async function request(fetcher, provider, path, headers, body) {
  const multipart = body instanceof FormData
  const prefix = label[provider] + ' · '
  try {
    const r = await fetcher((provider === 'ozon' ? ozon : wb) + path, {
      method: 'POST', credentials:'omit', referrerPolicy:'no-referrer', redirect: 'error', signal: AbortSignal.timeout(multipart ? 60000 : 20000),
      headers: multipart ? headers : { ...headers, 'Content-Type': 'application/json' },
      body: multipart ? body : JSON.stringify(body)
    })
    const value = await r.json().catch(() => null)
    check(r.status !== 400 || provider !== 'ozon', prefix + 'проверьте Client-Id, артикул и параметры запроса (400).')
    check(![401,403].includes(r.status), prefix + 'проверьте ключ и его права (' + r.status + ').')
    if (r.status===429) {
      const wait=Number(r.headers.get('X-Ratelimit-Retry')||r.headers.get('Retry-After'))
      throw new Problem(prefix+'лимит запросов. '+(wait>0?'Повторите через '+Math.ceil(wait/60)+' мин.':
        'Подождите перед повторной проверкой.'))
    }
    check(r.ok && value && typeof value === 'object', prefix + 'нет подтверждения от API (HTTP ' + r.status + ').')
    check(!value.error && !value.errorText && !value.errors?.length, prefix + 'API отклонил запрос. Проверьте данные карточки.')
    return value
  } catch (error) {
    if (error instanceof Problem) throw error
    throw new Problem(prefix + 'нет ответа. Проверьте сеть и текущее состояние карточки.')
  }
}

function urls(input) {
  const values = typeof input === 'string' ? [input] : input
  check(Array.isArray(values) && values.every(x => typeof x === 'string' && /^https?:\/\//i.test(x)),
    'Ozon · не удалось прочитать ссылки на старые фото. Загрузка остановлена.')
  return values
}

export function ozonCard(data, target) {
  const product = data.items?.[0]
  check(data.items?.length === 1 && product?.id && product.offer_id && !product.is_archived &&
    (target.kind === 'sku' ? String(product.sku) === target.value : product.offer_id === target.value),
    'Ozon · проверьте артикул или SKU. Активная карточка не найдена.')
  const main = urls(product.primary_image)
  const rest = urls(product.images)
  const colors = urls(product.color_image || [])
  check(main.length <= 1 && colors.length <= 1, 'Ozon · неожиданная структура фото. Загрузка остановлена.')
  // The main URL can also be the first element of images.
  const photos = main.length && main[0] !== rest[0] ? [...main, ...rest] : [...rest]
  return { provider: 'ozon', id: String(product.id), code: product.offer_id,
    title: product.name, color: colors[0] || '', photos }
}

function matchesWb(card, target) {
  return target.kind === 'vendorCode' ? card.vendorCode === target.value : String(card.nmID) === target.value
}

export function wbCard(data, target) {
  const found = data.cards?.filter(card => matchesWb(card, target))
  check(found?.length, 'WB · карточка с таким артикулом не найдена.')
  check(found.length === 1, 'WB · несколько карточек с таким артикулом продавца. Укажите nmID нужной карточки.')
  const card = found[0]
  check(/^[1-9]\d{0,14}$/.test(String(card.nmID)), 'WB · у найденной карточки нет корректного nmID.')
  check(Array.isArray(card.photos) || card.photos === null, 'WB · не удалось прочитать галерею.')
  const photos = (card.photos || []).map(p => p?.big)
  check(photos.every(Boolean), 'WB · нет ссылок на старые фото.')
  return { provider: 'wb', id: String(card.nmID), code: card.vendorCode, title: card.title,
    photos, video: card.video || '', version: card.updatedAt }
}

export function placement(card, mode, count, wbType = 'basic') {
  check(['append', 'replace'].includes(mode), 'Выберите способ загрузки.')
  check(Number.isInteger(count) && count > 0 && count <= 30, 'Выберите от 1 до 30 фото.')
  const before = card.photos.length
  const first = mode === 'append' ? before + 1 : 1
  const after = first + count - 1
  check(after <= 30, label[card.provider] + ' · уже есть ' + before + ' фото. В карточке поместится до 30.')
  // Basic tokens cannot send bursts. With a personal token use direct slots whenever possible.
  const links = card.provider === 'ozon' || after < before || (wbType === 'basic' && count > 1)
  if(card.provider==='wb' && links && mode==='append') {
    check(card.photos.every(u=>/^https:\/\/.+\.(jpe?g|webp|png|gif|bmp)(?:\?.*)?$/i.test(u)),
      'WB · старые фото не имеют прямых ссылок. Добавляйте по одному фото.')
  }
  if (card.provider === 'wb' && links && card.video) {
    check(/^https:\/\/.+\.(mp4|mov)$/i.test(card.video),
      'WB · нет прямой ссылки на видео. Чтобы сохранить его, можно добавить в конец одно фото.')
  }
  return { provider: card.provider, id: card.id, title: card.title, code: card.code,
    first, before, after, links, video: Boolean(card.video) }
}

export function ozonPayload(card, mode, links) {
  const gallery = mode === 'append' ? [...card.photos, ...links] : links
  return { items: [{ offer_id: card.code, primary_image: gallery[0],
    images: gallery.slice(1), color_image: card.color }] }
}

export function marketplace(keys, fetcher = fetch, wait = ms => new Promise(resolve => setTimeout(resolve,ms))) {
  const wbType = keys.wbType || 'basic'
  const previews = { ozon: new Map(), wb: new Map() }
  function oz(path, body) {
    check(keys.companyToken || (keys.client && keys.apiKey), 'Подключите Ozon в настройках.')
    return request(fetcher, 'ozon', path, { 'Client-Id': keys.client, 'Api-Key': keys.apiKey }, body)
  }

  function wild(path, body, extra = {}) {
    if (!keys.companyToken) validateWbToken(keys.token,wbType)
    return request(fetcher, 'wb', path, { Authorization: keys.token, ...extra }, body)
  }

  async function lookup(target) {
    if (target.provider === 'ozon') {
      const field = target.kind === 'sku' ? 'sku' : 'offer_id'
      return ozonCard(await oz('/v3/product/info/list', { [field]: [target.value] }), target)
    }
    const limit = 100
    const settings = { sort: { ascending: true }, cursor: { limit }, filter: { withPhoto: -1, textSearch: target.value } }
    const matches = new Map()
    const cursors = new Set()
    while (true) {
      const page = await wild('/content/v2/get/cards/list?locale=ru', { settings })
      check(Array.isArray(page.cards), 'WB · не удалось прочитать список карточек.')
      for (const card of page.cards) {
        if (matchesWb(card, target)) matches.set(String(card.nmID), card)
      }
      if (matches.size > 1 || (target.kind === 'nmID' && matches.size)) break
      if ((page.cursor?.total ?? page.cards.length) < limit) break
      const { updatedAt, nmID } = page.cursor || {}
      const cursorKey = JSON.stringify([updatedAt, nmID])
      check(updatedAt && nmID && !cursors.has(cursorKey), 'WB · не удалось проверить все совпадения. Укажите nmID.')
      cursors.add(cursorKey)
      settings.cursor = { limit, updatedAt, nmID }
    }
    return wbCard({ cards: [...matches.values()] }, target)
  }

  function preview(target) {
    const cache = previews[target.provider]
    const key = JSON.stringify([target.kind, target.value])
    const readAt = Date.now()
    const cached = cache.get(key)
    if (cached && readAt - cached.readAt < 60000) return cached.snapshot
    cache.delete(key)
    if (cache.size >= 100) cache.delete(cache.keys().next().value)
    const snapshot = lookup(target).then(card => ({ card, readAt })).catch(error => {
      if (cache.get(key)?.snapshot === snapshot) cache.delete(key)
      throw error
    })
    cache.set(key, { readAt, snapshot })
    return snapshot
  }

  function read(target) {
    previews[target.provider].clear()
    return lookup(target)
  }

  async function sendOzon(card, mode, links) {
    previews.ozon.clear()
    const data = await oz('/v2/product/pictures/import', ozonPayload(card, mode, links))
    check(/^[1-9]\d*$/.test(String(data.task_id)) && (typeof data.task_id === 'string' || Number.isSafeInteger(data.task_id)),
      'Ozon · нет номера задания. Проверьте галерею перед повтором.')
    return String(data.task_id)
  }

  async function task(taskId, offer) {
    const result = await oz('/v1/product/import/info', { task_id: taskId })
    const item = result.result?.items?.find(row => row.offer_id === offer)
    if (!item) return 'В очереди'
    if (item.errors?.some(e => e.level !== 'warning') || item.status === 'failed') return 'Ошибка импорта. Проверьте карточку Ozon.'
    return ({ imported: 'Импорт обработан', skipped: 'Изменения пропущены', moderating: 'На модерации' })[item.status] || 'В обработке'
  }

  async function sendWb(card, first, files, progress = () => {}) {
    previews.wb.clear()
    check(files.length===1 || wbType==='personal','WB · для нескольких фото с базовым токеном нужен единый список ссылок.')
    let accepted = 0
    try {
      for (const file of files) {
        if (accepted) await wait(700)
        const slot = first + accepted
        progress('Отправляем в WB · '+(accepted+1)+' из '+files.length)
        const form = new FormData()
        form.append('uploadfile', file instanceof Blob ? file : new Blob([file],{type:'image/jpeg'}), slot+'.jpg')
        const result = await wild('/content/v3/media/file', form, {
          'X-Nm-Id': card.id, 'X-Photo-Number': String(slot)
        })
        check(result.error === false, 'WB · нет подтверждения приёма файла.')
        accepted++
      }
      return {provider:'wb', accepted}
    } catch(error) {
      return {provider:'wb', accepted, error:explain(error), uncertain:first+accepted}
    }
  }
  async function replaceWb(card, links, mode) {
    previews.wb.clear()
    check(mode==='append'||mode==='replace','Укажите способ загрузки WB.')
    const data=mode==='append' ? [...card.photos,...links] : [...links]
    if(card.video)data.push(card.video)
    const result = await wild('/content/v3/media/save', { nmId: Number(card.id), data })
    check(result.error === false, 'WB · нет подтверждения приёма списка ссылок.')
    return { provider: 'wb', accepted: links.length }
  }
  return { preview, read, sendOzon, sendWb, replaceWb, task, wbType }
}
