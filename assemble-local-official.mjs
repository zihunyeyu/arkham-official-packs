import { createHash } from 'node:crypto'
import {
  copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const contentRoot = 'Mods/official-content-pack'
const unitId = /^[a-z0-9][a-z0-9_-]*$/
const assetId = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i
const allowedRoots = new Set(['fragments', 'products', 'asset-layouts', 'assets', 'runtime'])
const load = (file) => JSON.parse(readFileSync(file, 'utf8'))
const save = (file, value) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value) + '\n')
}
const url = (path) => pathToFileURL(path).href
const digest = (data) => createHash('sha256').update(data).digest('hex')

function inside(root, target) {
  const difference = relative(root, target)
  return difference !== '..' && !difference.startsWith('..' + sep) && !isAbsolute(difference)
}

function* ordinaryFiles(directory) {
  if (!lstatSync(directory).isDirectory()) throw Error('Expected ordinary package directory: ' + directory)
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, item.name)
    if (item.isDirectory()) yield* ordinaryFiles(path)
    else if (item.isFile()) yield path
    else throw Error('Unexpected non-regular content: ' + path)
  }
}

function copyContent(plan, store, runtime) {
  const occupied = new Set()
  const definitions = []
  const products = []
  for (const item of plan) {
    if (item.version !== '1.0.7' || !unitId.test(item.id)) throw Error('Unexpected product unit: ' + item.id)
    const root = join(store, 'packages', item.id)
    const manifest = load(join(root, 'manifest.json'))
    if (manifest.id !== item.id || manifest.version !== item.version || manifest.runtime !== 'native' ||
        !['official-dependency', 'official-product'].includes(manifest.packageKind)) {
      throw Error('Unexpected product manifest: ' + item.id)
    }
    if (item.explicit) {
      if (manifest.packageKind !== 'official-product') throw Error('Explicit unit is not an official product: ' + item.id)
      products.push(manifest.packId ?? item.id)
    }
    if (item.id.startsWith('official-definitions-')) definitions.push(manifest)
    const payload = join(root, 'files')
    for (const path of ordinaryFiles(payload)) {
      const name = relative(payload, path).split(sep).join('/')
      if (!name.startsWith(contentRoot + '/') && !allowedRoots.has(name.split('/')[0])) {
        throw Error('Package payload is outside the official content layout: ' + name)
      }
      const identity = name.toLowerCase()
      if (occupied.has(identity)) throw Error('Duplicate virtual content path: ' + name)
      occupied.add(identity)
      const target = join(runtime, name)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(path, target)
    }
  }
  return { definitions, products }
}

async function buildOfficialContent(runtime, definitions, products) {
  const official = join(runtime, contentRoot)
  const collections = new Map(load(join(official, 'image-series.json')).collections.map((id) => {
    if (!unitId.test(id)) throw Error('Invalid collection ID: ' + id)
    return [id, { cards: [], translations: [] }]
  }))
  const defined = []
  for (const unit of definitions) {
    const key = unit.id.slice('official-definitions-'.length)
    const payload = load(join(runtime, 'fragments', key + '.json'))
    const group = collections.get(payload.collectionId)
    if (!group || payload.packId !== (unit.packId ?? key) || payload.domain !== unit.domain ||
        !Array.isArray(payload.cards) || !Array.isArray(payload.translations)) {
      throw Error('Product printings do not match their unit: ' + unit.id)
    }
    group.cards.push(...payload.cards)
    group.translations.push(...payload.translations)
    if (!unit.domain || unit.domain === 'story') defined.push(payload.packId)
  }
  for (const [id, group] of collections) {
    const folder = join(official, 'collections', id)
    save(join(folder, 'cards.json'), group.cards)
    save(join(folder, 'locales/zh-CN/cards.json'), group.translations)
  }
  const rows = [...collections.values()].flatMap((group) => group.cards)
  const registry = join(official, 'registry')
  const { officialProducts } = await import(url(join(registry, 'products.mjs')))
  const { dependencyInvestigators } = await import(url(join(registry, 'physical-visibility.mjs')))
  const routes = load(join(official, 'physical-routes.json'))
  const eligible = officialProducts([...collections.keys()], routes, rows, new Set(products)).select()
  const definitionIds = [...new Set(defined)]
  const available = new Set(definitionIds)
  const campaignIds = routes.filter((route) => eligible.allowsRoute(route) &&
    route.definitionIds.every((id) => available.has(id))).map((route) => route.id)
  save(join(official, 'installed-products.json'), { schema: 1, productIds: products, definitionIds, campaignIds })
  const { artworkHidden } = dependencyInvestigators(rows, products)
  const artBase = join(official, 'installed-assets')
  mkdirSync(artBase, { recursive: true })
  for (const file of ordinaryFiles(join(runtime, 'asset-layouts'))) {
    const layout = load(file)
    if (!assetId.test(layout.id) || basename(file) !== layout.id + '.json') {
      throw Error('Unexpected artwork layout: ' + basename(file))
    }
    const art = join(artBase, layout.id)
    if (!existsSync(art)) continue
    const byName = new Map()
    for (const image of ordinaryFiles(art)) {
      const name = relative(art, image).split(sep).join('/')
      const match = name.match(/^(?:[a-z]{2}(?:-[a-z0-9]+)?\/)?(?:cards|portraits|mini-cards)\/(\d+[a-z]*)(?:[-_.]|$)/i)
      const face = match?.[1].toLowerCase()
      if (face && (artworkHidden.has(face) || artworkHidden.has(face.replace(/[ab]$/, '')))) {
        unlinkSync(image)
      } else {
        byName.set(name, digest(readFileSync(image)))
      }
    }
    const files = [...byName.keys()].sort()
    const summary = files.map((name) => name + '\0' + byName.get(name) + '\n').join('')
    save(join(art, 'asset-manifest.json'), { ...layout, digest: 'sha256:' + digest(summary), files })
  }
}

async function main(args) {
  if (args.length !== 3) {
    throw Error('Usage: node assemble-local-official.mjs <compatible-Core> <installed-store> <new-runtime-directory>')
  }
  const host = realpathSync(args[0])
  const store = realpathSync(args[1])
  const outputParent = realpathSync(dirname(resolve(args[2])))
  const output = join(outputParent, basename(resolve(args[2])))
  if (existsSync(output) || inside(host, output) || inside(store, output)) {
    throw Error('Choose a new output directory outside the host and installation store.')
  }
  const { productCommand } = await import(url(join(host, 'tools/product-install.mjs')))
  const checked = () => productCommand('list-products', ['--store', store, '--json'], { write: () => {} }).packages
  const snapshot = () => readFileSync(join(store, 'state.json'))
  const original = snapshot()
  const plan = checked()
  if (!plan.some(({ id }) => id === 'official-runtime') || plan.some(({ version }) => version !== '1.0.7')) {
    throw Error('Install official version 1.0.7 into a dedicated store before assembly.')
  }
  const temporary = mkdtempSync(join(outputParent, '.official-assembly-'))
  try {
    const { definitions, products } = copyContent(plan, store, temporary)
    if (!products.length) throw Error('No products were explicitly installed.')
    if (!original.equals(snapshot()) || JSON.stringify(checked()) !== JSON.stringify(plan)) {
      throw Error('The installation changed during assembly.')
    }
    for (const part of ['src', 'sdk', 'package.json']) {
      const source = join(host, part)
      if (lstatSync(source).isSymbolicLink()) throw Error('Expected a regular trusted host path: ' + part)
      cpSync(source, join(temporary, part), { recursive: true, errorOnExist: true, force: false })
    }
    symlinkSync(realpathSync(join(host, 'node_modules')), join(temporary, 'node_modules'), 'junction')
    await buildOfficialContent(temporary, definitions, products)
    mkdirSync(output, { mode: 0o700 })
    try {
      for (const name of readdirSync(temporary)) renameSync(join(temporary, name), join(output, name))
    } catch (error) {
      rmSync(output, { recursive: true, force: true })
      throw error
    }
    console.log(output)
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

await main(process.argv.slice(2))
