# AGENTS.md

Gate before a pull request, uncached:

```bash
bunx vp cache clean && bun run lint && bun run typecheck && bun run test && bun run check:pkg
```

A failing check names its fix. CI also runs the browser, native, Hermes, card-simulator and
hardware-emulator suites.
