---
paths:
  - "client/ygg-chat-r/src/components/Button/**"
  - "client/ygg-chat-r/src/components/ActionPopover/**"
  - "client/ygg-chat-r/src/components/InputTextArea/**"
  - "client/ygg-chat-r/src/components/ThemeManager/**"
  - "client/ygg-chat-r/src/components/Heimdall/**"
  - "client/ygg-chat-r/src/containers/rightBar.tsx"
  - "client/ygg-chat-r/src/containers/rightBarWorkspace.css"
  - "client/ygg-chat-r/src/components/BrowserPane/BrowserPane.tsx"
  - "client/ygg-chat-r/src/components/MarkdownContent/ResearchNotePane.tsx"
  - "client/ygg-chat-r/src/containers/RightBarFileExplorer.tsx"
  - "client/ygg-chat-r/src/containers/rightBarFileExplorer.css"
  - "client/ygg-chat-r/src/index.css"
  - "client/ygg-chat-r/src/components/motion.ts"
  - "client/ygg-chat-r/src/hooks/useHoverIntent.ts"
  - "client/ygg-chat-r/src/utils/hoverIntent.ts"
  - "client/ygg-chat-r/server/tools/themeManager.ts"
---

# Agent Context: Design Patterns

Last reviewed: 2026-11-25

## Purpose

Shared UI design patterns for agents editing `ygg-chat`. Use this file when changing reusable button, control, overlay, modal, or chrome styling so new UI matches the project visual language.

## Minimal Glass UI Direction

The current preferred direction is minimalist glass that is also theme-aware: rounded surfaces, translucent fills, blur, clear typography, restrained motion, and color values borrowed from the active custom theme when available. Avoid making UI feel outlined, beveled, or fake-3D.

### Core Rules

- Prefer borderless glass surfaces where possible.
- Use soft background contrast, opacity, blur, whitespace, and typography for hierarchy.
- Do not use broad drop shadows as a default styling tool.
- Do not add inset top highlights, bevel-style shadows, or `inset_0_1px_0` top-line effects.
- Avoid outlining every card, input, button, and container.
- Add borders only when the UI becomes unclear without them, such as selected state, destructive state, or tight hit-area separation.
- If a border is needed, keep it subtle and local. Do not create a full outlined-card aesthetic.
- Keep surfaces visually flat and calm rather than raised.
- Every new or updated UI component must source its colors from custom-theme keys when custom theming is enabled. This applies to modals, panes, editors, chat, inputs, badges, controls, and their interaction states.
- Prefer borrowing existing semantic theme tokens over adding new ones. If a component resembles an existing surface, reuse tokens such as `settingsPaneBodyBg`, `settingsCustomThemesCardBg`, `settingsCustomThemesInnerCardBg`, `conversationToolbarBg`, `authModalBackdrop`, `toolJobsPrimaryText`, `toolJobsMutedText`, `settingsCustomThemesButtonBg`, `composerToggleActiveBg`, and related text/border tokens.
- Add new theme tokens only when no existing semantic token fits. When adding tokens, update both frontend and Electron theme schemas in lockstep, plus the ThemeManager editor controls.

### Typography and Copy

- Use normal letter spacing. Do not add `tracking-*` utilities or custom `letter-spacing`, including negative tracking on headings.
- Use sentence case for headings, labels, badges, and table headers. Do not use `uppercase`, `text-transform: uppercase`, or programmatic uppercasing as decoration. Preserve genuine acronyms, market symbols, and initials.
- Do not add page descriptions or redundant introductory subtitles by default. Add explanatory copy only when a complicated feature needs it; do not use marketing filler to occupy space.
- Keep useful instructions, contextual metadata, option descriptions that clarify a choice, and safety/demo disclosures.
- Treat these rules as the current direction even when older source examples contain tracking, decorative all-caps labels, or unnecessary descriptions.

### Controls and Buttons

- Prefer fully circular controls for compact icon actions: `h-11 w-11 rounded-full`.
- Use Lucide icons for icon-sized actions instead of Boxicons or text-only glyphs.
- Keep icons visually consistent: usually `size={18}` and `strokeWidth={2.25}`.
- Provide `title` and `aria-label` for icon-only buttons.
- Use `aria-pressed` for toggles.
- Keep keyboard focus visible. Use a theme-colored focus ring for buttons; for text inputs and textareas, use a contrasting theme-backed background fill instead.
- Use pressed motion: return to baseline and scale down slightly.
- Hover motion may use a slight lift or scale, but avoid adding hover shadows.
- Prefer brighter background or opacity changes for hover/active states.

### Minimal Control Button Pattern

Use `settingsCustomThemesButtonBg` and `settingsCustomThemesButtonText` for the idle fill and foreground, with a `currentColor` focus-visible outline. For a non-destructive active/toggled state, prefer the paired `composerToggleActiveBg` and `composerToggleActiveText` keys over borders or shadows. Derive hover fills from those same colors. Keep the control circular and use small, motion-safe lift and press transitions.

### Control Cluster Container

Wrap related controls in a flat, rounded shell. Use a translucent variant of `settingsCustomThemesCardBg` for the fill, with `rounded-full` and `backdrop-blur-xl` for shape and blur.

For hover-revealed row action panels, keep the panel itself pill-shaped (`rounded-full`) so it visually supports circular icon controls. Avoid square or mildly rounded shells like `rounded-md` around circular buttons.

For hover-revealed controls, combine opacity with a small vertical slide:

```tsx
isHovering ? 'translate-y-0 opacity-100' : 'translate-y-2 opacity-0'
```

### Cards, Inputs, and Modals

- Prefer background tone changes over outlines. Use `settingsCustomThemesInnerCardBg` for resting fields and a soft/pastel theme fill such as `composerToggleActiveBg` or `settingsCustomThemesAccentBg` for focus.
- Do not add a bright outline, ring, or inset shadow to a text input or textarea on focus. Fill the whole field background, including the shell when the field has an icon or button beside it. Keep the fill visibly distinct from the resting state for keyboard users, and verify text, placeholder, and caret contrast in both modes. Keep focus rings on separate buttons and other controls.
- Avoid `shadow-*`, arbitrary `shadow-[...]`, and inset highlight shadows unless explicitly requested.
- Avoid `border-*` as the default card/input style. Use `border-transparent` only when a shared component requires a border reset.
- Keep modal chrome simple: translucent backdrop, rounded container, no heavy outline, no drop shadow.
- Sticky headers/footers should use background opacity and blur rather than dividing borders or shadows when possible.

### Unified Soft Popover and Modal Surfaces

Use the agent options popover (`src/components/ActionPopover/ActionPopover.tsx`, composed in `src/containers/Chat.tsx`) as the visual reference for compact menus and modal chrome. The slash command menu uses the same palette and shell rules. This is tonal hierarchy, not raised-card styling.

- Keep the outer shell softly rounded (26px for compact popovers), borderless, and readable above the composer. Use 8px shell padding, then more inset for labels and fields. Do not add drop shadows or bevels for separation.
- Use `settingsCustomThemesCardBg` for the shell, not `settingsPaneBodyBg`. Pane/background colors often flatten a menu into the surrounding chrome. For anchored composer overlays, resolve the shell color to opaque RGB so alpha theme colors cannot leak busy content through it; retain blur for the unthemed fallback.
- Use `settingsCustomThemesInnerCardBg` for fields and quiet hover fills, `settingsCustomThemesButtonBg/Text` for circular icon badges and secondary pills, and `composerToggleActiveBg/Text` for selected rows and active pills. Keep primary text and muted descriptions distinct with `toolJobsPrimaryText` and `toolJobsMutedText`.
- Do not fill both a selected row and its nested icon badge with the same active tint. Give the badge its own contrasting shell/secondary surface so the menu retains visible layers.
- Reuse `getActionPopoverThemeStyle()` from `src/components/ActionPopover/actionPopoverTheme.ts` for composer popovers and command menus. Its shared `--cloud-*` palette keeps light/dark custom-theme updates consistent; keep dimensions and interaction semantics specific to each menu.
- Preserve keyboard selection, visible focus indicators, dismissal, scrolling, disabled states, and reduced-motion support. A style unification is not an excuse to replace these behaviors or make every modal share the same size.

### Theme-Aware Switches

- Switch controls must theme the **on track, off track, and thumb**, not just the surrounding row. Do not leave a hard-coded blue enabled track inside a custom-colored popover.
- In the soft popover palette, use `composerToggleActiveText` as the stronger on-track color and its paired `composerToggleActiveBg` as the on thumb. Use a muted-text/shell mix for the off track and `settingsCustomThemesButtonBg` for the off thumb. Reserve blue/white defaults for custom-theme-disabled mode.
- Check track/thumb contrast in light and dark themes. Do not use a pale active tint for both the track and thumb; keep an obvious on/off distinction even when motion is disabled.
- Use a semantic button with `role='switch'`, `aria-checked`, an accessible label, and native `disabled` behavior. Keep thumb position as a second state cue, and include a focus-visible ring.
- Prefer shared controls such as `ActionPopoverSwitch` and inherited palette variables over per-call-site colors. Preserve the existing restrained thumb motion and its reduced-motion guard.

### Custom Theme Integration

Always wire component colors to the custom theme engine. Color choices should follow the active theme in both light and dark modes, including hover, focus, selection, disabled, and feedback states.

- Use `useCustomChatTheme()` and `useHtmlDarkMode()` from `src/components/ThemeManager/themeConfig.ts`.
- Use `getThemeModeColor(pair, isDarkMode)` to resolve light/dark values.
- When custom theming is enabled, use existing semantic keys or CSS variables resolved from them; prefer an existing pastel/soft variant when it fits. Fixed Tailwind colors or literals may serve as defaults only when custom theming is disabled.
- Prefer small inline `style` objects for theme-derived colors. Keep layout, spacing, radius, motion, and accessibility classes in Tailwind.
- If a shared component wraps a native input/control and blocks color application, add a narrow `style?: React.CSSProperties` passthrough rather than duplicating the component.
- Theme surfaces broadly, not just one accent: modal backdrop, modal body, sticky header/footer chrome, section cards, nested panels, primary/muted text, badges, inputs/textareas, icon controls, and selected/toggled states should all be considered.
- Active/toggled states should usually borrow `composerToggleActive*` tokens. General pill or secondary actions can borrow `settingsCustomThemesButton*`. Primary apply/save actions can borrow `settingsCustomThemesPrimaryButton*`. Use the shared control’s theme support or a narrow style/CSS-variable hook rather than leaving a fixed palette in the custom-themed path.
- Do not hard-code theme-specific colors into new classes when a custom theme token already exists.
- When a surface needs a calmer, lighter or translucent variant of a token, derive it at render time with `modulateColor` from `src/components/ThemeManager/colorModulation.ts` (saturation multiplier, lightness offset, alpha, mix) rather than adding a token. Keep one spec object per surface so the derivations are tuned in one place; `src/components/ChatMessage/toolCardPalette.ts` is the reference. Keep derived accents few: one or two hues plus neutrals, never a rainbow.

### Scrollbars

- Always use the shared custom `thin-scrollbar` style from `src/index.css` for scrollable app UI. Put the class on the element that actually scrolls, not its wrapper, and keep native wheel, touch, keyboard, and thumb dragging behavior.
- Keep the track transparent by default so the pane surface shows through instead of a platform-colored gutter. Use the existing `--thin-scrollbar-*` theme variables; for lists like the Explorer that need a visible thumb at rest, reuse the pane’s muted and primary text tokens for the resting and hover colors. Check thumb contrast against the track or pane in both light and dark themes.

### Exceptions

- A visible keyboard focus indicator is required. For text fields, the contrasting fill is the indicator; for buttons and other controls, keep the focus-visible ring.
- A subtle border can be used for selected/destructive/error states if fill alone is not enough.
- Special visual modes, such as heatmaps, may use gradients when the gradient directly communicates the mode.
- Existing component-specific theme overrides should be preserved unless the task explicitly asks to redesign them.

## Implementation Notes

- Keep design tokens inline only when the pattern is local to a component. Extract to a shared helper only after multiple components need the exact same style.
- Do not replace existing text labels with icons if the action is ambiguous or appears in a menu/list context.
- Prefer semantic buttons with `type='button'` unless the button intentionally submits a form.
- Preserve custom theme hooks and component-specific theme overrides where they already exist.
- Before finishing a new or updated component, verify that it reacts to custom theme changes and stays readable in default and custom light and dark modes.
- If older source examples still contain heavy borders or shadows, treat this document as the newer design direction for new or redesigned UI.


## Motion and Transition Polish

Graviton uses expressive but disciplined motion: movement should explain a spatial or state change, never compete with work. Prefer one coherent transition for a surface over multiple simultaneous scale, shadow, shimmer, and layout effects.

### Motion Hierarchy

- **Shells, drawers, and anchored overlays:** use the shared Framer shell spring from `src/components/motion.ts` (`shellSpringTransition`). Apply it to the containing layout surface, not each child.
- **Contained content swaps:** use `contentSpringTransition` or the short `softTransition`; enter with a modest opacity/translate/scale treatment only when it clarifies hierarchy.
- **Controls and rows:** use targeted `background-color`, `color`, `opacity`, or `transform` transitions. Fast feedback is 150ms; use small hover scale/lift only for standalone icon controls, and pair it with a subtle pressed return.
- **Live work/status:** looping motion is reserved for active streaming, progress, or current-path feedback. Keep amplitude low, run only while state is active, and use a color/icon/text fallback.

### Timing and CSS Rules

- Shared CSS values live in `src/index.css`: `--ygg-motion-duration-fast` (150ms), `--ygg-motion-duration-standard` (180ms), `--ygg-motion-duration-layout` (260ms), and `--ygg-motion-ease-emphasized` (`cubic-bezier(0.22, 1, 0.36, 1)`).
- Do not introduce `transition: all` or Tailwind `transition-all` in newly touched app chrome. Name the animated properties explicitly.
- Animate compositor-friendly `transform` and `opacity` by default. Only animate `height`, `width`, or grid rows for intentional disclosure/layout changes.
- Do not mix CSS transform hover states with Framer `layout` transforms on the same layout element; this creates jitter. Keep Framer layout ownership on the shell and use color-only CSS feedback on its controls.
- Match deferred content mounting to the visible expansion duration so users never see an empty pane.

### Reduced Motion and Performance

- Framer components must use `useReducedMotion()` and the shared opacity-first fallback through `useMotionPreferences()` or the reduced-motion transition token.
- CSS keyframes/utilities must provide a `prefers-reduced-motion` alternative that stops decorative looping/displacement while preserving visible status.
- Never add layout animation to virtualized Chat rows, streaming row growth, active resize drags, Monaco/terminal layout, or Heimdall pan/pinch/wheel transforms.
- Preserve existing focus restoration, `aria-expanded`, Escape, click-outside, pointer-event gating, and keyboard navigation when animating portals and disclosures.

### Patterns

- **Compact-to-expanded shell:** animate fixed outer wrapper and inner shell with `layout`; use `AnimatePresence mode='popLayout'`; reveal the detail height shell separately from its inner content.
- **Anchored menu/portal:** set transform origin toward the trigger, use a modest directional offset, and keep backdrop opacity independent from surface movement.
- **Hover surfaces away from their trigger (submenus, hover dropdowns, docked previews):** use `useHoverIntent` (`src/hooks/useHoverIntent.ts`, geometry/timing in `src/utils/hoverIntent.ts`) instead of a longer close delay. Pass `enabled` while open and `getTargetRect` from the surface ref; route trigger-enter swaps and delayed closes through `run()`, and call `cancel()` on surface enter or trigger leave. Heimdall's node/note previews are the reference usage.
- **Hover-revealed action cluster:** combine a short opacity transition with a small vertical offset; avoid scaling the containing row.
- **Resizable panes and graph canvases:** turn off dimension transitions during direct manipulation and leave requestAnimationFrame interaction loops imperative.

## Browser delivery background invariant

Non-native delivery always uses a solid app canvas, including default/custom themes and saved transparent/video preferences. `src/helpers/opaqueAppBackground.ts` removes alpha from supported custom CSS colors and falls back to light `#F5F5F4` / dark `#0C0A09` for transparent/invalid/unresolved inputs or browsers without relative-color support. `VideoBackground.tsx` publishes the resolved color to `--browser-app-background`; `main.tsx` marks browser documents before bootstrap, and `index.css` covers html/body/root. Native glass/tint/video behavior stays unchanged. Pixel regression: `node scripts/test-browser-workspace.cjs`; unit coverage: `VideoBackground.test.tsx`, `opaqueAppBackground.test.ts`.
