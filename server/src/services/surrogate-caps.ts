// `.slice()` cuts by UTF-16 code unit, so a cap can keep half of a surrogate pair. Drop that half.
export function headChars(text: string, max: number): string {
  return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}

export function tailChars(text: string, max: number): string {
  return text.slice(-max).replace(/^[\uDC00-\uDFFF]/, "");
}
