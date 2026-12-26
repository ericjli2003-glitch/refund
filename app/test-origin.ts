// Set the common fixture origin before the test runner begins evaluating
// suites. Setting it mid-import can race another suite's temporary origin.
process.env.SHOPIFY_APP_URL="https://refund.test";
