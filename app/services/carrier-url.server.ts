const carriers = [
  "ups.com",
  "usps.com",
  "fedex.com",
  "dhl.com",
  "canadapost-postescanada.ca",
  "canadapost.ca",
  "royalmail.com",
  "auspost.com.au",
  "purolator.com",
  "usps.gov",
  "evri.com",
  "postnl.nl",
  "dpd.com",
  "parcelforce.com",
  "ontrac.com",
];
export function carrierUrl(value?: string | null) {
  if (!value || /[\s\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      !carriers.some(
        (host) => url.hostname === host || url.hostname.endsWith("." + host),
      )
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}
