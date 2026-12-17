export interface ImageUploadConfig {
  readonly endpoint: string
  readonly method: 'POST' | 'PUT'
  readonly bodyType: 'multipart/form-data' | 'application/json'
  readonly fileField: string
  readonly headers: Record<string, string>
  readonly extraBody: Record<string, unknown>
  readonly responseUrlPath: string
}

function fields(raw: string, name: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw.trim() || '{}')
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value as Record<string, unknown>
  } catch {
    /* Never include secrets from a parsing exception in the message. */
  }
  throw new Error(name + '必须是 JSON 对象。')
}

export function parseImageUpload(form: FormData): ImageUploadConfig {
  const value = (name: string) => String(form.get(name) ?? '').trim()
  const endpoint = value('endpoint')
  try {
    const url = new URL(endpoint)
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.hash ||
      /[\s\\]/u.test(endpoint)
    )
      throw Error()
  } catch {
    throw new Error('请填写有效的公开 HTTPS 图床地址，凭据请填写在请求头中。')
  }
  const method = value('method')
  const bodyType = value('bodyType')
  if (method !== 'POST' && method !== 'PUT') throw new Error('请使用 POST 或 PUT。')
  if (bodyType !== 'multipart/form-data' && bodyType !== 'application/json')
    throw new Error('请选择上传格式。')
  const headers = fields(value('headers'), '请求头')
  const extraBody = fields(value('extraBody'), '附加字段')
  const fileField = value('fileField')
  if (!fileField || /["\\\x00-\x1f\x7f]/u.test(fileField) || Object.hasOwn(extraBody, fileField))
    throw new Error('请使用独立的文件字段名。')
  const responseUrlPath = value('responseUrlPath')
  if (responseUrlPath.split('.').some((key) => !key.trim()))
    throw new Error('请填写返回图片地址的字段路径。')
  for (const [key, field] of Object.entries(headers)) {
    if (
      typeof field !== 'string' ||
      /[\r\n]/u.test(field) ||
      /^(?:host|content-type|content-length|connection|transfer-encoding|cookie|origin|referer|proxy-.*)$/iu.test(
        key,
      )
    )
      throw new Error('请求头的值必须是单行字符串。请移除 Host、Content-Type 等自动生成的请求头。')
  }
  return {
    endpoint,
    method,
    bodyType,
    headers: headers as Record<string, string>,
    extraBody,
    fileField,
    responseUrlPath,
  }
}

/** Host-only confirmation. Never expose headers, image bytes, or signed URLs to a Worker. */
export function createImageUploadPrompt() {
  let previous: ImageUploadConfig | undefined
  return (count: number, signal?: AbortSignal): Promise<ImageUploadConfig | undefined> => {
    if (signal?.aborted || document.querySelector('dialog.image-upload'))
      return Promise.resolve(undefined)
    const dialog = document.createElement('dialog')
    dialog.className = 'image-upload'
    dialog.setAttribute('aria-labelledby', 'image-upload-title')
    dialog.innerHTML = [
      '<form autocomplete="off">',
      '<h2 id="image-upload-title">上传图片到图床</h2>',
      '<p data-upload-warning></p>',
      '<label>上传地址<input class="plugin-form-control" name="endpoint" type="url" placeholder="https://…" required maxlength="4096"></label>',
      '<div class="image-upload-row">',
      '<label>请求方法<select class="plugin-form-control" name="method"><option>POST</option><option>PUT</option></select></label>',
      '<label>上传格式<select class="plugin-form-control" name="bodyType"><option>multipart/form-data</option><option value="application/json">JSON（Base64）</option></select></label>',
      '<label>文件字段<input class="plugin-form-control" name="fileField" required maxlength="128" value="file"></label>',
      '</div>',
      '<label>图片地址字段路径<input class="plugin-form-control" name="responseUrlPath" value="data.url" maxlength="256" required></label>',
      '<label>请求头（JSON，可选）<input class="plugin-form-control" name="headers" type="password" maxlength="16384" placeholder="{}" autocomplete="off"></label>',
      '<label>附加字段（JSON，可选）<textarea class="plugin-form-control" name="extraBody" rows="2" maxlength="16384" placeholder="{}" spellcheck="false"></textarea></label>',
      '<p role="alert" hidden></p>',
      '<div class="plugin-actions"><button class="dialog-button secondary" type="button" data-cancel>取消</button>',
      '<button class="dialog-button primary" type="submit">确认上传</button></div></form>',
    ].join('')
    const form = dialog.querySelector('form')!
    const warning = dialog.querySelector<HTMLElement>('[data-upload-warning]')!
    warning.textContent =
      '将把选中的 ' +
      count +
      ' 张图片发送到下方地址。已发送的文件无法通过撤销收回。参数仅在本窗口内保留。'
    if (previous) {
      for (const [name, value] of Object.entries(previous)) {
        const element = form.elements.namedItem(name) as HTMLInputElement
        element.value = typeof value === 'string' ? value : JSON.stringify(value)
      }
    }
    const initialEndpoint = previous?.endpoint
    form.querySelector<HTMLInputElement>('[name="endpoint"]')!.addEventListener('input', () => {
      if ((form.elements.namedItem('endpoint') as HTMLInputElement).value !== initialEndpoint) {
        for (const key of ['headers', 'extraBody'])
          (form.elements.namedItem(key) as HTMLInputElement).value = ''
      }
    })
    return new Promise((resolve) => {
      const cancel = () => finish(undefined)
      const finish = (value: ImageUploadConfig | undefined) => {
        signal?.removeEventListener('abort', cancel)
        dialog.close()
        dialog.remove()
        resolve(value)
      }
      form.addEventListener('submit', (event) => {
        event.preventDefault()
        if (!event.isTrusted || signal?.aborted) return
        try {
          previous = parseImageUpload(new FormData(form))
          finish(previous)
        } catch (error) {
          const alert = form.querySelector<HTMLElement>('[role="alert"]')!
          alert.textContent = error instanceof Error ? error.message : '图床设置无效。'
          alert.hidden = false
        }
      })
      dialog.addEventListener('cancel', (event) => {
        event.preventDefault()
        cancel()
      })
      dialog.querySelector('[data-cancel]')!.addEventListener('click', cancel)
      dialog.addEventListener('keydown', (event) => event.stopPropagation())
      signal?.addEventListener('abort', cancel, { once: true })
      document.body.append(dialog)
      dialog.showModal()
    })
  }
}

/** Local references need a directory, but pasting in a new draft must not force a disk write. */
export type DraftImageChoice = 'save' | 'base64' | 'upload' | 'cancelled'
export function chooseDraftImageDestination(signal?: AbortSignal): Promise<DraftImageChoice> {
  if (signal?.aborted || document.querySelector('dialog.image-upload'))
    return Promise.resolve('cancelled')
  const dialog = document.createElement('dialog')
  dialog.className = 'image-upload'
  dialog.setAttribute('aria-labelledby', 'image-draft-title')
  dialog.innerHTML = [
    '<form><h2 id="image-draft-title">这份文档尚未保存</h2>',
    '<p>保存文档后，图片会放到选定的资源目录。也可以直接嵌入正文，或上传到自己的图床。</p>',
    '<button class="dialog-button primary" type="button" data-choice="save" autofocus>先保存文档</button>',
    '<button class="dialog-button secondary" type="button" data-choice="base64">嵌入正文（合计最多 1.5 MB）</button>',
    '<button class="dialog-button secondary" type="button" data-choice="upload">设置图床并上传…</button>',
    '<button class="dialog-button secondary" type="button" data-choice="cancelled">取消</button></form>',
  ].join('')
  return new Promise((resolve) => {
    const cancel = () => finish('cancelled')
    function finish(choice: DraftImageChoice) {
      signal?.removeEventListener('abort', cancel)
      dialog.close()
      dialog.remove()
      resolve(choice)
    }
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault()
      cancel()
    })
    dialog.addEventListener('click', (event) => {
      if (!event.isTrusted || !(event.target instanceof HTMLButtonElement)) return
      const choice = event.target.dataset.choice
      if (choice === 'save' || choice === 'base64' || choice === 'upload' || choice === 'cancelled')
        finish(choice)
    })
    dialog.addEventListener('keydown', (event) => event.stopPropagation())
    signal?.addEventListener('abort', cancel, { once: true })
    document.body.append(dialog)
    dialog.showModal()
  })
}
