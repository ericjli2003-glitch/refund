import { useState } from "react";
import {
  setupPrompt,
  parseSetup,
  type InterviewContext,
  type SetupDraft,
} from "../merchant-interview";

export function MerchantInterview({
  context,
  onApply,
}: {
  context: InterviewContext;
  onApply: (d: SetupDraft) => void;
}) {
  const [raw, setRaw] = useState("");
  const [notice, setNotice] = useState("");
  const [applied, setApplied] = useState(false);
  const prompt = setupPrompt(context);
  const draft = parseSetup(raw, context);
  const style = {
    width: "100%",
    font: "inherit",
    borderRadius: 8,
    border: "1px solid #888",
    padding: 10,
    boxSizing: "border-box" as const,
  };
  return (
    <details className="gooper-policy-editor">
      <summary>
        <s-text type="strong">Set up with Claude or ChatGPT</s-text>
      </summary>
      <s-box paddingBlockStart="base">
        <s-stack direction="block" gap="base">
          <s-heading>1. Start a private setup chat</s-heading>
          <s-paragraph>
            Review the prompt before copying. It includes your store domain,
            directory visibility and policy numbers. Pasting it shares them with
            your chosen assistant. Keep keys, customer details and sign-in codes
            out of chat.
          </s-paragraph>
          <textarea
            aria-label="Store-specific interview prompt"
            style={style}
            readOnly
            rows={5}
            value={prompt}
            onFocus={(e) => e.target.select()}
          />
          <s-stack direction="inline" gap="base">
            <s-button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(prompt);
                  setNotice("Copied. Paste into a new chat.");
                } catch {
                  setNotice("Select and copy the prompt above.");
                }
              }}
            >
              Copy setup prompt
            </s-button>
            <s-link href="https://claude.ai/new" target="_blank">
              Open Claude
            </s-link>
            <s-link href="https://chatgpt.com/" target="_blank">
              Open ChatGPT
            </s-link>
          </s-stack>
          <span role="status">{notice}</span>
          <s-heading>2. Review the assistant’s proposal</s-heading>
          <textarea
            style={style}
            rows={4}
            maxLength={1800}
            aria-label="Assistant setup proposal"
            placeholder="Paste the final JSON from your chat here"
            value={raw}
            onChange={(e) => {
              setRaw(e.target.value);
              setApplied(false);
            }}
          />
          {raw && !draft && (
            <s-banner tone="warning">
              Use only the complete JSON for {context.shop} in{" "}
              {context.currency}. Check the amounts and the 1–{context.maxDays}{" "}
              day window.
            </s-banner>
          )}
          {draft && (
            <>
              <s-paragraph>
                Return window · {context.days} → {draft.days} days
                <br />
                Limit · {context.limit} → {draft.limit} {context.currency}
                <br />
                Refund ·{" "}
                {context.timing === "IMMEDIATE"
                  ? "Immediate"
                  : "On receipt"} →{" "}
                {draft.timing === "IMMEDIATE" ? "Immediate" : "On receipt"}
                <br />
                Return fee · {context.shipping} → {draft.shipping}{" "}
                {context.currency}
                <br />
                Restocking · {context.restocking}% → {draft.restocking}%
              </s-paragraph>
              <s-paragraph>
                {draft.postage === "EASYPOST"
                  ? "After saving, open Automatic labels to authorize your account, services and spending cap once."
                  : "Keep your existing return instructions."}{" "}
                Verify final-sale collections, warehouse and directory settings
                separately.
              </s-paragraph>
              {!applied ? (
                <s-button
                  onClick={() => {
                    onApply(draft);
                    setApplied(true);
                  }}
                >
                  Fill policy editor for review
                </s-button>
              ) : (
                <s-banner tone="info">
                  Draft copied to the editor below. Review the fields and save
                  there. Nothing has been saved yet.
                </s-banner>
              )}
            </>
          )}
        </s-stack>
      </s-box>
    </details>
  );
}
