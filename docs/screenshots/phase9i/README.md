# Phase 9I screenshots (before and after the UI fixes)

Synthetic accounts only (`E2E ...` users on the isolated test database). No password, token or invitation link appears: the Share dialog is captured before any link is generated. Captured with `E2E_SHOT_DIR=<folder> npx playwright test -c tests/e2e/playwright.config.js specs/phase9i-screenshots.spec.js` (the "before" images were produced from the unmodified client code of commit 304ccaa).

| Defect | Before | After |
|---|---|---|
| BUG-02 dashboard card menu clipped by the card (only "Open" reachable) | `before-dashboard-actions-menu-1280x720.png`, `before-dashboard-actions-menu-390x844.png` | `after-dashboard-actions-menu-1280x720.png`, `after-dashboard-actions-menu-390x844.png` |
| BUG-01 board header | `before-board-header-1024x768.png`, `-862x722`, `-390x844`, `-360x800`, `before-board-header-six-people-1024x768.png` | the same names with `after-` |
| BUG-01 narrow-screen "More actions" menu | none (did not exist) | `after-board-header-more-menu-390x844.png` |
| BUG-03 colour palette covering the note | `before-sticky-palette-1280x720.png` | `after-sticky-palette-1280x720.png` |
| BUG-05B Arrange menu over the note | `before-arrange-menu-1280x720.png` | `after-arrange-menu-1280x720.png` |
| BUG-05A Share dialog selects | `before-share-modal-390x844.png` | `after-share-modal-390x844.png`, `after-share-modal-1280x720.png` |
| BUG-04 text editor (accessible name is not visible) | n/a | `after-text-editor-1280x720.png` |
