// How the Ledger's cost estimates work: the method, what receipts leave
// out, the comparison with a real account, and the full price list.

import { formatMicroUsd } from "../../domain/costs";
import { PRICE_LIST_VERSIONS, type PriceItem } from "../../domain/prices";
import { PageHead } from "../layout";

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** `2026-12-10` as December 10, 2026. */
export const formatLongDate = (day: string): string => {
  const [year, month, date] = day.split("-").map(Number);
  if (!year || !month || !date) return day;
  return `${MONTHS[month - 1]} ${date}, ${year}`;
};

/** A unit price in dollars with as many decimals as it needs, at least 2. */
export const formatUnitPrice = (microUsd: number): string => {
  const text = formatMicroUsd(microUsd);
  const [whole, fraction = ""] = text.split(".");
  return `${whole}.${fraction.replace(/0+$/, "").padEnd(2, "0")}`;
};

const ITEM_LABEL: Record<PriceItem, string> = {
  model_input_tokens: "Model input tokens",
  model_cache_read_tokens: "Model input tokens read from the prompt cache",
  model_cache_write_tokens: "Model input tokens written to the prompt cache",
  model_output_tokens: "Model output tokens",
  sms_outbound_segment: "Outbound SMS segment",
  sms_inbound_segment: "Inbound SMS segment",
  voice_inbound_local_minute: "Inbound call minute, local number",
  conversation_relay_minute: "Twilio Conversation Relay minute",
  voice_transcription_minute: "Real-time transcription of a call",
  orchestrator_ingestion_characters: "Twilio Conversation Orchestrator ingestion",
  memory_generation_characters: "Twilio Conversation Memory generation",
  memory_recall: "Twilio Conversation Memory recall",
  intelligence_operator_characters: "Twilio Conversation Intelligence language operators, Twilio-authored",
  intelligence_custom_operator_input_characters: "Twilio Conversation Intelligence custom language operators, input",
  intelligence_custom_operator_output_characters: "Twilio Conversation Intelligence custom language operators, output",
};

/** What a receipt leaves out, for the report and the method page. */
export const LEFT_OUT = [
  "Conversation Intelligence language operators, which the price list prices but no channel can measure per conversation",
  "Conversation Memory generation, which the Worker can't see",
  "Carrier fees on SMS, phone number fees, and A2P 10DLC registration fees",
  "Conversation Memory profile fees",
  "The fee for a message that ends in a failed status",
];

const LeftOut = () => (
  <>
    <p>
      Receipts are estimates built from what the app can measure. They leave out these costs, so the real cost is
      higher than any total here:
    </p>
    <ul>
      {LEFT_OUT.map((item) => (
        <li>{item}</li>
      ))}
    </ul>
  </>
);

export const METHOD_SUMMARY =
  "Each turn of a conversation records its usage in a receipt, and the database prices that usage with the price list in effect on the day, rounding each line to the nearest micro-dollar. " +
  "Receipts for one policyholder on one channel, each within 24 hours of the one before, form a conversation, and its cost includes the turns that changed nothing. " +
  "A conversation saves an inspection when it confirmed the visit, rebooked it within policy, or filed a proposal to move it that a supervisor approved. " +
  "Cost per saved inspection comes two ways. The first divides the cost of the conversations that saved an inspection by the inspections they saved. " +
  "The fully loaded figure divides the cost of every conversation in the range by the inspections saved, so the conversations that saved nothing count too.";

export const CostMethodPage = () => (
  <>
    <PageHead
      title="How cost estimates work"
      lede="The Ledger estimates what conversations cost at the vendors' list prices. It isn't a bill, and the conversations in this app are synthetic."
    />
    <section class="card">
      <h2>Method</h2>
      <p>{METHOD_SUMMARY}</p>
      <p>
        A usage figure the channel can't measure yet is left out of the estimate, and the receipt is marked as having
        partial usage. So is usage with no line in the price list, such as tokens from a model the list doesn't price.
        The full method is in docs/receipts-and-costs.md in the repository.
      </p>
      <LeftOut />
    </section>
    <section class="card">
      <h2>Receipts compared with a real account's usage records</h2>
      <p>
        On December 10, 2026, five short synthetic test calls (about 8 minutes) on a real Twilio account were compared
        with that account's usage records for the day:
      </p>
      <div class="table-scroll">
<table>
        <thead>
          <tr>
            <th scope="col">Usage category</th>
            <th scope="col">Quantity</th>
            <th scope="col" class="number">
              Billed
            </th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Twilio Conversation Intelligence language operators</td>
            <td>472 thousand characters</td>
            <td class="number mono">$2.36</td>
          </tr>
          <tr>
            <td>Conversation Relay</td>
            <td>8 minutes</td>
            <td class="number mono">$0.56</td>
          </tr>
          <tr>
            <td>Real-time transcription for voice</td>
            <td>5 transcriptions, 4.52 minutes</td>
            <td class="number mono">$0.122</td>
          </tr>
          <tr>
            <td>Inbound local calls</td>
            <td>8 minutes</td>
            <td class="number mono">$0.068</td>
          </tr>
          <tr>
            <td>Conversation Orchestrator ingestion</td>
            <td>5 thousand characters</td>
            <td class="number mono">$0.001</td>
          </tr>
        </tbody>
      </table>
</div>
      <p>
        On a real account on December 10, 2026, at about 9:45pm, usage records showed $2.92 for the day, of which
        Twilio Conversation Intelligence was $2.36 (81%), before real-time sentiment was turned off. A rule then ran a
        sentiment operator on every message of every call, which is why setup no longer creates that rule unless you
        ask for it. The receipts for
        those calls said $0.08 to $0.16 each, while the real cost averaged about $0.73, because the price list then had
        no Conversation Intelligence line. With only the end-of-conversation summary left, an 84-second call cost $0.194
        in the usage records, and its receipt said $0.160. The difference was transcription, which version 2026-12-11
        of the price list now covers. Run make usage-report to make the same comparison for any period.
      </p>
    </section>
    {PRICE_LIST_VERSIONS.map((version) => (
      <section class="card">
        <h2>
          Price list version {version.version}, in effect from {formatLongDate(version.effectiveFrom)}
        </h2>
        <div class="table-scroll">
<table>
          <thead>
            <tr>
              <th scope="col">Item</th>
              <th scope="col">Price</th>
              <th scope="col">Model</th>
              <th scope="col">Read</th>
              <th scope="col">Source</th>
            </tr>
          </thead>
          <tbody>
            {version.lines.map((line) => (
              <tr>
                <td>{ITEM_LABEL[line.item]}</td>
                <td>
                  <span class="mono">{formatUnitPrice(line.priceMicroUsd)}</span> {line.unit}
                </td>
                <td class="mono">{line.modelId ?? "Any"}</td>
                <td>{formatLongDate(line.readOn)}</td>
                <td>
                  <a href={line.sourceUrl} rel="noreferrer">
                    {new URL(line.sourceUrl).hostname}
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
</div>
      </section>
    ))}
    <p>
      <a href="/console/ledger">Return to the Ledger</a>
    </p>
  </>
);
