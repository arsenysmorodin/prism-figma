import {readFile,writeFile,mkdir} from 'node:fs/promises'
import {Script} from 'node:vm'
import {deflateRawSync,crc32} from 'node:zlib'

// The plugin is a self-contained classic Figma bundle. No remote scripts.
const modules=await Promise.all(['errors','marketplaces','workflow'].map(async name=>
  (await readFile('src/'+name+'.mjs','utf8')).replace(/^import .*$/gm,'').replace(/^export /gm,'')))
const html=(await readFile('src/ui.html','utf8')).replace('/* INLINE_MODULES */',()=>modules.join('\n'))
new Script(html.split('<script>')[1].split('</script>')[0])
await writeFile('figma/ui.html',html)
await mkdir('public',{recursive:true})

// Portable ZIP with deterministic timestamps, no build tools needed for installation.
const entries=[], index=[]
let offset=0
function pack(...fields) {
  return Buffer.concat(fields.map(field=>{
    if(Buffer.isBuffer(field)) return field
    const b=Buffer.alloc(Array.isArray(field)?4:2)
    if(b.length===4)b.writeUInt32LE(field[0]);else b.writeUInt16LE(field)
    return b
  }))
}
for(const item of ['manifest.json','code.js','ui.html']) {
  const name=Buffer.from(item),data=await readFile('figma/'+item),bytes=deflateRawSync(data)
  const common=pack(20,0,8,0,33,[crc32(data)],[bytes.length],[data.length],name.length,0)
  const entry=pack([0x04034b50],common,name,bytes)
  entries.push(entry)
  index.push(pack([0x02014b50],20,common,0,0,0,[0],[offset],name))
  offset+=entry.length
}
const directory=Buffer.concat(index)
await writeFile('public/prism-figma.zip',Buffer.concat([...entries,directory,
  pack([0x06054b50],0,0,index.length,index.length,[directory.length],[offset],0)]))
