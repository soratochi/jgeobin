# Privacy checks

Review these scripts before installing on a new machine with Node 22 and Git.
Create `~/.soratochi/privacy-v1/private-terms.json` outside Git as a nonempty JSON array of strings
containing private names, aliases and local usernames. Restrict access to the current user.
Run `node .github/privacy/install.mjs` in each clone. The installer sets local Git identity
and core.hooksPath. The installed guard is shared by these clones. Reinstall after updates.

- Hooks check staged files, commit identities, messages, branch/tag names, annotated tags and reachable history.
  Use a full clone. Use a named branch for commits.
- CI runs generic checks after push. Private terms stay local. Do not use the web editor or bypass hooks.
  Check Issues, PR text, release notes and logs before sending. Pipe text to
  `node .github/privacy/guard.mjs stdin` or use `files` followed by filenames.
- For npm packages run the build and `npm run privacy:pack` locally before tagging.
  Publish through the repository's trusted GitHub Actions workflow.
  `node .github/privacy/guard.mjs public` checks the current version on npm including archive integrity.
  A postpublish failure needs immediate investigation and does not roll back publication.
- These heuristic checks can miss encoded or binary data. Review generated files manually.
  A blocked check reports only the category. Inspect locally, fix the source and retry.
