import { definePlugin } from '@milkup/plugin-sdk'
import { prepareRenderer, renderDocuments } from './renderer'

export default definePlugin({
  activate() {
    prepareRenderer()
    return { documentRenderers: { 'diagrams.mermaid': renderDocuments } }
  },
})
