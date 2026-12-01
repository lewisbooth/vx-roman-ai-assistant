export const ROMAN_STOREFRONT_NAME = "Blinds2go";
export const ROMAN_LOGO_ALT = `Roman by ${ROMAN_STOREFRONT_NAME}`;

/** Select the generated lettering palette without recolouring its gold star. */
export function brandLogoUrl(url: string, ivory = false): string {
  return url.replace(
    /(?:-ivory)?\.svg(?=[?#]|$)/,
    ivory ? "-ivory.svg" : ".svg",
  );
}
