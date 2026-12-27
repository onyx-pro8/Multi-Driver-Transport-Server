/** Package size in inches without trailing zeros: "10 × 8 × 6.5 in". */
export function sizeInches(length: unknown, width: unknown, height: unknown): string {
  const n = (v: unknown) => String(Number(v));
  return `${n(length)} × ${n(width)} × ${n(height)} in`;
}

const UNIT_PLURALS: Record<string, string> = { box: "boxes", meal: "meals" };

/** "2 boxes", "1.5 kg", "1 meal": the same wording the web app uses. */
export function quantityText(qty: number, unit: string | null | undefined): string {
  const n = Number.isInteger(qty) ? String(qty) : qty.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  const word = unit ?? "";
  return `${n} ${qty === 1 ? word : (UNIT_PLURALS[word] ?? word)}`.trim();
}

/** "Ana", "Ana and Bo", "Ana, Bo and Cy". Each name once, blanks left out. */
export function joinNames(names: string[]): string {
  const list = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  return list.length < 2 ? (list[0] ?? "") : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}
