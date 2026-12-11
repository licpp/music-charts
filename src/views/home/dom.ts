export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, text = '', className = '',
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag)
  element.textContent = text
  element.className = className
  return element
}

export function button(text: string, click: () => void, className = '') {
  const control = el('button', text, className)
  control.type = 'button'
  control.addEventListener('click', click)
  return control
}
