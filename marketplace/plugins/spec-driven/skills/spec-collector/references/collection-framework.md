# Collection Question Bank

Use the questions that resolve material uncertainty. Consult the issue, code, tests, and existing decisions first. These topics can be combined or skipped; they do not each need a question, approval, or section in the result.

## Problem and context

- Who is affected, and what happens if we do nothing?
- What constraints already apply through a consumer contract, authorization boundary, or project convention?
- Which existing tests protect outcomes, and which only describe the current design?

## Decisions

- What is the smallest credible design using what already exists?
- What concrete failure or authority boundary would that design not handle?
- Does the trade-off need the user's input, or can the implementor choose safely?

Explain the recommendation and the consequence of getting it wrong. Record material design decisions where the project already keeps them. Don't turn assumptions into invariants: investigate them or leave them open, and defer only work that depends on the answer.

## Outcomes and boundaries

- What observable outcome would convince the user the change works?
- Is there a failure case that would change the design or put a real guarantee at risk?
- What must not change? Refer to existing contracts and policy; list files only when a file boundary matters.

Distinguish a requirement from one valid response in a scenario. For an agent, an example can probe judgment without requiring exact wording, an unsolicited action, or a particular reasoning path.

## Verification

- What is the simplest credible way to check the outcome: an existing test, a new test, a representative evaluation scenario, or a manual check?
- What does the user need to try before accepting the result?

A reproduction and expected result may answer both questions. Add a separate plan only if it clarifies verification. Review the record for consequential gaps and unnecessary prescriptions, not for whether every topic has a heading.
