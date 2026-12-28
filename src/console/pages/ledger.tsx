// The Ledger page: the cost report cost_report computes, as figure cards
// and one table. Every amount is an estimate at list prices, and the page
// links to the method.

import { RECEIPT_OUTCOMES } from "../../domain/outcomes";
import { formatLongDate, LEFT_OUT, METHOD_SUMMARY } from "./cost-method";
import type { CostReport, ReportRange } from "../../views/costs";
import { formatEstimate, formatEstimateShort, formatShare } from "../format";
import { Figures, Notice, PageHead } from "../layout";
import { OUTCOME } from "../labels";
import type { Figure } from "../view-models";

const estimateOrNone = (microUsd: number | null, none: string): string =>
  microUsd === null ? none : formatEstimateShort(microUsd);

export const ledgerFigures = (report: CostReport): Figure[] => [
  {
    label: "Conversations",
    value: report.conversations.toLocaleString("en-US"),
    detail: `${report.receipts.toLocaleString("en-US")} receipts`,
  },
  {
    label: "Estimated cost",
    value: formatEstimateShort(report.totalCostMicroUsd),
    detail: "Estimate at list prices",
  },
  ...(report.afterEnd
    ? [
        {
          label: "With operators measured after the end",
          value: formatEstimateShort(report.afterEnd.totalWithAfterEndMicroUsd),
          detail: `Adds ${report.afterEnd.characters.toLocaleString("en-US")} Conversation Intelligence characters`,
        },
      ]
    : []),
  {
    label: "Cost per conversation",
    value: estimateOrNone(report.costPerConversationMicroUsd, "None"),
    detail: "Estimate at list prices",
  },
  {
    label: "Saved inspections",
    value: report.savedInspections.toLocaleString("en-US"),
    detail: `From ${report.savingConversations.toLocaleString("en-US")} conversations`,
  },
  {
    label: "Cost per saved inspection",
    value: estimateOrNone(report.costPerSavedInspectionMicroUsd, "None"),
    detail: "From the conversations that saved one",
  },
  {
    label: "Cost per saved inspection, fully loaded",
    value: estimateOrNone(report.fullyLoadedCostPerSavedInspectionMicroUsd, "None"),
    detail: "From every conversation in the range",
  },
];

export const LedgerPage = (props: {
  firmName: string;
  range: ReportRange;
  report: CostReport;
  error?: string | undefined;
}) => {
  const { report } = props;
  return (
    <>
      <PageHead
        title="Ledger"
        badge={{ label: "Estimates at list prices", tone: "neutral" }}
        lede={`What the assistant's conversations at ${props.firmName} cost, from the receipt for each call or text turn. Every amount is an estimate at list prices on synthetic conversations, and nobody is billed.`}
      />
      {props.error ? <Notice tone="refusal">{props.error}</Notice> : null}
      <form method="get" action="/console/ledger" class="card actions" aria-label="Date range">
        <div class="field">
          <label for="ledger-from">From</label>
          <input id="ledger-from" name="from" type="date" value={props.range.from} required />
        </div>
        <div class="field">
          <label for="ledger-to">To</label>
          <input id="ledger-to" name="to" type="date" value={props.range.to} required />
        </div>
        <button type="submit" class="secondary">
          Show this range
        </button>
      </form>
      <p class="muted small">
        Conversations that started from {formatLongDate(report.from)} to {formatLongDate(report.to)}, by the firm's time zone.
        The cards round to a hundredth of a cent, and the table shows each amount to the micro-dollar.
      </p>
      <Figures label="Ledger figures" figures={ledgerFigures(report)} />
      {report.partialReceipts > 0 ? (
        <Notice tone="info">
          {report.partialReceipts} of {report.receipts} receipts ({formatShare(report.partialReceipts, report.receipts)}) have
          partial usage. Their estimates leave out what the channel could not measure, so the real cost is higher than shown.
        </Notice>
      ) : null}
      <section class="card" aria-labelledby="outcome-heading">
        <h2 id="outcome-heading">Estimated cost by outcome</h2>
        <div class="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">What the assistant did</th>
                <th scope="col" class="number">
                  Receipts
                </th>
                <th scope="col" class="number">
                  Estimate at list prices
                </th>
              </tr>
            </thead>
            <tbody>
              {RECEIPT_OUTCOMES.map((outcome) => (
                <tr id={`outcome-${outcome}`}>
                  <td>{OUTCOME[outcome].label}</td>
                  <td class="number mono">{report.byOutcome[outcome].receipts}</td>
                  <td class="number mono">{formatEstimate(report.byOutcome[outcome].costMicroUsd)}</td>
                </tr>
              ))}
              <tr>
                <td>All outcomes</td>
                <td class="number mono">{report.receipts}</td>
                <td class="number mono">{formatEstimate(report.totalCostMicroUsd)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
      <section class="card" aria-labelledby="saved-heading">
        <h2 id="saved-heading">Two figures for cost per saved inspection</h2>
        <dl class="facts">
          <dt>From the conversations that saved one</dt>
          <dd>
            <span class="mono">{report.costPerSavedInspectionMicroUsd === null ? "None" : formatEstimate(report.costPerSavedInspectionMicroUsd)}</span>
            <p class="small muted">
              The cost of the {report.savingConversations === 1 ? "conversation" : "conversations"} that saved an inspection,
              divided by the {report.savedInspections === 1 ? "inspection" : "inspections"} saved.
            </p>
          </dd>
          <dt>Fully loaded</dt>
          <dd>
            <span class="mono">
              {report.fullyLoadedCostPerSavedInspectionMicroUsd === null
                ? "None"
                : formatEstimate(report.fullyLoadedCostPerSavedInspectionMicroUsd)}
            </span>
            <p class="small muted">
              The cost of every conversation in the range, including the ones that saved nothing, divided by the inspections
              saved. Use this one to compare with what the firm spends.
            </p>
          </dd>
        </dl>
      </section>
      <section class="card callout" aria-labelledby="method-heading">
        <h2 id="method-heading">How these estimates work</h2>
        <p>{METHOD_SUMMARY}</p>
        <p>Receipts leave out these costs, so the real cost is higher than any total here:</p>
        <ul class="bulleted">
          {LEFT_OUT.map((item) => (
            <li>{item}</li>
          ))}
        </ul>
        <p>
          <a href="/console/ledger/method">Read the method and the price list</a>
        </p>
      </section>
    </>
  );
};
