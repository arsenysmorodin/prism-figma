// All marketplace requests originate here. The plugin receives only gallery plans and results.
import { createInterface } from 'node:readline'
import { openAsBlob } from 'node:fs'
import { marketplace } from '../src/marketplaces.mjs'
import { prepareBatch, publish, verifyResult } from '../src/workflow.mjs'
import { explain } from '../src/errors.mjs'

let api, currentKeys
async function execute({action, keys, options, images, snapshot, results, confirmed}) {
  const signature = JSON.stringify(keys)
  if (signature !== currentKeys) {
    api = marketplace(keys)
    currentKeys = signature
  }
  if (action === 'prepare') {
    const files = images.map(image => ({type:'image/jpeg', size:image.size}))
    const batch = await prepareBatch(api, options, files, images)
    const {cards, plans, relay, wbReadAt, created} = batch
    return {cards, plans, options, relay, wbReadAt, created}
  }
  const batch = {...snapshot, api}
  if (action === 'verify') return verifyResult(batch, results)
  if (action !== 'publish') throw Error('Unknown action')
  batch.files = await Promise.all(images.map(image => openAsBlob(image.path, {type:'image/jpeg'})))
  return publish(batch, confirmed, true, () => {}, async () => images.map(image => image.url))
}

for await (const line of createInterface({input:process.stdin})) {
  let response
  try { response = {value:await execute(JSON.parse(line))} }
  catch (error) { response = {error:explain(error)} }
  process.stdout.write(JSON.stringify(response)+'\n')
}
