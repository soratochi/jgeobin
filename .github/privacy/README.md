# Privacy checks

Review these scripts before installing on a new machine with Node 22 and Git.
Create `~/.soratochi/privacy-v1/private-terms.json` outside Git as a nonempty JSON array of strings
containing private names, aliases and local usernames. Restrict access to the current user.
Run `node .github/privacy/install.mjs` in each clone. The installer sets local Git identity
and core.hooksPath. Each clone pins a content-addressed hook directory.
Reinstall in each clone after reviewing updates. Existing privacy-v1 hooks remain intact.

- Hooks check staged files, commit identities, messages, branch/tag names, annotated tags and reachable history.
  Use a full clone. Use a named branch for commits.
- CI runs generic checks after push. Private terms stay local. Do not use the web editor or bypass hooks.
  Check Issues, PR text, release notes and logs before sending. Pipe text to
  `node .github/privacy/guard.mjs stdin` or use `files` followed by filenames.

- Only for packages published to npm, build first and run npm run privacy:pack
  from the package directory if the script is configured. It must call the project's
  guard.mjs pack via npm and expects dist/ output. Use the trusted publishing workflow.
  Run guard.mjs public with Node from that directory to verify registry integrity.
  The registry and tarball share a five-minute retry budget. After a timeout check
  the published version, then rerun only the public audit. Never retry publication automatically.
  A failed postpublish audit does not roll back publication.
- Cargo packages, static sites and Release assets need separate artifact review.
  History checks cover tracked files only. Review encoded and binary content manually.
  Each blob is limited to 64 MiB. Diagnostics omit offending content.
