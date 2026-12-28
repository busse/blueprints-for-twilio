// Webhook bodies in the shape Twilio's Rule Execution webhook page shows,
// read December 11, 2026 at
// https://www.twilio.com/docs/conversations/intelligence/webhooks/rule-execution.
// Every id is fictional.

/** One operator result, with a JSON result by default. */
export const operatorResult = (displayName: string, result: unknown, extra: Record<string, unknown> = {}) => ({
  id: `intelligence_operatorresult_${displayName.length}`,
  operator: { id: "intelligence_operator_01kcfake000000000000000000", displayName, version: 1, parameters: null },
  outputFormat: "JSON",
  result,
  dateCreated: "2026-12-14T15:10:00Z",
  referenceIds: [],
  ...extra,
});

/** A rule execution's body, with every result the rule produced. */
export const ruleExecutionBody = (conversationId: string, results: unknown[]) => ({
  accountId: `AC${"0".repeat(32)}`,
  conversationId,
  intelligenceConfiguration: { id: "intelligence_configuration_fake", displayName: "demo-intelligence", version: 2, ruleId: "intelligence_rule_fake" },
  operatorResults: results,
});
