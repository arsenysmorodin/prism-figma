figma.showUI(__html__, { width: 444, height: 654, themeColors: true })
var revision = 0
var tokenKey = 'prism-company-prism-figma-arsenysmorodin.msk1.amvera.tech'
function post(message) { figma.ui.postMessage(message) }

function selected() {
  return figma.currentPage.selection.slice().sort(function(a, b) {
    var aa = a.absoluteBoundingBox || a
    var bb = b.absoluteBoundingBox || b
    return aa.y - bb.y || aa.x - bb.x
  })
}

async function refresh() {
  var version = ++revision
  var nodes = selected()
  var invalid = nodes.length > 30 ? 'Выберите до 30 фреймов.' : ''
  if (nodes.some(function(n) { return !n.visible || !n.width || !n.height || !n.exportAsync })) {
    invalid = 'Выберите видимые фреймы с ненулевым размером.'
  }
  post({ type: 'selection', version: version, error: invalid, nodes: invalid ? [] : nodes.map(function(n) {
    return { id: n.id, name: n.name, width: n.width, height: n.height }
  }) })
  if (invalid) return
  for (var node of nodes) {
    if (revision !== version) return
    try {
      var bytes = await node.exportAsync({ format: 'JPG', useAbsoluteBounds: true,
        constraint: { type: 'SCALE', value: Math.min(2, 270 / Math.max(node.width, node.height)) } })
      post({ type: 'thumb', version: version, id: node.id, data: figma.base64Encode(bytes) })
    } catch (error) { post({ type: 'thumb', version: version, id: node.id, data: '' }) }
  }
}

figma.ui.onmessage = async function(message) {
  try {
    if (message.type === 'init') {
      var keys = null
      try { keys = await figma.clientStorage.getAsync(tokenKey) } catch (err) {
        post({ type:'access', storageFailed:true })
        await refresh()
        return
      }
      post({ type:'access', keys:keys || null })
      await refresh()
    } else if (message.type === 'remember') {
      try {
        if (message.keys) await figma.clientStorage.setAsync(tokenKey, message.keys)
        else await figma.clientStorage.deleteAsync(tokenKey)
        post({ type:'stored', ok:true })
      } catch (err) { post({ type:'stored', ok:false }) }
    } else if (message.type === 'refresh') {
      await refresh()
    } else if (message.type === 'export') {
      var nodes = selected()
      var ids = message.ids
      if (message.version !== revision || !ids.length || ids.length !== nodes.length || ids.length > 30 ||
          !nodes.every(function(n) { return ids.indexOf(n.id) >= 0 }) ||
          [0,900,1200,1500,1800].indexOf(message.width) < 0) throw Error()
      for (var id of ids) {
        var node = nodes.find(function(n) { return n.id === id })
        var width = message.width || Math.round(node.width)
        var height = Math.round(node.height * width / node.width)
        if (width < 1 || height < 1 || width > 7680 || height > 7680 || width * height > 32000000) {
          post({ type: 'failure', error: 'Слишком большой или узкий кадр. Проверьте размеры.', version: message.version })
          return
        }
        var bytes = await node.exportAsync({ format: 'JPG', useAbsoluteBounds: true,
          constraint: { type: 'WIDTH', value: width } })
        if (revision !== message.version) return
        post({ type: 'image', version: revision, bytes: bytes, id: id })
      }
      post({ type: 'complete', version: revision })
    }
  } catch (error) {
    post({ type: 'failure', error: 'Не удалось подготовить фото. Обновите выделение и проверьте права на экспорт.' })
  }
}
figma.on('selectionchange', refresh)
figma.on('currentpagechange', refresh)
