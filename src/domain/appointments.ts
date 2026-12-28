// Appointment lifecycle. This is the pure TypeScript twin of the
// appointment_kind and appointment_status enums and of
// appointment_transition_allowed (supabase/migrations/20261210120001_schema.sql).
// Keep the two in step.

export const APPOINTMENT_KINDS = ["inspection", "policy_review"] as const;

export type AppointmentKind = (typeof APPOINTMENT_KINDS)[number];

export const APPOINTMENT_STATUSES = ["scheduled", "confirmed", "completed", "cancelled"] as const;

export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];

/** Statuses that still hold the adjuster's time and may change. */
export const ACTIVE_STATUSES: readonly AppointmentStatus[] = ["scheduled", "confirmed"];

export const isAppointmentStatus = (value: string): value is AppointmentStatus =>
  (APPOINTMENT_STATUSES as readonly string[]).includes(value);

export const isActiveStatus = (status: AppointmentStatus): boolean =>
  ACTIVE_STATUSES.includes(status);

/**
 * An appointment is born scheduled. It may be confirmed, and from either
 * active status it moves once more, to completed or cancelled.
 */
export const isTransitionAllowed = (from: AppointmentStatus, to: AppointmentStatus): boolean =>
  (from === "scheduled" && (to === "confirmed" || to === "completed" || to === "cancelled")) ||
  (from === "confirmed" && (to === "completed" || to === "cancelled"));

/** The statuses an appointment may move to next. Empty for terminal ones. */
export const nextStatuses = (from: AppointmentStatus): AppointmentStatus[] =>
  APPOINTMENT_STATUSES.filter((to) => isTransitionAllowed(from, to));

/**
 * The status changes the app offers, each with the status it moves to and
 * the permission it needs. A cancel by a role without appointments.cancel
 * goes through a proposal instead.
 */
export const APPOINTMENT_ACTIONS = ["confirm", "complete", "cancel"] as const;

export type AppointmentAction = (typeof APPOINTMENT_ACTIONS)[number];

export const ACTION_TARGET: Readonly<Record<AppointmentAction, AppointmentStatus>> = {
  confirm: "confirmed",
  complete: "completed",
  cancel: "cancelled",
};

export const ACTION_PERMISSION = {
  confirm: "appointments.confirm",
  complete: "appointments.complete",
  cancel: "appointments.cancel",
} as const satisfies Record<AppointmentAction, string>;

export const isAppointmentAction = (value: string): value is AppointmentAction =>
  (APPOINTMENT_ACTIONS as readonly string[]).includes(value);

/** The actions whose target status is a legal next step from this one. */
export const actionsFrom = (from: AppointmentStatus): AppointmentAction[] =>
  APPOINTMENT_ACTIONS.filter((action) => isTransitionAllowed(from, ACTION_TARGET[action]));
