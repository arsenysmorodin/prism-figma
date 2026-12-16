export class Problem extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

export function check(condition, message, status) {
  if (!condition) throw new Problem(message, status)
}

export function explain(error) {
  return error instanceof Problem ? error.message : 'Не удалось выполнить запрос. Проверьте подключение и повторно проверьте карточку.'
}
