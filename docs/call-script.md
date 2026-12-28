# A script for a demonstration call

This page gives callers a short script for a demonstration call to the Visitline scheduling assistant. A public live demo is planned and not running yet, so the call goes to your own local copy of the app on a Twilio number you connected ([docs/twilio-setup.md](twilio-setup.md)).

The assistant is a demonstration. It handles a set of scheduling requests for one inspection: confirming it, moving it, asking a supervisor about a change, and passing other questions to a person. It doesn't understand everything a person might say, so follow the script. Words off the script may get a question back, or a promise that a person will call.

## Before you call

- Call from a number that belongs to a seeded policyholder, so the assistant finds an upcoming inspection for you. The seeded numbers are fictional, so set your own phone number on one policyholder in `.local-overrides.json` ([docs/local-database.md](local-database.md)).
- Let the greeting finish. It names the firm and says it's an automated assistant.
- Speak one request at a time, and wait for the reply before the next one.

## The first call

Say each line after the assistant's reply to the one before it.

| Step | Say | What you should hear |
|---|---|---|
| 1 | "Does my inspection time still work? Please confirm it." | Your inspection's day and time, and that it's confirmed. It ends with "Is there anything else I can help with?" |
| 2 | "Can I move it to Tuesday?" | A few open times with your adjuster, starting on Tuesday |
| 3 | "The first one." | Your inspection's new day and time |
| 4 | "Can I move it to Saturday morning?" | That a supervisor has been asked about Saturday, when a person will decide, and that your current time stays booked until then |
| 5 | "No, that's all." | A short goodbye. The assistant ends the call. |

Step 4 files a proposal only when the firm needs a supervisor's approval for a weekend visit. A firm that allows weekends offers open times instead, as in step 2.

## The second call

| Step | Say | What you should hear |
|---|---|---|
| 1 | "Does my policy cover the roof?" | That a person at the firm needs to answer that and will call you back. The assistant ends the call. |

The assistant never answers questions about coverage, claim value, fault, or payment. It records a handoff, which staff see on the firm console's Handoffs page.

## A reminder call

When the app calls you about your inspection ([docs/reminders.md](reminders.md)), it opens with one short sentence: "Hello, this is Harbor Ridge Adjusting's automated assistant, calling for Avery Lindqvist about an inspection. Is this Avery Lindqvist?"

| Step | Say | What you should hear |
|---|---|---|
| 1 | "Yes." | Your inspection's day, time, and adjuster, and "Does that time still work for you?" |
| 2 | "Yes." | That your inspection is confirmed, and "Is there anything else I can help with?" |
| 3 | "No, I'm good." | "Thank you for your time. Goodbye from Harbor Ridge Adjusting." The assistant ends the call. |

A "Hello?" while the opening plays is fine: the assistant ignores it and waits for your answer. If you say "yes" twice and cut off the visit question, it asks the question again.

## Where each step is handled

Steps 2 through 5 of the first call are answered by the app's own code, with no model call for the reply, when the words match the script. Step 1 goes to the model, and the app checks what the model does before anything is said or written. The second call's question is caught by a fixed list of coverage words before any model sees it. [docs/agent.md](agent.md) lists every turn the code resolves on its own, and [docs/voice-channel.md](voice-channel.md) describes how a call runs.
