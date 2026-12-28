// Fill in: replace this module with the blueprint's integration code.
// Keep the integration short enough to read in one sitting.

/** Placeholder fictional company. Replace it with the blueprint's own. */
export const COMPANY_NAME = "Example Lantern Works";

/** Builds the first message the agent sends to a customer. */
export const buildGreeting = (customerName: string): string =>
  `Hello ${customerName.trim()}, thanks for contacting ${COMPANY_NAME}. How can I help?`;
