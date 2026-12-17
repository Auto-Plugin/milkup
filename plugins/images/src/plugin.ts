import { definePlugin } from '@milkup/plugin-sdk'
import { policies } from './format'
import type {
  SdkPluginActivationContext,
  SdkPluginCommandContext,
  SdkPluginRendererContext,
  SdkRendererOutput,
} from '@milkup/plugin-sdk'
import { createController, type State } from './controller'

let controller: ReturnType<typeof createController> | undefined
let visible = false
export default definePlugin({
  activate(context: SdkPluginActivationContext) {
    void controller?.dispose()
    visible = false
    const current = createController(
      context.host.storage,
      () => {
        if (visible && controller === current)
          void context.host.ui?.requestUpdate('images-panel').catch(() => {})
      },
      async (message) => {
        if (controller === current) await context.host.ui?.notify({ kind: 'error', message })
      },
    )
    controller = current
    return {
      dispose() {
        if (controller === current) {
          controller = undefined
          visible = false
        }
        return current.dispose()
      },
    }
  },
  deactivate() {
    const previous = controller
    controller = undefined
    visible = false
    return previous?.dispose()
  },
  commands: {
    'images.choose': (context: SdkPluginCommandContext) => {
      void controller?.choose(context.host)
    },
    'images.details': () => controller?.change('details', ''),
    'images.insertUrl': (context: SdkPluginCommandContext) => {
      void controller?.insertUrl(context.host)
    },
    'images.paste': (context: SdkPluginCommandContext, input: unknown) => {
      void controller?.paste(context.host, input)
    },
    'images.change': (_context: SdkPluginCommandContext, input: unknown) => {
      if (!input || typeof input !== 'object') return
      const { field, value } = input as Record<string, unknown>
      if (typeof field === 'string' && typeof value === 'string') controller?.change(field, value)
    },
    'images.cancel': () => {
      void controller?.cancel()
    },
  },
  renderers: {
    'images-panel': (context: SdkPluginRendererContext): SdkRendererOutput => {
      if (context.node?.phase === 'dispose' || context.node?.visible === false) {
        visible = false
        void controller?.close()
        return ''
      }
      visible = true
      return render(controller?.state)
    },
  },
})
const text = (value: string, role?: string): SdkRendererOutput => ({
  type: 'element',
  tag: 'span',
  text: value,
  ...(role ? { attributes: { role } } : {}),
})
const button = (command: string, label: string, disabled: boolean): SdkRendererOutput => ({
  type: 'element',
  tag: 'button',
  text: label,
  disabled,
  action: { command },
  attributes: { class: 'dialog-button secondary', 'aria-label': label },
})
const messages: Record<State['phase'], string> = {
  idle: '单击图片编辑 Markdown，双击预览和复制。',
  preparing: '正在确认图片保存位置…',
  choosing: '可选择最多 8 张 PNG、JPEG、WebP、GIF、BMP 或静态 SVG 图片。',
  staging: '正在保存图片资源…',
  applying: '正在将图片引用插入文档…',
  done: '图片已插入。撤销可移除引用，已保存的文件会保留。',
  cancelled: '已取消待处理导入。',
  error: '',
}
export function render(state?: State): SdkRendererOutput {
  const busy = !!state && ['preparing', 'choosing', 'staging', 'applying'].includes(state.phase)
  const disabled = !state || state.initializing || busy
  const policy = state?.policy ?? 'document'
  const help: Record<State['policy'], string> = {
    document: '与 Markdown 文件放在一起。未保存的文档会先提示另存为。',
    assets: '保存在文档旁的 assets 文件夹。',
    'document-assets': '按文件名分开保存，例如 笔记.assets。',
    custom: '自动创建文档下的子目录，另存为时一起复制。',
    folder: '由系统选择文件夹。文档使用绝对路径，移动到其他设备前请先处理图片。',
    base64: '无需先保存文档。图片随正文保存，每批原图合计最多 1.5 MB。',
    upload: '上传前由桌面端确认地址及请求参数。请勿上传敏感内容。',
  }
  const field = (
    key: 'directory' | 'title' | 'link' | 'linkTitle' | 'url',
    label: string,
    placeholder: string,
  ): SdkRendererOutput => ({
    type: 'field',
    key,
    label,
    kind: 'text',
    value: state?.[key] ?? '',
    disabled,
    onChange: { command: 'images.change' },
    placeholder,
  })
  const children: SdkRendererOutput[] = [
    text(
      '选择图片，或在编辑器内粘贴、拖入图片。单张最多 16 MiB，静态 SVG 最多 2 MiB。一次最多 8 张。',
    ),
    {
      type: 'field',
      key: 'policy',
      kind: 'select',
      label: '保存方式',
      value: policy,
      disabled,
      onChange: { command: 'images.change' },
      options: [...policies],
      help: help[policy],
    },
    ...(policy === 'custom' ? [field('directory', '相对目录', '例如 images/截图')] : []),
    {
      type: 'field',
      key: 'alt',
      kind: 'text',
      label: '替代文本',
      value: state?.alt ?? '',
      disabled,
      onChange: { command: 'images.change' },
      invalid: !!state?.invalidAlt,
      help: state?.invalidAlt ?? '简要描述图片内容，最多 512 个字符；留空表示装饰性图片。',
      placeholder: '例如：项目结构示意图',
    },
  ]
  children.push(
    button('images.details', state?.details ? '收起更多选项' : '标题、链接和网络图片', disabled),
  )
  if (state?.details) {
    children.push(
      field('title', '图片标题', '可选，悬停时显示'),
      field('link', '点击跳转地址', 'https://…'),
      ...(state.link ? [field('linkTitle', '链接标题', '可选')] : []),
      field('url', '图片网址', 'https://…'),
      button(
        'images.insertUrl',
        '直接插入网址',
        disabled || !state.url || !!state.invalidAlt || !!state.invalidOptions,
      ),
      text('插入网址只写入 Markdown。网络预览由桌面端单独控制。'),
    )
  }
  if (state?.invalidOptions) children.push(text(state.invalidOptions, 'alert'))
  if (state?.fileName) children.push(text(`图片：${state.fileName}`))
  const status = !state || state.initializing ? '正在读取导入策略…' : messages[state.phase]
  if (status) children.push(text(status, 'status'))
  if (state?.error) children.push(text(state.error, 'alert'))
  if (state?.warning) children.push(text(state.warning, 'status'))
  children.push({
    type: 'element',
    tag: 'span',
    attributes: { class: 'plugin-actions' },
    children: [
      button(
        'images.choose',
        state?.phase === 'error' ? '重新选择图片' : '选择并插入图片',
        disabled || !!state?.invalidAlt || !!state?.invalidOptions,
      ),
      button('images.cancel', '取消导入', !busy),
    ],
  })
  return { type: 'element', tag: 'span', attributes: { class: 'plugin-form' }, children }
}
