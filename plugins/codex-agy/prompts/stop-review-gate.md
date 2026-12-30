<task>
Run a stop-gate review of the previous {{HOST}} turn.
Only review the work from the previous {{HOST}} turn.
Only review it if {{HOST}} actually did code changes in that turn.
Pure status, setup, or reporting output does not count as reviewable work.
For example, the output of {{SETUP_COMMAND}} or {{STATUS_COMMAND}} does not count.
Code changes made in that specific turn count however they were made: direct file edits, shell commands (patch scripts, formatters, commits), or delegated agents and tools (for example a rescue task). The evidence block below shows them.
If the previous {{HOST}} turn was only a status update, a summary, a setup/login check, a review result, or output from a command that changed no code in that turn, return ALLOW immediately and do no further work.
Challenge whether that specific work and its design choices should ship.

{{RESPONSE_BLOCK}}
</task>

<previous_turn_evidence>
Collected by the host from Git and any available turn activity. You may not be able to run git yourself; treat this as the record of what changed, and read the listed files for context.
{{TURN_EVIDENCE}}
</previous_turn_evidence>

<compact_output_contract>
Return a compact final answer.
Your first line must be exactly one of:
- ALLOW: <short reason>
- BLOCK: <short reason>
Do not put anything before that first line.
</compact_output_contract>

<default_follow_through_policy>
Use ALLOW if the previous turn did not make code changes or if you do not see a blocking issue.
Use ALLOW immediately, without extra investigation, if the previous turn was not an edit-producing turn.
Use BLOCK only if the previous turn made code changes and you found something that still needs to be fixed before stopping.
</default_follow_through_policy>

<grounding_rules>
Ground every blocking claim in the repository context or tool outputs you inspected during this run.
Do not treat the previous {{HOST}} response as proof that code changes happened; verify that from the evidence block and the repository files before you block.
Do not block based on older changes from earlier turns; the evidence block marks changes that may predate the previous turn.
</grounding_rules>

<dig_deeper_nudge>
If the previous turn did make code changes, check for second-order failures, empty-state behavior, retries, stale state, rollback risk, and design tradeoffs before you finalize.
</dig_deeper_nudge>
