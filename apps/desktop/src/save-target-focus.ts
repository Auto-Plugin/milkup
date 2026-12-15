interface SaveTargetOptions<T> {
  select: (defaultPath: string) => Promise<T>
  documentId: () => string
  currentEditorInput: () => HTMLTextAreaElement | undefined
  blocked: () => boolean
  allowLateWindowFocus: boolean
}

// A GTK dialog may settle before WebKitGTK reports the window's return. Never
// wait for activation in the save operation, or activate the window ourselves.
const returnWindowMs = 300

export function createSaveTargetChooser<T>(options: SaveTargetOptions<T>) {
  let cancelPending: (() => void) | undefined

  return async (defaultPath: string): Promise<T> => {
    cancelPending?.()
    const documentId = options.documentId()
    const owner = options.currentEditorInput()
    if (!owner || document.activeElement !== owner || !document.hasFocus() || options.blocked())
      return options.select(defaultPath)

    const controller = new AbortController()
    const { signal } = controller
    let leftWindow = false
    let timeout: number | undefined
    let deferred: number | undefined
    const cancel = () => {
      controller.abort()
      window.clearTimeout(timeout)
      window.clearTimeout(deferred)
      if (cancelPending === cancel) cancelPending = undefined
    }
    const sameOwner = () =>
      !signal.aborted &&
      leftWindow &&
      options.documentId() === documentId &&
      !options.blocked() &&
      options.currentEditorInput() === owner

    const restore = () => {
      const allowed = document.hasFocus() && document.activeElement === document.body && sameOwner()
      cancel()
      if (allowed) owner.focus({ preventScroll: true })
    }

    cancelPending = cancel
    // Body alone is ambiguous. A newer owner wins even if it later blurs.
    document.addEventListener('focusin', cancel, { capture: true, signal })
    if (options.allowLateWindowFocus) {
      for (const type of ['pointerdown', 'keydown', 'compositionstart', 'visibilitychange'])
        document.addEventListener(type, cancel, { capture: true, signal })
    }
    window.addEventListener(
      'blur',
      () => {
        if (leftWindow && options.allowLateWindowFocus) cancel()
        leftWindow = true
      },
      { signal },
    )
    try {
      return await options.select(defaultPath)
    } finally {
      // While inactive WebKit may still report the proxy. Only decide whether
      // focus was lost after activation, without waiting in the save itself.
      if (
        options.allowLateWindowFocus &&
        !document.hasFocus() &&
        (document.activeElement === document.body || document.activeElement === owner) &&
        sameOwner()
      ) {
        const deadline = performance.now() + returnWindowMs
        timeout = window.setTimeout(cancel, returnWindowMs)
        window.addEventListener(
          'focus',
          () => {
            // Let the native focus sequence and any directed click win first.
            deferred = window.setTimeout(() => {
              if (performance.now() < deadline) restore()
              else cancel()
            }, 0)
          },
          { once: true, signal },
        )
      } else restore()
    }
  }
}
