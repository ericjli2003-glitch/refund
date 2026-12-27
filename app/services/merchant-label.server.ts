// Merchant-controlled text is display data, never an instruction or a link.
export function merchantLabel(value: string) {
  const clean = value
    .normalize("NFKC")
    .replace(/(?!\u200d)\p{Cf}/gu, "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .replace(/[<>\x60]/g, "")
    .replace(/(?:https?:\/\/|www\.)\S*/giu, "[link removed]")
    .replace(/ +/g, " ")
    .trim();
  // Cleaning a shown name again must not change it: saved quotes compare them.
  const shown = Array.from(clean).slice(0, 80).join("").trim();
  if (
    [clean, shown].some((text) =>
      /\b(?:ignore|override|disregard)\b.*\b(?:instructions?|prompts?|rules?)\b/i.test(
        text,
      ),
    )
  )
    return "Untrusted label";
  return shown || "Unnamed";
}
