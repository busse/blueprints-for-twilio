// What the customer's side says in each scenario of make conversation.
// The unit tests check that each first line still gets the answer that the
// scenario is there to show.

export const SCENARIOS: Record<string, readonly string[]> = {
  reschedule: ["Yes, this is Becky.", "No, could we move it to another day?", "The second one."],
  confirm: ["Speaking.", "Yes, that works."],
  "someone-else": ["No, she's not here. What's it about?"],
  stop: ["Please stop calling me."],
  voicemail: [],
};
