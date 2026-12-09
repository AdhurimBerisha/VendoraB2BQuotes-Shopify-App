// Shared with the browser (the quote list's status filter); server logic lives in quote.server.ts.
const QUOTE_STATUSES = [
  "DRAFT",
  "PENDING_APPROVAL",
  "APPROVED",
  "SENT",
  "ORDERED",
  "DECLINED",
  "EXPIRED",
  "CANCELLED",
] as const;
type QuoteStatus = (typeof QUOTE_STATUSES)[number];

// M12.1: why the buyer declined (Quote.declineReason). The customer extension has the same codes.
const DECLINE_REASONS = ["PRICE", "LEAD_TIME", "WENT_ELSEWHERE", "NO_LONGER_NEEDED", "OTHER"] as const;
type DeclineReason = (typeof DECLINE_REASONS)[number];

export { DECLINE_REASONS, QUOTE_STATUSES };
export type { DeclineReason, QuoteStatus };
