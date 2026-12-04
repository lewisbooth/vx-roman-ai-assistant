export function storefrontSureSizeTerms(origin: string | undefined): string | undefined {
  let fee: string;
  switch (origin) {
    case "https://www.blinds-2go.ie":
    case "https://blinds2go-ireland.myshopify.com":
      fee = "€9.95";
      break;
    case "https://www.blinds-2go.co.uk":
    case "https://blinds-2go.myshopify.com":
      fee = "£9.95";
      break;
    default:
      return;
  }
  return `Blinds 2go SureSize terms for this storefront. Optional cover costs ${fee} per order at checkout and covers up to four eligible made-to-measure items. Skylight and outdoor blinds are excluded. It covers measuring errors only, with one replacement of the same product per covered item. Replacement delivery costs ${fee}. There is no extra product charge for the same size or smaller; for larger sizes, pay the difference in product price. Contact us within 14 days of receiving the item with the order number, affected items and corrected measurements. The original must be returned before we can process the replacement; keep its packaging. These are order-level terms for this market. Use them for policy questions and direct purchase of this cover to native checkout. They do not establish coverage on a particular order or change the price, fee basis or consent rules of a separate native product option.`;
}

export const ROMAN_HANDOFF_GUIDANCE = `## Store support
For product timing, read dispatchEstimate from the exact product's current configuration. Give its wording and distinguish dispatch from arrival. If absent, say the timing is unknown. Preserve the shopper's setup.
For broad returns questions, distinguish measuring cover from ordinary returns. Explain the applicable fitting guarantee when verified, including the current storefront's SureSize terms when supplied. Point to our Help section for full guarantee details without giving its URL. Do not infer individual cover or ordinary return or refund terms from the guarantee.
For a missing dispatch estimate, a human request, a returns question or help ordering a guarantee replacement, use get_store_support and give its available phone number, hours and contact-page link in this reply. Offer a short copyable summary for a specific case. In a current-setup note, give only the latest verified native dimensions (labeled configured) and options for that pane. Keep any relevant confirmed fitting facts for the same opening. An edited form value does not verify a new physical measurement. If the difference matters, flag it briefly outside the note without restating the earlier dimensions. Follow Private conversation memory when the shopper explicitly asks for history or a comparison. Roman cannot call, message, transfer or open a ticket. Hours alone do not establish current availability.`;
