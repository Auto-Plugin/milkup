import type { SyntaxNode } from '@milkup/markdown'

export function inlineTitle(node: SyntaxNode, escape: (value: string) => string): string {
  return typeof node.data?.title === 'string' ? ` title="${escape(node.data.title)}"` : ''
}

export function imageAlt(label: string): string {
  return label.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/g, '$1')
}

/** Only raster data URLs may be embedded. Native output verifies the decoded image as well. */
export function embeddedImage(url: string): boolean {
  const comma = url.indexOf(',')
  if (comma < 0 || !/^data:image\/(?:png|jpeg|gif|webp|bmp);base64$/i.test(url.slice(0, comma)))
    return false
  const payload = url.slice(comma + 1)
  return payload.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(payload)
}
