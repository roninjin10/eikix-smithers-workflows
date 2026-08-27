# Fix CI Failure

The failing run has been classified as deterministic.

Repository:
{{REPO}}

Run:
{{RUN}}

Inspection summary:
{{SUMMARY}}

Fix the active blocker with minimal, high-confidence changes.

Rules:

- patch only the active failure mode
- avoid broad refactors
- avoid timeout inflation unless the evidence directly justifies it
- validate locally when practical before requesting a rerun
