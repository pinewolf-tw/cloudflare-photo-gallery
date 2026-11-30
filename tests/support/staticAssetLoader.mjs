import { extname } from 'node:path'
import { registerHooks } from 'node:module'

const TEST_ASSET_EXTENSIONS = new Set(['.jpeg', '.jpg', '.png', '.svg', '.webp'])

registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && TEST_ASSET_EXTENSIONS.has(extname(new URL(url).pathname).toLowerCase())) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `export default ${JSON.stringify(url)};`,
      }
    }
    return nextLoad(url, context)
  },
})
