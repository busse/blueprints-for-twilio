// Where each diagram is written. A diagram that a blueprint and the site both
// show is written to both paths with the same contents, so a blueprint copied
// out of the repository still has its pictures.

import {
  approvalArchitectureDiagram,
  approvalSwimLanesDiagram,
  conversationLifecycleDiagram,
  multiTenantArchitectureDiagram,
  receiptLifecycleDiagram,
  receiptsArchitectureDiagram,
  reminderSequenceDiagram,
  remindersArchitectureDiagram,
  supervisionArchitectureDiagram,
  supervisionLoopDiagram,
  tenantBoundariesDiagram,
  workersArchitectureDiagram,
  workersCallSequenceDiagram,
} from "./blueprints";
import { costOfACallDiagram } from "./costs";
import { howTheyFitTogetherDiagram, lifeOfACallDiagram, lifeOfAReminderDiagram, systemDiagram, turnCodeAndModelDiagram } from "./visitline";

export type DiagramFile = {
  /** Paths relative to the repository root. */
  paths: readonly string[];
  render: () => string;
};

/** A blueprint's picture, in its own docs folder and beside its site page. */
const blueprintPicture = (directory: string, sitePage: string, name: string, render: () => string): DiagramFile => ({
  paths: [
    `blueprints/${directory}/docs/${name}.svg`,
    `site/src/content/docs/blueprints/${name === "architecture" ? sitePage : `${sitePage}-${name}`}.svg`,
  ],
  render,
});

export const DIAGRAM_FILES: readonly DiagramFile[] = [
  { paths: ["docs/images/system.svg", "site/src/content/docs/system.svg"], render: systemDiagram },
  { paths: ["site/src/content/docs/how-they-fit-together.svg"], render: howTheyFitTogetherDiagram },
  { paths: ["docs/images/life-of-a-call.svg"], render: lifeOfACallDiagram },
  { paths: ["docs/images/life-of-a-reminder.svg"], render: lifeOfAReminderDiagram },
  { paths: ["docs/images/turn-code-and-model.svg", "site/src/content/docs/turn-code-and-model.svg"], render: turnCodeAndModelDiagram },
  { paths: ["docs/images/cost-of-a-call.svg", "site/src/content/docs/cost-of-a-call.svg"], render: costOfACallDiagram },
  blueprintPicture("agent-connect-on-workers", "agent-connect-on-cloudflare-workers", "architecture", workersArchitectureDiagram),
  blueprintPicture("agent-connect-on-workers", "agent-connect-on-cloudflare-workers", "call-sequence", workersCallSequenceDiagram),
  blueprintPicture("agent-connect-on-workers", "agent-connect-on-cloudflare-workers", "conversation-lifecycle", conversationLifecycleDiagram),
  blueprintPicture("multi-tenant-agent-connect", "multi-tenant-agent-connect", "architecture", multiTenantArchitectureDiagram),
  blueprintPicture("multi-tenant-agent-connect", "multi-tenant-agent-connect", "tenant-boundaries", tenantBoundariesDiagram),
  blueprintPicture("outbound-reminders", "outbound-reminders-and-rescheduling", "architecture", remindersArchitectureDiagram),
  blueprintPicture("outbound-reminders", "outbound-reminders-and-rescheduling", "reminder-sequence", reminderSequenceDiagram),
  blueprintPicture("per-conversation-receipts", "per-conversation-receipts", "architecture", receiptsArchitectureDiagram),
  blueprintPicture("per-conversation-receipts", "per-conversation-receipts", "receipt-lifecycle", receiptLifecycleDiagram),
  blueprintPicture("supervision-loop", "supervision-loop", "architecture", supervisionArchitectureDiagram),
  blueprintPicture("supervision-loop", "supervision-loop", "loop", supervisionLoopDiagram),
  blueprintPicture("human-approval-over-a2h", "human-approval", "architecture", approvalArchitectureDiagram),
  blueprintPicture("human-approval-over-a2h", "human-approval", "approval-lanes", approvalSwimLanesDiagram),
];
