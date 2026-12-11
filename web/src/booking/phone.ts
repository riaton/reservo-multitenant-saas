/**
 * 電話番号を E.164（+81...）にする。API は E.164 だけを受け付ける。
 * 日本の番号（0 始まり）は +81 に置き換える。それ以外は + 付きの国際形式だけを受け付ける。
 */
export function toE164(input: string): string | undefined {
  const compact = input.replace(/[\s\-‐－ー()（）]/g, "").replace(/[０-９＋]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  let e164: string;
  if (compact.startsWith("+")) e164 = compact;
  else if (/^0\d{9,10}$/.test(compact)) e164 = `+81${compact.slice(1)}`;
  else return undefined;
  return /^\+[1-9]\d{6,14}$/.test(e164) ? e164 : undefined;
}

/** 日本の番号（+81）は 090-1234-5678 の形で見せる。それ以外はそのまま */
export function formatPhone(e164: string): string {
  if (!e164.startsWith("+81")) return e164;
  const local = `0${e164.slice(3)}`;
  if (/^0[789]0\d{8}$/.test(local)) return `${local.slice(0, 3)}-${local.slice(3, 7)}-${local.slice(7)}`;
  if (/^0[36]\d{8}$/.test(local)) return `${local.slice(0, 2)}-${local.slice(2, 6)}-${local.slice(6)}`;
  return local;
}
