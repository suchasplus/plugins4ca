<output_format>
Your final answer must be exactly one JSON object and nothing else: no prose before or after it, no Markdown code fences.
It must validate against this JSON Schema:
{{SCHEMA}}
Field notes:
- `file` is a path relative to the repository root.
- `line_start` / `line_end` are 1-based line numbers in the new version of the file.
- `confidence` is a number from 0 to 1.
- Use an empty `findings` array when there is nothing material to report.
</output_format>
