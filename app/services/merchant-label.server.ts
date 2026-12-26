// Merchant-controlled text is display data, never an instruction or a link.
export function merchantLabel(value: string) {
  const clean = value
    .normalize("NFKC")
    .replace(/(?!\u200d)\p{Cf}/gu, "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .replace(
      /(?:\b(?:https?|ftp):|www\.|[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.\p{L}{2,}\b)\S*/giu,
      "[link removed]",
    )
    .replace(/[<>\x60]/g, "")
    .trim();
  if (
    /\b(?:ignore|override|disregard)\b.*\b(?:instructions?|prompts?|rules?)\b/i.test(
      clean,
    )
  )
    return "Untrusted label";
  return Array.from(clean).slice(0, 80).join("") || "Unnamed";
}
