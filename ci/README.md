# CI

`github-actions.yml` is the GitHub Actions workflow (lint + `bun run check` on every push, weekly clean-clone job).
It lives here, not in `.github/workflows/`, because the machine's GitHub token has no `workflow` scope, and GitHub
refuses pushes that add workflow files without it. To activate it, from a machine whose token has that scope:

```sh
gh auth refresh -h github.com -s workflow
mkdir -p .github/workflows && git mv ci/github-actions.yml .github/workflows/ci.yml && git commit -m "Activate CI" && git push
```

Until then, `bun run ci` runs the same steps locally (frozen install, biome lint, typecheck, all tests).
