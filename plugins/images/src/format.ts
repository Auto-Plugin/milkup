import type { SdkResourcesStrategy } from '@milkup/plugin-sdk'

export const policies = [
  { value: 'document', label: '文档所在目录' },
  { value: 'assets', label: '共享 assets 目录' },
  { value: 'document-assets', label: '文档专属目录（文档名.assets）' },
  { value: 'custom', label: '自定义相对目录' },
  { value: 'folder', label: '指定文件夹（绝对路径）' },
  { value: 'base64', label: '嵌入文档（Base64）' },
  { value: 'upload', label: '上传到图床' },
] as const satisfies ReadonlyArray<{ value: SdkResourcesStrategy; label: string }>
export type ImportPolicy = (typeof policies)[number]['value']
export const parsePolicy = (value: unknown): ImportPolicy =>
  policies.find((policy) => policy.value === value)?.value ?? 'document'

export function relativeDirectory(value: string) {
  return value.replace(/^\.\//u, '').replace(/\/$/u, '')
}
export function validDirectory(value: string) {
  const parts = relativeDirectory(value).split('/')
  return (
    value.length <= 384 &&
    parts.length <= 12 &&
    parts.every((part) => !!part && !/[. ]$|[<>:"|?*\\\x00-\x1f\x7f]/u.test(part))
  )
}

function webURL(value: string) {
  if (value.length > 2048 || !/^https?:\/\//i.test(value) || /[<>\x00-\x20\x7f\\]/.test(value))
    throw new Error('请填写有效的 http 或 https 地址。')
  const parsed = new URL(value)
  if (parsed.username || parsed.password) throw new Error('地址不能包含登录凭据。')
  return parsed.href.replace(/\(/g, '%28').replace(/\)/g, '%29')
}

const quote = (value?: string) =>
  value ? ' "' + value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/["\\]/g, '\\$&') + '"' : ''

export interface ImageAttributes {
  title?: string
  link?: string
  linkTitle?: string
}

export function markdownImage(
  alt: string,
  reference: string,
  attributes: ImageAttributes = {},
  remote = false,
): string {
  if (alt.length > 512) throw new Error('替代文本最多 512 个字符。')
  if (remote) reference = webURL(reference)
  else if (!/^milkup-asset:[a-zA-Z0-9_-]{1,128}$/.test(reference)) {
    let decoded: string
    try {
      decoded = decodeURIComponent(reference)
    } catch {
      throw new Error('图片资源引用无效，请重新选择图片。')
    }
    const parts = decoded.split('/')
    if (
      reference.length > 2048 ||
      parts.length > 13 ||
      parts.some((part) => !part || /[. ]$|[:\\\u0000-\u001f\u007f]/.test(part)) ||
      /[:?#\s()<>\\\u0000-\u001f\u007f]/.test(reference) ||
      /%2f|%5c/i.test(reference) ||
      !/\.(?:png|jpe?g|webp|gif|bmp|svg)$/i.test(decoded)
    )
      throw new Error('图片资源引用无效，请重新选择图片。')
  }
  const safeAlt = alt
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/[\\[\]]/g, '\\$&')
  const image = '![' + safeAlt + '](' + reference + quote(attributes.title) + ')'
  return attributes.link
    ? '[' + image + '](' + webURL(attributes.link) + quote(attributes.linkTitle) + ')'
    : image
}
