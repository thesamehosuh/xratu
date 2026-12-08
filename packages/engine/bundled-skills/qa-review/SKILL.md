---
name: qa-review
description: Review a change for regressions, broken user flows, and gaps in verification. Use for a QA pass on a diff, branch, or user-reported behavior.
---

# QA review

1. Confirm the review scope and the expected behavior. Read the repository's instructions, inspect the diff and affected call sites, and note the normal user entry point.
2. Prioritize data loss, incorrect results, and broken workflows. Exercise the changed behavior, error recovery, and relevant platform or locale differences. Use disposable fixtures and run the smallest existing check that can confirm each finding.
3. Record reproducible findings in severity order. For each, give the file and line, the setup or input, what happened, and what should happen. State whether you reproduced it or inferred it from the code.
4. Report what passed and what you could not verify. Keep source files and user settings untouched during a review unless the user also asks for fixes.
