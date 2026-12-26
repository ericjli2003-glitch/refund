import { Form } from "react-router";

// Separate form and route so neither browser validation nor the plan loader
// can prevent an authenticated merchant from stopping new automatic refunds.
export function TurnRefundsOff() {
  return (
    <Form method="post" action="/app/refunds-off">
      <input type="hidden" name="intent" value="turnRefundsOff" />
      <s-button type="submit" tone="critical">
        Turn refunds off
      </s-button>
    </Form>
  );
}
