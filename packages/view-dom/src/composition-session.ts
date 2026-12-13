/** The native proxy is empty between edits. An empty update still belongs to
 * the IME, while an abandoned start may never produce an update or an end. */
export class CompositionSession {
  private phase: 'idle' | 'started' | 'preedit' = 'idle'
  private candidate = ''
  private externalKey = false

  get active(): boolean {
    return this.phase !== 'idle'
  }

  get text(): string {
    return this.candidate
  }

  start(text: string): void {
    this.externalKey = false
    this.phase = text ? 'preedit' : 'started'
    this.candidate = text
  }

  update(text: string): void {
    this.phase = 'preedit'
    this.candidate = text
  }

  end(): void {
    this.externalKey = false
    this.phase = 'idle'
    this.candidate = ''
  }

  ownsKey(event: KeyboardEvent, proxy: HTMLTextAreaElement): boolean {
    if (event.isComposing || event.key === 'Process' || (this.active && event.keyCode === 229)) {
      if (this.active) this.phase = 'preedit'
      else this.externalKey = true
      return true
    }
    const command =
      (event.key === 'Enter' || event.key === 'Delete') &&
      !event.defaultPrevented &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !proxy.value
    // External preedit may send Process or Unidentified/229 before a named
    // 229 confirmation, without a DOM start. Keep that entire sequence native.
    if (event.keyCode === 229) {
      if (!command) this.externalKey = true
      return this.externalKey
    }
    this.externalKey = false
    return this.active && !(this.phase === 'started' && command)
  }
}
