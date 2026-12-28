// The pages outside the firm console: sign in, not found, and an error.
// Components are synchronous and receive everything they render as props.

import { Notice, PageHead } from "./layout";

export const LoginPage = (props: { error?: string; next?: string; email?: string }) => (
  <div class="login">
    <PageHead
      title="Sign in to Visitline"
      sub="Accounts are created with the seed data. There is no sign-up, and no account belongs to a real person."
    />
    {props.error ? <Notice tone="refusal">{props.error}</Notice> : null}
    <form method="post" action="/login">
      {props.next ? <input type="hidden" name="next" value={props.next} /> : null}
      <div class="field">
        <label for="email">Email</label>
        <input
          id="email"
          name="email"
          type="email"
          autocomplete="username"
          required
          value={props.email ?? ""}
        />
      </div>
      <div class="field">
        <label for="password">Password</label>
        <input
          id="password"
          name="password"
          type="password"
          autocomplete="current-password"
          required
        />
      </div>
      <button type="submit">Sign in</button>
    </form>
  </div>
);

export const NotFoundPage = () => (
  <>
    <PageHead
      title="Not found"
      sub="There is no record here. It may not exist, or it may belong to another firm. This app does not say which."
    />
    <p>
      <a href="/console">Return to Today</a>
    </p>
  </>
);

export const ErrorPage = ({ detail }: { detail: string }) => (
  <>
    <PageHead title="Something went wrong" />
    <Notice tone="refusal">{detail}</Notice>
    <p>
      <a href="/console">Return to Today</a>
    </p>
  </>
);
