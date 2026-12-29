# Contributing

This is a personal project that I run for myself, shared in case it is useful to others. Issues and pull requests are welcome, but I may decline changes that do not fit how I use it.

## Before you open a pull request

- Keep to Garmin's official Personal API. Endpoints from unofficial clients or scraped web APIs will not be accepted.
- Never write to Garmin. The server is read-only there by design.
- Keep location, names and photos out of every response. The title of a workout is the one exception.
- Run the checks:

  ```sh
  npm ci
  npm run typecheck
  npm run lint
  npm test
  npm run build
  ```

- Add a test that fails without your change.
- Keep one change per pull request, and explain why it is needed.
- `main` is protected: a pull request merges once CI passes on a branch that is up to date with `main`.

## Code style

TypeScript in strict mode, validated with zod at the boundaries (Garmin responses, tool inputs, the database). No comments in code unless they explain an external constraint; names should carry the meaning. Match the surrounding code.
